//! On-demand installer for the local reading-lens classifier model.
//!
//! Streams the pinned release archive to a temp file, verifies its SHA-256
//! digest, unpacks strictly the five expected root files into a temp directory,
//! writes `installed.json` last, and renames the directory into place.

use super::{
    managed_model_dir, managed_model_root, read_label_config, status, unload, InstalledMarker,
    LensModelStatus, EXPECTED_FILES, MARKER_FILE, MODEL_ARCHIVE_BYTES, MODEL_SHA256, MODEL_URL,
    MODEL_VERSION,
};
use futures_util::StreamExt;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use tauri::Emitter;
use tokio::io::AsyncWriteExt;
use tokio::sync::Mutex;

const PROGRESS_EVENT: &str = "lens:model-progress";
const MAX_REDIRECTS: usize = 5;

/// GitHub release downloads redirect from `github.com` to GitHub's release asset CDNs.
const ALLOWED_DOWNLOAD_HOSTS: [&str; 4] = [
    "github.com",
    "release-assets.githubusercontent.com",
    "objects.githubusercontent.com",
    "github-releases.githubusercontent.com",
];

static INSTALL_LOCK: Mutex<()> = Mutex::const_new(());

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelProgress {
    pub stage: String,
    pub detail: String,
    pub percent: Option<u8>,
}

fn emit_progress(
    app: &tauri::AppHandle,
    stage: &str,
    detail: impl Into<String>,
    percent: Option<u8>,
) {
    let _ = app.emit(
        PROGRESS_EVENT,
        ModelProgress {
            stage: stage.to_owned(),
            detail: detail.into(),
            percent,
        },
    );
}

fn validate_download_url(raw: &str) -> Result<url::Url, String> {
    let parsed = url::Url::parse(raw)
        .map_err(|_| "Reading lens model download URL is invalid.".to_owned())?;
    if parsed.scheme() != "https" {
        return Err("Reading lens model download URL must use HTTPS.".into());
    }
    let host = parsed.host_str().unwrap_or_default().to_ascii_lowercase();
    if !ALLOWED_DOWNLOAD_HOSTS.contains(&host.as_str()) {
        return Err(format!(
            "Refusing to download reading lens model from unexpected host `{host}`."
        ));
    }
    Ok(parsed)
}

fn hex_lower(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        use std::fmt::Write as _;
        let _ = write!(out, "{byte:02x}");
    }
    out
}

fn sha256_file(path: &Path) -> Result<String, String> {
    let mut file = std::fs::File::open(path)
        .map_err(|error| format!("Cannot open downloaded model archive: {error}"))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|error| format!("Cannot read downloaded model archive: {error}"))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex_lower(&hasher.finalize()))
}

fn validate_entry_name(entry: &tar::Entry<'_, flate2::read::GzDecoder<std::fs::File>>) -> Result<String, String> {
    if entry.header().entry_type() != tar::EntryType::Regular {
        return Err("Model archive contains a non-file entry.".into());
    }
    let raw = entry.path_bytes();
    if raw.contains(&b'/') || raw.contains(&b'\\') {
        return Err("Model archive contains a nested or invalid path.".into());
    }
    let path = entry
        .path()
        .map_err(|error| format!("Invalid path in model archive: {error}"))?;
    let mut components = path.components();
    let Some(Component::Normal(name)) = components.next() else {
        return Err("Model archive contains an invalid path.".into());
    };
    if components.next().is_some() {
        return Err("Model archive contains a nested path.".into());
    }
    let name = name
        .to_str()
        .ok_or_else(|| "Model archive contains a non-UTF-8 file name.".to_owned())?;
    if !EXPECTED_FILES.contains(&name) {
        return Err(format!("Model archive contains unexpected file `{name}`."));
    }
    Ok(name.to_owned())
}

