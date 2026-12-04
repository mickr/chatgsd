//! Local reading-lens sentence classifier (fine-tuned BAAI/bge-small-en-v1.5).
//!
//! Owns the on-disk model layout, lazy in-process loading, CPU inference in
//! batches of 16, and the on-demand installer commands.

mod install;

use candle_core::{DType, Device, Tensor};
use candle_nn::{Linear, Module, VarBuilder};
use candle_transformers::models::bert::{BertModel, Config as BertConfig};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tauri::Manager;
use tokenizers::Tokenizer;

pub const MODEL_VERSION: &str = "1";
pub const MODEL_URL: &str =
    "https://github.com/mickr/chatgsd/releases/download/lens-model-1/lens-labeller-1.tar.gz";
pub const MODEL_SHA256: &str =
    "e203275bc857ddc33c3a13550791ff872eadf3893a8e763c1a3b65974ea0751a";
pub const MODEL_ARCHIVE_BYTES: u64 = 61_477_375;
pub const NUM_CLASSES: usize = 9;

const BATCH_SIZE: usize = 16;
const ENV_MODEL_DIR: &str = "CHATGSD_LENS_MODEL_DIR";
const MARKER_FILE: &str = "installed.json";
const EXPECTED_FILES: [&str; 5] = [
    "model.safetensors",
    "config.json",
    "tokenizer.json",
    "labels.json",
    "parity.json",
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LensModelStatus {
    pub installed: bool,
    pub version: String,
    /// `"installed"` for app-managed installs, `"override"` for `CHATGSD_LENS_MODEL_DIR`, or `"none"`.
    pub source: String,
    pub archive_bytes: u64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct LabelConfig {
    pub version: String,
    pub labels: Vec<String>,
    pub max_tokens: usize,
    pub solid_at: f32,
    pub dotted_at: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct InstalledMarker {
    version: String,
    sha256: String,
}

#[derive(Debug, Clone)]
pub struct Classification {
    pub probabilities: Vec<[f32; NUM_CLASSES]>,
    pub labels: Vec<String>,
    pub solid_at: f32,
    pub dotted_at: f32,
}

struct LoadedModel {
    encoder: BertModel,
    classifier: Linear,
    tokenizer: Tokenizer,
    labels: LabelConfig,
}

struct CachedModel {
    dir: PathBuf,
    model: Arc<LoadedModel>,
}

static MODEL_CACHE: Mutex<Option<CachedModel>> = Mutex::new(None);
static LOAD_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn env_override_dir() -> Option<PathBuf> {
    let raw = std::env::var_os(ENV_MODEL_DIR)?;
    let trimmed = raw.to_string_lossy().trim().to_owned();
    (!trimmed.is_empty()).then(|| PathBuf::from(trimmed))
}

pub(crate) fn managed_model_root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|error| format!("Cannot locate app data directory: {error}"))?
        .join("agent")
        .join("lens")
        .join("model"))
}

pub(crate) fn managed_model_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(managed_model_root(app)?.join(MODEL_VERSION))
}

fn has_all_expected_files(dir: &Path) -> bool {
    EXPECTED_FILES.iter().all(|name| dir.join(name).is_file())
}

fn has_valid_marker(dir: &Path) -> bool {
    let Ok(bytes) = std::fs::read(dir.join(MARKER_FILE)) else {
        return false;
    };
    let Ok(marker) = serde_json::from_slice::<InstalledMarker>(&bytes) else {
        return false;
    };
    marker.version == MODEL_VERSION && marker.sha256.eq_ignore_ascii_case(MODEL_SHA256)
}

pub(crate) fn read_label_config(dir: &Path) -> Result<LabelConfig, String> {
    let path = dir.join("labels.json");
    let bytes = std::fs::read(&path)
        .map_err(|error| format!("Cannot read {}: {error}", path.display()))?;
    let config: LabelConfig = serde_json::from_slice(&bytes)
        .map_err(|error| format!("Cannot parse {}: {error}", path.display()))?;
    if config.version != MODEL_VERSION {
        return Err(format!(
            "Unsupported reading lens model version {:?} (expected {:?}).",
            config.version, MODEL_VERSION
        ));
    }
    if config.labels.len() != NUM_CLASSES {
        return Err(format!(
            "Unexpected class count in labels.json (got {}, expected {NUM_CLASSES}).",
            config.labels.len()
        ));
    }
    if config.max_tokens == 0 {
        return Err("Invalid max_tokens in labels.json.".into());
    }
    if !config.solid_at.is_finite()
        || !config.dotted_at.is_finite()
        || config.dotted_at > config.solid_at
    {
        return Err("Invalid confidence thresholds in labels.json.".into());
    }
    Ok(config)
}

