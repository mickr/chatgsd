//! Local reading-lens sentence classifier (fine-tuned BAAI/bge-small-en-v1.5).
//!
//! Owns the on-disk model layout, lazy in-process loading, CPU inference in
//! batches of 16, and the on-demand installer commands.

mod install;

use candle_core::{DType, Device, Tensor};
use candle_nn::{Linear, Module, VarBuilder};
use candle_transformers::models::bert::{BertModel, Config as BertConfig};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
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
const CLASS_ORDER: [&str; NUM_CLASSES] = [
    "support",
    "recommendation",
    "claim",
    "commitment",
    "assumption",
    "hedge",
    "question",
    "padding",
    "-",
];
const ASSUMPTION: usize = 4;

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
    assumption: Option<AssumptionHead>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    Local,
    Assisted,
}

#[derive(Deserialize)]
struct AssumptionHead {
    base_sha256: String,
    tokenizer_sha256: String,
    weight: Vec<f32>,
    pieces: Vec<(u32, f32)>,
}

impl AssumptionHead {
    fn shift(&self, first: &[f32], tokens: &[u32]) -> f32 {
        let dense: f32 = first.iter().zip(&self.weight).map(|(x, w)| x * w).sum();
        // Like the training matrix, give each word piece at most one vote.
        let mut ids = tokens.to_vec();
        ids.sort_unstable();
        ids.dedup();
        let sparse: f32 = ids
            .iter()
            .filter_map(|id| {
                let index = self
                    .pieces
                    .binary_search_by_key(id, |&(token, _)| token)
                    .ok()?;
                Some(self.pieces[index].1)
            })
            .sum();
        dense + sparse
    }
}