/// Verifies `archive_path`'s SHA-256 against `expected_sha256`, unpacks strictly
/// the five expected root files into a temporary directory beside `target_dir`,
/// validates `labels.json`, writes `installed.json` last, and atomically swaps
/// it into `target_dir`. On any failure, no temp directory or partial install
/// is left behind.
fn verify_and_install_archive(
    archive_path: &Path,
    expected_sha256: &str,
    target_dir: &Path,
) -> Result<(), String> {
    let actual_sha256 = sha256_file(archive_path)?;
    if !actual_sha256.eq_ignore_ascii_case(expected_sha256) {
        return Err(
            "Downloaded reading lens model failed SHA-256 verification. Installation aborted."
                .into(),
        );
    }

    let parent = target_dir
        .parent()
        .ok_or_else(|| "Invalid model install path.".to_owned())?;
    std::fs::create_dir_all(parent)
        .map_err(|error| format!("Cannot prepare model directory: {error}"))?;

    let temp_dir = parent.join(format!(".unpack-{}", uuid::Uuid::new_v4().simple()));
    std::fs::create_dir(&temp_dir)
        .map_err(|error| format!("Cannot create temporary model directory: {error}"))?;

    let unpack_result = (|| -> Result<(), String> {
        let file = std::fs::File::open(archive_path)
            .map_err(|error| format!("Cannot open model archive: {error}"))?;
        let decoder = flate2::read::GzDecoder::new(file);
        let mut archive = tar::Archive::new(decoder);
        let entries = archive
            .entries()
            .map_err(|error| format!("Cannot read model archive entries: {error}"))?;

        let mut seen = HashSet::new();
        let mut buf = [0u8; 64 * 1024];
        for entry in entries {
            let mut entry =
                entry.map_err(|error| format!("Corrupt model archive entry: {error}"))?;
            let name = validate_entry_name(&entry)?;
            if !seen.insert(name.clone()) {
                return Err(format!("Model archive contains duplicate file `{name}`."));
            }
            let mut out = std::fs::File::create(temp_dir.join(&name))
                .map_err(|error| format!("Cannot create model file `{name}`: {error}"))?;
            loop {
                let n = entry
                    .read(&mut buf)
                    .map_err(|error| format!("Cannot extract model file `{name}`: {error}"))?;
                if n == 0 {
                    break;
                }
                std::io::Write::write_all(&mut out, &buf[..n])
                    .map_err(|error| format!("Cannot write model file `{name}`: {error}"))?;
            }
        }

        if seen.len() != EXPECTED_FILES.len() {
            return Err("Model archive is missing one or more required files.".into());
        }

        read_label_config(&temp_dir)?;

        let marker = InstalledMarker {
            version: MODEL_VERSION.to_owned(),
            sha256: expected_sha256.to_ascii_lowercase(),
        };
        let marker_bytes = serde_json::to_vec_pretty(&marker)
            .map_err(|error| format!("Cannot encode install marker: {error}"))?;
        std::fs::write(temp_dir.join(MARKER_FILE), marker_bytes)
            .map_err(|error| format!("Cannot write install marker: {error}"))?;

        Ok(())
    })();

    if let Err(error) = unpack_result {
        let _ = std::fs::remove_dir_all(&temp_dir);
        return Err(error);
    }

    let backup_dir = if target_dir.exists() {
        let backup = parent.join(format!(".backup-{}", uuid::Uuid::new_v4().simple()));
        std::fs::rename(target_dir, &backup).map_err(|error| {
            let _ = std::fs::remove_dir_all(&temp_dir);
            format!("Cannot replace existing model directory: {error}")
        })?;
        Some(backup)
    } else {
        None
    };

    if let Err(error) = std::fs::rename(&temp_dir, target_dir) {
        let _ = std::fs::remove_dir_all(&temp_dir);
        if let Some(backup) = backup_dir {
            let _ = std::fs::rename(&backup, target_dir);
        }
        return Err(format!(
            "Cannot place reading lens model at {}: {error}",
            target_dir.display()
        ));
    }

    if let Some(backup) = backup_dir {
        let _ = std::fs::remove_dir_all(backup);
    }

    Ok(())
}

/// A quit mid-download leaves its temp archive or unpack directory behind. They
/// all start with a dot, and the install lock means none of them is in use.
async fn remove_interrupted_installs(model_root: &Path) {
    let Ok(mut entries) = tokio::fs::read_dir(model_root).await else {
        return;
    };
    while let Ok(Some(entry)) = entries.next_entry().await {
        if !entry.file_name().to_string_lossy().starts_with('.') {
            continue;
        }
        let path = entry.path();
        if path.is_dir() {
            let _ = tokio::fs::remove_dir_all(&path).await;
        } else {
            let _ = tokio::fs::remove_file(&path).await;
        }
    }
}