fn resolve_installed_dir(app: &tauri::AppHandle) -> Option<(PathBuf, &'static str)> {
    if let Some(dir) = env_override_dir() {
        return has_all_expected_files(&dir).then_some((dir, "override"));
    }
    let dir = managed_model_dir(app).ok()?;
    (has_valid_marker(&dir) && has_all_expected_files(&dir)).then_some((dir, "installed"))
}

pub fn status(app: &tauri::AppHandle) -> LensModelStatus {
    if let Some(dir) = env_override_dir() {
        return LensModelStatus {
            installed: has_all_expected_files(&dir),
            version: MODEL_VERSION.to_owned(),
            source: "override".to_owned(),
            archive_bytes: MODEL_ARCHIVE_BYTES,
        };
    }
    let installed = managed_model_dir(app)
        .map(|dir| has_valid_marker(&dir) && has_all_expected_files(&dir))
        .unwrap_or(false);
    LensModelStatus {
        installed,
        version: MODEL_VERSION.to_owned(),
        source: if installed { "installed" } else { "none" }.to_owned(),
        archive_bytes: MODEL_ARCHIVE_BYTES,
    }
}

pub(crate) fn unload() {
    *MODEL_CACHE.lock().unwrap_or_else(|error| error.into_inner()) = None;
}

impl LoadedModel {
    fn load_from_dir(dir: &Path) -> Result<Self, String> {
        let labels = read_label_config(dir)?;

        let config_bytes = std::fs::read(dir.join("config.json"))
            .map_err(|error| format!("Cannot read model config.json: {error}"))?;
        let bert_config: BertConfig = serde_json::from_slice(&config_bytes)
            .map_err(|error| format!("Cannot parse model config.json: {error}"))?;

        let tokenizer = Tokenizer::from_file(dir.join("tokenizer.json"))
            .map_err(|error| format!("Cannot load model tokenizer.json: {error}"))?;

        let weights_bytes = std::fs::read(dir.join("model.safetensors"))
            .map_err(|error| format!("Cannot read model weights: {error}"))?;
        let device = Device::Cpu;
        // `from_buffered_safetensors` casts each F16 weight tensor to F32 on load.
        let vb = VarBuilder::from_buffered_safetensors(weights_bytes, DType::F32, &device)
            .map_err(|error| format!("Cannot load model weights: {error}"))?;

        let encoder = BertModel::load(vb.clone(), &bert_config)
            .map_err(|error| format!("Cannot initialize BERT encoder: {error}"))?;
        let classifier = candle_nn::linear(
            bert_config.hidden_size,
            labels.labels.len(),
            vb.pp("classifier"),
        )
        .map_err(|error| format!("Cannot initialize classifier head: {error}"))?;

        Ok(Self {
            encoder,
            classifier,
            tokenizer,
            labels,
        })
    }

