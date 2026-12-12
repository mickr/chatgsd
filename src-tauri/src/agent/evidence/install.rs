//! The installer only receives an app handle. Neither notes nor provider
//! credentials are inputs to the public checkpoint download.
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::LazyLock;
use std::time::Duration;
use tauri::{AppHandle, Manager};
use tokio::io::AsyncWriteExt;
use tokio::sync::Mutex;

#[derive(Deserialize)]
struct FileSpec {
    bytes: u64,
    sha256: String,
}

#[derive(Deserialize)]
pub(super) struct Manifest {
    repository: String,
    pub revision: String,
    files: BTreeMap<String, FileSpec>,
}

pub(super) static MODEL: LazyLock<Manifest> =
    LazyLock::new(|| serde_json::from_str(include_str!("model.json")).expect("pinned model"));

static INSTALL: Mutex<()> = Mutex::const_new(());
static PROGRESS: AtomicU8 = AtomicU8::new(0);

fn bytes() -> u64 {
    MODEL.files.values().map(|f| f.bytes).sum()
}

pub(super) fn directory(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("agent/evidence")
        .join(&MODEL.revision))
}

#[derive(Serialize)]
pub struct Status {
    installed: bool,
    bytes: u64,
    progress: Option<u8>,
}

#[tauri::command]
pub fn evidence_model_status(app: AppHandle) -> Result<Status, String> {
    Ok(Status {
        installed: directory(&app)?.is_dir(),
        bytes: bytes(),
        progress: INSTALL
            .try_lock()
            .is_err()
            .then(|| PROGRESS.load(Ordering::Relaxed)),
    })
}

impl FileSpec {
    fn verify(&self, size: u64, digest: Sha256) -> anyhow::Result<()> {
        anyhow::ensure!(
            size == self.bytes && format!("{:x}", digest.finalize()) == self.sha256,
            "Evidence model failed verification. Remove it and install it again."
        );
        Ok(())
    }
}

/// Verify the exact bytes fed to the parser, including after an app restart.
pub(super) fn read(dir: &Path, name: &str) -> anyhow::Result<Vec<u8>> {
    use std::io::Read;
    let spec = &MODEL.files[name];
    let path = dir.join(name);
    anyhow::ensure!(
        path.symlink_metadata()?.is_file(),
        "Invalid evidence model file."
    );
    let file = std::fs::File::open(path)?;
    anyhow::ensure!(
        file.metadata()?.len() == spec.bytes,
        "Incomplete evidence model."
    );
    let mut data = Vec::with_capacity(spec.bytes as usize + 1);
    file.take(spec.bytes + 1).read_to_end(&mut data)?;
    spec.verify(data.len() as u64, Sha256::new_with_prefix(&data))?;
    Ok(data)
}

fn allowed(url: &reqwest::Url) -> bool {
    url.scheme() == "https"
        && url.port_or_known_default() == Some(443)
        && url.username().is_empty()
        && url.password().is_none()
        && url.host_str().is_some_and(|host| {
            matches!(host, "huggingface.co" | "cas-bridge.xethub.hf.co")
                || host.ends_with(".cdn.hf.co")
        })
}

async fn download(dir: &Path) -> anyhow::Result<()> {
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(20))
        .read_timeout(Duration::from_secs(90))
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() >= 5 || !allowed(attempt.url()) {
                return attempt.error("Unexpected evidence model redirect.");
            }
            attempt.follow()
        }))
        .build()?;
    let mut total = 0;
    let size = bytes();
    for (name, spec) in &MODEL.files {
        let url = format!(
            "https://huggingface.co/{}/resolve/{}/{name}",
            MODEL.repository, MODEL.revision
        );
        let response = client
            .get(url)
            .send()
            .await
            .and_then(|r| r.error_for_status())
            .map_err(|e| e.without_url())?;
        let mut stream = response.bytes_stream();
        let mut file = tokio::io::BufWriter::with_capacity(
            256 * 1024,
            tokio::fs::File::create_new(dir.join(name)).await?,
        );
        let mut hash = Sha256::new();
        let mut received = 0;
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(|e| e.without_url())?;
            received += chunk.len() as u64;
            anyhow::ensure!(
                received <= spec.bytes,
                "The evidence model file exceeds its expected size."
            );
            hash.update(&chunk);
            file.write_all(&chunk).await?;
            PROGRESS.store(((total + received) * 100 / size) as u8, Ordering::Relaxed);
        }
        file.flush().await?;
        spec.verify(received, hash)?;
        total += received;
    }
    Ok(())
}

async fn install(dir: &Path) -> anyhow::Result<()> {
    if dir.is_dir() {
        return Ok(());
    }
    let temp = dir.with_extension("partial");
    // The install lock protects this revision's staging directory. Clean up
    // a partial download left by an interrupted process before retrying.
    if temp.exists() {
        tokio::fs::remove_dir_all(&temp).await?;
    }
    tokio::fs::create_dir_all(&temp).await?;
    let result = async {
        download(&temp).await?;
        tokio::fs::rename(&temp, dir).await?;
        Ok(())
    }
    .await;
    if result.is_err() {
        let _ = tokio::fs::remove_dir_all(temp).await;
    }
    result
}

#[tauri::command]
pub async fn evidence_model_install(app: AppHandle) -> Result<(), String> {
    let _guard = INSTALL.lock().await;
    PROGRESS.store(0, Ordering::Relaxed);
    install(&directory(&app)?)
        .await
        .map_err(|e| format!("Couldn't install the evidence model. {e}"))
}

#[tauri::command]
pub async fn evidence_model_remove(app: AppHandle) -> Result<(), String> {
    let _guard = INSTALL.lock().await;
    let dir = directory(&app)?;
    let mut cache = super::CACHE.lock().await;
    cache.take();
    if dir.exists() {
        tokio::fs::remove_dir_all(dir)
            .await
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_expected_https_model_hosts_are_allowed() {
        for host in [
            "huggingface.co",
            "us.aws.cdn.hf.co",
            "cas-bridge.xethub.hf.co",
        ] {
            assert!(allowed(&format!("https://{host}/file").parse().unwrap()));
        }
        for url in [
            "http://huggingface.co",
            "https://huggingface.co.invalid",
            "https://evilcdn.hf.co",
            "https://user@huggingface.co",
            "https://huggingface.co:9000",
        ] {
            assert!(!allowed(&url.parse().unwrap()));
        }
    }

    #[test]
    fn both_the_length_and_the_digest_must_match() {
        let spec = FileSpec {
            bytes: 3,
            sha256: format!("{:x}", Sha256::digest(b"abc")),
        };
        assert!(spec.verify(3, Sha256::new_with_prefix(b"abc")).is_ok());
        assert!(spec.verify(2, Sha256::new_with_prefix(b"abc")).is_err());
        assert!(spec.verify(3, Sha256::new_with_prefix(b"abd")).is_err());
    }
}