pub(super) async fn download_and_install(app: &tauri::AppHandle) -> Result<LensModelStatus, String> {
    let _guard = INSTALL_LOCK.lock().await;

    let download_url = validate_download_url(MODEL_URL)?;
    let model_root = managed_model_root(app)?;
    let target_dir = managed_model_dir(app)?;
    tokio::fs::create_dir_all(&model_root)
        .await
        .map_err(|error| format!("Cannot prepare model directory: {error}"))?;
    remove_interrupted_installs(&model_root).await;

    let redirect_policy = reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() >= MAX_REDIRECTS {
            return attempt.error("Too many redirects while downloading the reading lens model.");
        }
        if let Err(reason) = validate_download_url(attempt.url().as_str()) {
            return attempt.error(reason);
        }
        attempt.follow()
    });

    let client = reqwest::Client::builder()
        .user_agent(format!("ChatGSD/{}", env!("CARGO_PKG_VERSION")))
        .redirect(redirect_policy)
        .build()
        .map_err(|error| format!("Cannot initialize HTTP client: {error}"))?;

    emit_progress(app, "downloading", "Downloading reading lens model…", Some(0));

    let response = client
        .get(download_url)
        .send()
        .await
        .map_err(|error| format!("Cannot download reading lens model: {error}"))?;

    let status_code = response.status();
    if status_code == reqwest::StatusCode::NOT_FOUND {
        return Err("The reading lens model download isn't available yet (404).".into());
    }
    if !status_code.is_success() {
        return Err(format!(
            "Couldn't download the reading lens model (HTTP {}).",
            status_code.as_u16()
        ));
    }

    let temp_archive: PathBuf =
        model_root.join(format!(".download-{}.tar.gz", uuid::Uuid::new_v4().simple()));
    let total_bytes = response.content_length().unwrap_or(MODEL_ARCHIVE_BYTES);
    let mut downloaded: u64 = 0;
    let mut last_percent: Option<u8> = Some(0);
    let mut hasher = Sha256::new();

    let download_result = async {
        let mut file = tokio::fs::File::create(&temp_archive)
            .await
            .map_err(|error| format!("Cannot create temporary download file: {error}"))?;
        let mut stream = response.bytes_stream();
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(|error| format!("Download interrupted: {error}"))?;
            downloaded = downloaded.saturating_add(chunk.len() as u64);
            if downloaded > MODEL_ARCHIVE_BYTES {
                return Err(
                    "Downloaded reading lens model is larger than expected. Installation aborted."
                        .into(),
                );
            }
            hasher.update(&chunk);
            file.write_all(&chunk)
                .await
                .map_err(|error| format!("Cannot write downloaded model archive: {error}"))?;
            if let Some(pct) = downloaded.saturating_mul(100).checked_div(total_bytes) {
                let pct = pct.min(100) as u8;
                if last_percent != Some(pct) {
                    last_percent = Some(pct);
                    emit_progress(
                        app,
                        "downloading",
                        format!("Downloading reading lens model ({pct}%)…"),
                        Some(pct),
                    );
                }
            }
        }
        file.flush()
            .await
            .map_err(|error| format!("Cannot finish writing model archive: {error}"))?;
        Ok::<(), String>(())
    }
    .await;

    if let Err(error) = download_result {
        let _ = tokio::fs::remove_file(&temp_archive).await;
        return Err(error);
    }

    emit_progress(app, "verifying", "Verifying SHA-256 checksum…", Some(100));
    let actual_sha256 = hex_lower(&hasher.finalize());
    if downloaded != MODEL_ARCHIVE_BYTES || actual_sha256 != MODEL_SHA256 {
        let _ = tokio::fs::remove_file(&temp_archive).await;
        return Err(
            "Downloaded reading lens model failed SHA-256 verification. Installation aborted."
                .into(),
        );
    }

    emit_progress(app, "extracting", "Unpacking reading lens model…", None);
    let archive_clone = temp_archive.clone();
    let target_clone = target_dir.clone();
    let unpack_result = tokio::task::spawn_blocking(move || {
        verify_and_install_archive(&archive_clone, MODEL_SHA256, &target_clone)
    })
    .await
    .map_err(|error| format!("Unpacking task failed: {error}"))?;
    let _ = tokio::fs::remove_file(&temp_archive).await;

    unpack_result?;
    unload();
    emit_progress(app, "ready", "Reading lens model installed.", Some(100));
    Ok(status(app))
}

pub(super) async fn remove_model(app: &tauri::AppHandle) -> Result<LensModelStatus, String> {
    let _guard = INSTALL_LOCK.lock().await;
    unload();
    let target_dir = managed_model_dir(app)?;
    match tokio::fs::remove_dir_all(&target_dir).await {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            return Err(format!(
                "Cannot remove reading lens model at {}: {error}",
                target_dir.display()
            ));
        }
    }
    Ok(status(app))
}

#[cfg(test)]
mod tests {
    use super::*;

    const VALID_LABELS_JSON: &[u8] = br#"{"version":"1","labels":["support","recommendation","claim","commitment","assumption","hedge","question","padding","-"],"max_tokens":96,"solid_at":0.9,"dotted_at":0.5}"#;