    fn classify_chunk(&self, sentences: &[String]) -> Result<Vec<[f32; NUM_CLASSES]>, String> {
        if sentences.is_empty() {
            return Ok(Vec::new());
        }
        let encodings = self
            .tokenizer
            .encode_batch(sentences.to_vec(), true)
            .map_err(|error| format!("Tokenization failed: {error}"))?;

        let batch_size = encodings.len();
        let seq_len = encodings
            .first()
            .map(|encoding| encoding.get_ids().len())
            .unwrap_or(0);
        if seq_len == 0 {
            return Err("Tokenizer returned empty sequences.".into());
        }

        let mut ids = Vec::with_capacity(batch_size * seq_len);
        let mut type_ids = Vec::with_capacity(batch_size * seq_len);
        let mut mask = Vec::with_capacity(batch_size * seq_len);
        for encoding in &encodings {
            if encoding.get_ids().len() != seq_len {
                return Err("Tokenizer padding produced mismatched sequence lengths.".into());
            }
            ids.extend_from_slice(encoding.get_ids());
            type_ids.extend_from_slice(encoding.get_type_ids());
            mask.extend_from_slice(encoding.get_attention_mask());
        }

        let device = Device::Cpu;
        let input_ids = Tensor::from_vec(ids, (batch_size, seq_len), &device)
            .map_err(|error| format!("Cannot build input_ids tensor: {error}"))?;
        let token_type_ids = Tensor::from_vec(type_ids, (batch_size, seq_len), &device)
            .map_err(|error| format!("Cannot build token_type_ids tensor: {error}"))?;
        let attention_mask = Tensor::from_vec(mask, (batch_size, seq_len), &device)
            .map_err(|error| format!("Cannot build attention_mask tensor: {error}"))?;

        let hidden = self
            .encoder
            .forward(&input_ids, &token_type_ids, Some(&attention_mask))
            .map_err(|error| format!("Encoder forward pass failed: {error}"))?;

        let mask_f32 = attention_mask
            .to_dtype(DType::F32)
            .and_then(|t| t.unsqueeze(2))
            .map_err(|error| format!("Cannot prepare pooling mask: {error}"))?;
        let pooled = hidden
            .broadcast_mul(&mask_f32)
            .and_then(|masked| masked.sum(1))
            .and_then(|summed| summed.broadcast_div(&mask_f32.sum(1)?))
            .map_err(|error| format!("Mean pooling failed: {error}"))?;

        let logits = self
            .classifier
            .forward(&pooled)
            .map_err(|error| format!("Classifier head failed: {error}"))?;
        let probs = candle_nn::ops::softmax(&logits, candle_core::D::Minus1)
            .map_err(|error| format!("Softmax failed: {error}"))?;
        let rows: Vec<Vec<f32>> = probs
            .to_vec2()
            .map_err(|error| format!("Cannot read model probabilities: {error}"))?;

        let mut out = Vec::with_capacity(rows.len());
        for row in rows {
            let arr: [f32; NUM_CLASSES] = row
                .try_into()
                .map_err(|_| "Unexpected probability vector width.".to_owned())?;
            out.push(arr);
        }
        Ok(out)
    }

    fn classify_all(
        &self,
        sentences: &[String],
        batch_size: usize,
    ) -> Result<Vec<[f32; NUM_CLASSES]>, String> {
        let mut results = Vec::with_capacity(sentences.len());
        for chunk in sentences.chunks(batch_size.max(1)) {
            results.extend(self.classify_chunk(chunk)?);
        }
        Ok(results)
    }
}

async fn load_or_get(dir: PathBuf) -> Result<Arc<LoadedModel>, String> {
    {
        let cache = MODEL_CACHE.lock().unwrap_or_else(|error| error.into_inner());
        if let Some(cached) = cache.as_ref() {
            if cached.dir == dir {
                return Ok(Arc::clone(&cached.model));
            }
        }
    }

    let _guard = LOAD_LOCK.lock().await;
    {
        let cache = MODEL_CACHE.lock().unwrap_or_else(|error| error.into_inner());
        if let Some(cached) = cache.as_ref() {
            if cached.dir == dir {
                return Ok(Arc::clone(&cached.model));
            }
        }
    }

    let load_dir = dir.clone();
    let loaded = tokio::task::spawn_blocking(move || LoadedModel::load_from_dir(&load_dir))
        .await
        .map_err(|error| format!("Model loading task failed: {error}"))??;
    let model = Arc::new(loaded);
    *MODEL_CACHE.lock().unwrap_or_else(|error| error.into_inner()) = Some(CachedModel {
        dir,
        model: Arc::clone(&model),
    });
    Ok(model)
}

pub async fn classify(
    app: &tauri::AppHandle,
    sentences: Vec<String>,
) -> Result<Classification, String> {
    let Some((dir, _)) = resolve_installed_dir(app) else {
        return Err(
            "The local reading lens model isn't installed. Install it in Settings -> Tools.".into(),
        );
    };
    let model = load_or_get(dir).await?;
    let labels = model.labels.labels.clone();
    let solid_at = model.labels.solid_at;
    let dotted_at = model.labels.dotted_at;
    if sentences.is_empty() {
        return Ok(Classification {
            probabilities: Vec::new(),
            labels,
            solid_at,
            dotted_at,
        });
    }

    let runner = Arc::clone(&model);
    let probabilities =
        tokio::task::spawn_blocking(move || runner.classify_all(&sentences, BATCH_SIZE))
            .await
            .map_err(|error| format!("Local classification task failed: {error}"))??;

    Ok(Classification {
        probabilities,
        labels,
        solid_at,
        dotted_at,
    })
}