// The additive logit correction becomes a multiplier on the original odds.
// Keep every solid v1 decision and only adopt a solid assumption.
fn refine_assumption(row: &mut [f32; NUM_CLASSES], shift: f32, solid: f32) {
    if !shift.is_finite() || row.iter().any(|&p| p >= solid) {
        return;
    }
    let prior = row[ASSUMPTION] as f64;
    let adjusted = prior * (shift as f64).exp();
    let scale = 1.0 - prior + adjusted;
    let posterior = (adjusted / scale) as f32;
    if posterior.is_finite() && posterior >= solid.max(0.8) {
        for p in row.iter_mut() {
            *p = (*p as f64 / scale) as f32;
        }
        row[ASSUMPTION] = posterior;
    }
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
    if CLASS_ORDER
        .iter()
        .any(|label| !config.labels.iter().any(|value| value == label))
    {
        return Err("Unknown or repeated class in labels.json.".into());
    }
    if !(3..=512).contains(&config.max_tokens) {
        return Err("Invalid max_tokens in labels.json.".into());
    }
    if !(0.0..=1.0).contains(&config.solid_at)
        || !(0.0..=1.0).contains(&config.dotted_at)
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

        let tokenizer_bytes = std::fs::read(dir.join("tokenizer.json"))
            .map_err(|error| format!("Cannot read model tokenizer.json: {error}"))?;
        let tokenizer = Tokenizer::from_bytes(&tokenizer_bytes)
            .map_err(|error| format!("Cannot load model tokenizer.json: {error}"))?;
        if labels.max_tokens > bert_config.max_position_embeddings
            || tokenizer.get_truncation().map(|t| t.max_length) != Some(labels.max_tokens)
            || tokenizer.get_padding().is_none()
        {
            return Err("Reading lens tokenizer does not match the model limits.".into());
        }

        let weights_bytes = std::fs::read(dir.join("model.safetensors"))
            .map_err(|error| format!("Cannot read model weights: {error}"))?;
        let head: AssumptionHead = serde_json::from_str(include_str!("assumption.json"))
            .map_err(|error| format!("Invalid reading lens correction: {error}"))?;
        // A developer can point the app at a different checkpoint. Its first
        // token features need not have the same meaning as v1's.
        let assumption = if format!("{:x}", Sha256::digest(&weights_bytes)) == head.base_sha256 {
            if labels.labels != CLASS_ORDER
                || head.weight.len() != bert_config.hidden_size
                || head.tokenizer_sha256 != format!("{:x}", Sha256::digest(&tokenizer_bytes))
                || !head.pieces.windows(2).all(|pair| pair[0].0 < pair[1].0)
                || head
                    .pieces
                    .iter()
                    .any(|&(id, w)| id as usize >= bert_config.vocab_size || !w.is_finite())
                || !head.weight.iter().all(|w| w.is_finite())
            {
                return Err(
                    "Reading lens labels or dimensions do not match the checkpoint.".into(),
                );
            }
            Some(head)
        } else {
            None
        };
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
            assumption,
        })
    }

    fn classify_chunk(
        &self,
        sentences: &[String],
        mode: Mode,
    ) -> Result<Vec<[f32; NUM_CLASSES]>, String> {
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
        if batch_size != sentences.len() || seq_len < 2 || seq_len > self.labels.max_tokens {
            return Err("Tokenizer returned an invalid batch.".into());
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

        if rows.len() != batch_size {
            return Err("Incomplete reading lens predictions.".into());
        }
        let mut out = Vec::with_capacity(rows.len());
        for row in rows {
            let arr: [f32; NUM_CLASSES] = row
                .try_into()
                .map_err(|_| "Unexpected probability vector width.".to_owned())?;
            if !arr.iter().all(|p| (0.0..=1.0).contains(p))
                || (arr.iter().sum::<f32>() - 1.0).abs() > 0.001
            {
                return Err("Invalid reading lens probabilities.".into());
            }
            out.push(arr);
        }
        if let Some(head) = self.assumption.as_ref().filter(|_| mode == Mode::Local) {
            // The original classifier uses the mean. The correction was
            // trained on the first word piece following the CLS token.
            let first = hidden
                .narrow(1, 1, 1)
                .and_then(|h| h.squeeze(1))
                .and_then(|h| h.to_vec2::<f32>())
                .map_err(|e| format!("Cannot read assumption features: {e}"))?;
            for ((row, features), input) in out.iter_mut().zip(first).zip(&encodings) {
                if input.get_overflowing().is_empty() {
                    let shift = head.shift(&features, input.get_ids());
                    refine_assumption(row, shift, self.labels.solid_at);
                }
            }
        }
        Ok(out)
    }

    fn classify_all(
        &self,
        sentences: &[String],
        batch_size: usize,
        mode: Mode,
    ) -> Result<Vec<[f32; NUM_CLASSES]>, String> {
        let mut results = Vec::with_capacity(sentences.len());
        for chunk in sentences.chunks(batch_size.max(1)) {
            results.extend(self.classify_chunk(chunk, mode)?);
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
    mode: Mode,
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
        tokio::task::spawn_blocking(move || runner.classify_all(&sentences, BATCH_SIZE, mode))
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
    fn refuses_an_ambiguous_label_map_or_invalid_thresholds() {
        let dir = std::env::temp_dir().join(format!("lens-labels-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let valid = serde_json::json!({
            "version": "1", "labels": CLASS_ORDER, "max_tokens": 96, "solid_at": 0.8, "dotted_at": 0.5,
        });
        for (field, value) in [("dotted_at", -0.1), ("solid_at", 1.01), ("dotted_at", 0.9)] {
            let mut config = valid.clone();
            config[field] = value.into();
            std::fs::write(dir.join("labels.json"), config.to_string()).unwrap();
            assert!(read_label_config(&dir).is_err());
        }
        let mut duplicate = valid;
        duplicate["labels"][ASSUMPTION] = "claim".into();
        std::fs::write(dir.join("labels.json"), duplicate.to_string()).unwrap();
        assert!(read_label_config(&dir).is_err());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn the_assumption_head_counts_a_repeated_piece_only_once() {
        let head: AssumptionHead = serde_json::from_str(include_str!("assumption.json")).unwrap();
        let &(id, shift) = head.pieces.first().unwrap();
        let first = vec![0.0; head.weight.len()];
        assert_eq!(head.shift(&first, &[0, id, id, 0]), shift);
        assert_eq!(head.shift(&first, &[0, 101, 102]), 0.0);
    }

    #[test]
    fn assumption_correction_only_adds_a_solid_mark_to_an_uncertain_line() {
        let mut row = [0.0; NUM_CLASSES];
        row[0] = 0.8;
        row[ASSUMPTION] = 0.2;
        let before = row;
        refine_assumption(&mut row, 10.0, 0.8);
        assert_eq!(row, before);
        row[0] = 0.7;
        row[ASSUMPTION] = 0.3;
        let before = row;
        refine_assumption(&mut row, 1.0, 0.8);
        assert_eq!(row, before);
        refine_assumption(&mut row, f32::NAN, 0.8);
        assert_eq!(row, before);
        refine_assumption(&mut row, 4.0, 0.8);
        assert!(row[ASSUMPTION] >= 0.8);
        assert!((row.iter().sum::<f32>() - 1.0).abs() < 0.00001);
    }

    #[test]
    #[ignore = "requires the v1 checkpoint at CHATGSD_LENS_MODEL_DIR"]
    fn local_security_sentences_match_offline_evaluation() {
        let model = LoadedModel::load_from_dir(&env_override_dir().unwrap()).unwrap();
        let score = |rows: &str, mode| {
            let (expected, texts): (Vec<_>, Vec<_>) = rows
                .lines()
                .map(|line| {
                    let (label, sentence) = line.split_once('\t').unwrap();
                    (label, sentence.to_owned())
                })
                .unzip();
            let rows = model.classify_all(&texts, 12, mode).unwrap();
            let (mut right, mut solid, mut assumptions) = (0, 0, 0);
            for (row, label) in rows.iter().zip(&expected) {
                for (i, value) in row.iter().enumerate() {
                    if *value >= model.labels.solid_at {
                        solid += 1;
                        right += usize::from(CLASS_ORDER[i] == *label);
                        assumptions += usize::from(i == ASSUMPTION && *label == "assumption");
                    }
                }
            }
            (right, solid, assumptions)
        };
        let development = include_str!("../../../../evals/reading-lens/distil/security-labels.tsv");
        let prior_check =
            include_str!("../../../../evals/reading-lens/distil/security-holdout.tsv");
        let holdout = include_str!("../../../../evals/reading-lens/distil/security-final.tsv");
        assert_eq!(score(development, Mode::Assisted), (32, 33, 0));
        assert_eq!(score(development, Mode::Local), (40, 41, 8));
        assert_eq!(score(prior_check, Mode::Assisted), (37, 37, 0));
        assert_eq!(score(prior_check, Mode::Local), (46, 46, 9));
        assert_eq!(score(holdout, Mode::Assisted), (45, 46, 0));
        assert_eq!(score(holdout, Mode::Local), (56, 57, 11));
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
            .classify_all(&texts, parity.batch_size, Mode::Assisted)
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
            let _ = model
                .classify_chunk(&sample_12, Mode::Local)
                .expect("classify 12");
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