    fn build_tar_gz(path: &Path, entries: &[(&str, &[u8])]) -> String {
        let file = std::fs::File::create(path).unwrap();
        let enc = flate2::write::GzEncoder::new(file, flate2::Compression::fast());
        let mut builder = tar::Builder::new(enc);
        for (name, data) in entries {
            let mut header = tar::Header::new_gnu();
            header.set_size(data.len() as u64);
            header.set_mode(0o644);
            header.set_cksum();
            builder.append_data(&mut header, name, &data[..]).unwrap();
        }
        builder.finish().unwrap();
        drop(builder);
        sha256_file(path).unwrap()
    }

    fn valid_entries() -> Vec<(&'static str, &'static [u8])> {
        vec![
            ("model.safetensors", b"weights"),
            ("config.json", b"{}"),
            ("tokenizer.json", b"{}"),
            ("labels.json", VALID_LABELS_JSON),
            ("parity.json", b"{}"),
        ]
    }

    #[test]
    fn validate_download_url_allows_only_https_github_release_hosts() {
        assert!(validate_download_url(MODEL_URL).is_ok());
        assert!(validate_download_url("https://release-assets.githubusercontent.com/file.tar.gz").is_ok());
        assert!(validate_download_url("https://objects.githubusercontent.com/file.tar.gz").is_ok());
        assert!(validate_download_url("https://github-releases.githubusercontent.com/file.tar.gz").is_ok());
        assert!(validate_download_url("http://github.com/mickr/chatgsd/releases/download/x/y.tar.gz").is_err());
        assert!(validate_download_url("https://example.com/lens-labeller-1.tar.gz").is_err());
        assert!(validate_download_url("https://evilgithub.com/lens-labeller-1.tar.gz").is_err());
    }

    #[test]
    fn unpack_accepts_valid_archive_and_writes_marker_last() {
        let root = std::env::temp_dir().join(format!("chatgsd-lens-ok-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let archive = root.join("model.tar.gz");
        let digest = build_tar_gz(&archive, &valid_entries());
        let target = root.join("model").join("1");

        verify_and_install_archive(&archive, &digest, &target).unwrap();

        for name in EXPECTED_FILES {
            assert!(target.join(name).is_file(), "missing {name}");
        }
        let marker: InstalledMarker =
            serde_json::from_slice(&std::fs::read(target.join(MARKER_FILE)).unwrap()).unwrap();
        assert_eq!(marker.version, MODEL_VERSION);
        assert_eq!(marker.sha256, digest);
        // No leftover temp directories beside target.
        let siblings: Vec<_> = std::fs::read_dir(root.join("model"))
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        assert_eq!(siblings, vec![std::ffi::OsString::from("1")]);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn unpack_refuses_wrong_digest_and_leaves_no_directory() {
        let root = std::env::temp_dir().join(format!("chatgsd-lens-sha-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let archive = root.join("model.tar.gz");
        let _digest = build_tar_gz(&archive, &valid_entries());
        let target = root.join("model").join("1");

        let err = verify_and_install_archive(&archive, &"0".repeat(64), &target).unwrap_err();
        assert!(err.contains("SHA-256"), "{err}");
        assert!(!target.exists());
        assert!(!root.join("model").exists());

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn unpack_refuses_extra_file_and_leaves_no_directory() {
        let root =
            std::env::temp_dir().join(format!("chatgsd-lens-extra-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let archive = root.join("model.tar.gz");
        let mut entries = valid_entries();
        entries.push(("surprise.txt", b"nope"));
        let digest = build_tar_gz(&archive, &entries);
        let target = root.join("model").join("1");

        let err = verify_and_install_archive(&archive, &digest, &target).unwrap_err();
        assert!(err.contains("unexpected file"), "{err}");
        assert!(!target.exists());
        let remaining: Vec<_> = std::fs::read_dir(root.join("model")).unwrap().collect();
        assert!(remaining.is_empty(), "leftover entries in model dir");

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn unpack_refuses_nested_path_and_leaves_no_directory() {
        let root =
            std::env::temp_dir().join(format!("chatgsd-lens-nested-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let archive = root.join("model.tar.gz");
        let entries = vec![
            ("nested/model.safetensors", &b"weights"[..]),
            ("config.json", &b"{}"[..]),
            ("tokenizer.json", &b"{}"[..]),
            ("labels.json", VALID_LABELS_JSON),
            ("parity.json", &b"{}"[..]),
        ];
        let digest = build_tar_gz(&archive, &entries);
        let target = root.join("model").join("1");

        let err = verify_and_install_archive(&archive, &digest, &target).unwrap_err();
        assert!(err.contains("nested"), "{err}");
        assert!(!target.exists());
        let remaining: Vec<_> = std::fs::read_dir(root.join("model")).unwrap().collect();
        assert!(remaining.is_empty(), "leftover entries in model dir");

        let _ = std::fs::remove_dir_all(&root);
    }
}