#[tauri::command]
pub fn lens_model_status(app: tauri::AppHandle) -> LensModelStatus {
    status(&app)
}

#[tauri::command]
pub async fn lens_model_install(app: tauri::AppHandle) -> Result<LensModelStatus, String> {
    install::download_and_install(&app).await
}

#[tauri::command]
pub async fn lens_model_remove(app: tauri::AppHandle) -> Result<LensModelStatus, String> {
    install::remove_model(&app).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    #[derive(Deserialize)]
    struct ParityFile {
        batch_size: usize,
        rows: Vec<ParityRow>,
    }

    #[derive(Deserialize)]
    struct ParityRow {
        text: String,
        probabilities: Vec<f32>,
    }

    #[test]
    fn label_config_rejects_mismatched_version() {
        let dir = std::env::temp_dir().join(format!("chatgsd-lens-ver-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("labels.json"),
            r#"{"version":"2","labels":["support","recommendation","claim","commitment","assumption","hedge","question","padding","-"],"max_tokens":96,"solid_at":0.9,"dotted_at":0.5}"#,
        )
        .unwrap();
        let err = read_label_config(&dir).unwrap_err();
        assert!(err.contains("version"), "{err}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    #[ignore = "requires an unpacked lens model at CHATGSD_LENS_MODEL_DIR"]
    fn parity_against_pytorch_export() {
        let dir = env_override_dir().expect("set CHATGSD_LENS_MODEL_DIR to the unpacked model dir");
        let parity_bytes = std::fs::read(dir.join("parity.json")).expect("read parity.json");
        let parity: ParityFile =
            serde_json::from_slice(&parity_bytes).expect("parse parity.json");

        let load_start = Instant::now();
        let model = LoadedModel::load_from_dir(&dir).expect("load model");
        let load_ms = load_start.elapsed().as_secs_f64() * 1000.0;

        let texts: Vec<String> = parity.rows.iter().map(|row| row.text.clone()).collect();
        let probs = model
            .classify_all(&texts, parity.batch_size)
            .expect("classify parity rows");
        assert_eq!(probs.len(), parity.rows.len());

        let mut max_diff: f32 = 0.0;
        for (i, (got, row)) in probs.iter().zip(&parity.rows).enumerate() {
            assert_eq!(row.probabilities.len(), NUM_CLASSES);
            let mut best_got = 0usize;
            let mut best_exp = 0usize;
            for c in 0..NUM_CLASSES {
                let diff = (got[c] - row.probabilities[c]).abs();
                if diff > max_diff {
                    max_diff = diff;
                }
                assert!(
                    diff <= 2e-3,
                    "row {i} class {c}: got {} expected {} (diff {diff})",
                    got[c],
                    row.probabilities[c]
                );
                if got[c] > got[best_got] {
                    best_got = c;
                }
                if row.probabilities[c] > row.probabilities[best_exp] {
                    best_exp = c;
                }
            }
            assert_eq!(
                best_got, best_exp,
                "row {i} top class mismatch: got {} expected {}",
                model.labels.labels[best_got], model.labels.labels[best_exp]
            );
        }

        // Measure 12-sentence batch timing (warm, median of 5 runs).
        let sample_12: Vec<String> = texts.iter().skip(4).take(12).cloned().collect();
        let mut times_ms = Vec::with_capacity(5);
        for _ in 0..5 {
            let start = Instant::now();
            let _ = model.classify_chunk(&sample_12).expect("classify 12");
            times_ms.push(start.elapsed().as_secs_f64() * 1000.0);
        }
        times_ms.sort_by(|a, b| a.total_cmp(b));
        println!(
            "lens_model parity OK: {} rows, max_diff={:.6}, load={:.1}ms, 12-sentence median={:.1}ms (all={:?})",
            parity.rows.len(),
            max_diff,
            load_ms,
            times_ms[2],
            times_ms.iter().map(|t| format!("{t:.1}ms")).collect::<Vec<_>>()
        );
    }
}
