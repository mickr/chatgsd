//! Local passage/claim inference. The trained head can withdraw a conclusion
//! from the pretrained model. A disagreement always calls for review.
pub mod install;

use candle_core::{DType, Device, Tensor, D};
use candle_nn::{Linear, Module, VarBuilder};
use candle_transformers::models::debertav2::{Config, DebertaV2ContextPooler, DebertaV2Model};
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::sync::LazyLock;
use std::time::{Duration, Instant};
use tauri::AppHandle;
use tokenizers::{Encoding, Tokenizer};
use tokio::sync::Mutex;

const MAX_PAIRS: usize = 4;
const MAX_TOKENS: usize = 512;
const MAX_PARAGRAPHS: usize = 8;
static BREAK: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"\r?\n[ \t]*\r?\n").unwrap());
const IDLE: Duration = Duration::from_secs(120);
static CACHE: Mutex<Option<(Model, Instant)>> = Mutex::const_new(None);

#[derive(Deserialize)]
pub struct Pair {
    passage: String,
    claim: String,
}

#[derive(Debug, PartialEq, Eq, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Verdict {
    Supports,
    Unknown,
    Contradicts,
    TooLong,
}

#[derive(Deserialize)]
struct Head {
    revision: String,
    weight: Vec<Vec<f32>>,
    bias: [f32; 6],
    support_min: f32,
    conflict_min: f32,
}

struct Model {
    tokenizer: Tokenizer,
    encoder: DebertaV2Model,
    pooler: DebertaV2ContextPooler,
    classifier: Linear,
    correction: Linear,
    support_min: f32,
    conflict_min: f32,
}

// Each triplet is entailment, neutral, contradiction. The second correction
// was trained on additional examples of overclaims. It can only veto support.
fn decide(scores: &[f32], support_min: f32, conflict_min: f32) -> anyhow::Result<Verdict> {
    anyhow::ensure!(
        scores.len() == 9
            && scores.iter().all(|p| (0.0..=1.0).contains(p))
            && scores
                .as_chunks::<3>()
                .0
                .iter()
                .all(|row| (row.iter().sum::<f32>() - 1.0).abs() < 0.0001),
        "Invalid evidence model output."
    );
    Ok(
        if scores[0] >= support_min && scores[3] >= 0.5 && scores[6] >= 0.5 {
            Verdict::Supports
        } else if scores[2] >= conflict_min && scores[5] >= 0.5 {
            Verdict::Contradicts
        } else {
            Verdict::Unknown
        },
    )
}

impl Model {
    fn load(dir: &Path) -> anyhow::Result<Self> {
        Self::load_with_head(dir, serde_json::from_str(include_str!("head.json"))?)
    }

    fn load_with_head(dir: &Path, head: Head) -> anyhow::Result<Self> {
        let config: Config = serde_json::from_slice(&install::read(dir, "config.json")?)?;
        anyhow::ensure!(
            head.revision == install::MODEL.revision,
            "Mismatched evidence head."
        );
        let mut tokenizer = Tokenizer::from_bytes(install::read(dir, "tokenizer.json")?)
            .map_err(anyhow::Error::msg)?;
        tokenizer
            .with_truncation(None)
            .map_err(anyhow::Error::msg)?;
        tokenizer.with_padding(None);
        // Keep weights warm between checks without retaining pieces of a note.
        let mut vocab = tokenizer.get_model().clone();
        vocab.resize_cache(0);
        tokenizer.with_model(vocab);
        let vb = VarBuilder::from_buffered_safetensors(
            install::read(dir, "model.safetensors")?,
            DType::F32,
            &Device::Cpu,
        )?;
        let encoder = DebertaV2Model::load(vb.pp("deberta"), &config)?;
        let pooler = DebertaV2ContextPooler::load(vb.pp("deberta"), &config)?;
        let classifier = candle_nn::linear(pooler.output_dim()?, 3, vb.pp("classifier"))?;
        let correction = Linear::new(
            Tensor::new(head.weight, &Device::Cpu)?,
            Some(Tensor::new(&head.bias, &Device::Cpu)?),
        );
        Ok(Self {
            tokenizer,
            encoder,
            pooler,
            classifier,
            correction,
            support_min: head.support_min,
            conflict_min: head.conflict_min,
        })
    }

    fn encode(&self, pair: &Pair) -> anyhow::Result<Option<Encoding>> {
        // Bound even the tokenizer's work. Never issue a verdict on a prefix.
        if pair.passage.len() + pair.claim.len() > 16_384
            || paragraphs(&pair.passage).nth(MAX_PARAGRAPHS).is_some()
        {
            return Ok(None);
        }
        let encoded = self
            .tokenizer
            .encode((pair.passage.as_str(), pair.claim.as_str()), true)
            .map_err(|_| anyhow::anyhow!("Cannot tokenize this passage."))?;
        Ok((encoded.len() <= MAX_TOKENS).then_some(encoded))
    }

    fn scores(&self, batch: &[Encoding]) -> anyhow::Result<Vec<Vec<f32>>> {
        let width = batch.iter().map(Encoding::len).max().unwrap_or_default();
        let mut ids = vec![0u32; batch.len() * width];
        let mut mask = vec![0u32; ids.len()];
        for (i, encoding) in batch.iter().enumerate() {
            let range = i * width..i * width + encoding.len();
            ids[range.clone()].copy_from_slice(encoding.get_ids());
            mask[range].fill(1);
        }
        let shape = (batch.len(), width);
        let ids = Tensor::from_vec(ids, shape, &Device::Cpu)?;
        let mask = Tensor::from_vec(mask, shape, &Device::Cpu)?;
        let hidden = self.encoder.forward(&ids, None, Some(mask))?;
        let logits = self.classifier.forward(&self.pooler.forward(&hidden)?)?;
        let cls = hidden.narrow(1, 0, 1)?.squeeze(1)?.contiguous()?;
        let delta = self.correction.forward(&cls)?;
        let corrected = (&logits + delta.narrow(1, 0, 3)?)?;
        let support = (&logits + delta.narrow(1, 3, 3)?)?;
        let base = candle_nn::ops::softmax(&logits, D::Minus1)?;
        let adapted = candle_nn::ops::softmax(&corrected, D::Minus1)?;
        let guard = candle_nn::ops::softmax(&support, D::Minus1)?;
        Ok(Tensor::cat(&[base, adapted, guard], 1)?.to_vec2::<f32>()?)
    }

    fn classify(&self, pairs: &[Pair]) -> anyhow::Result<Vec<Verdict>> {
        let mut results = vec![Verdict::TooLong; pairs.len()];
        let mut batch = Vec::new();
        let mut indexes = Vec::new();
        for (i, pair) in pairs.iter().enumerate() {
            if let Some(input) = self.encode(pair)? {
                batch.push(input);
                indexes.push(i);
            }
        }
        // Keep a long passage from padding three short ones to 512 tokens.
        let width = batch.iter().map(Encoding::len).max().unwrap_or(1).max(1);
        let chunk = MAX_PAIRS.min(MAX_TOKENS / width);
        for (inputs, positions) in batch.chunks(chunk).zip(indexes.chunks(chunk)) {
            let scores = self.scores(inputs)?;
            anyhow::ensure!(
                scores.len() == positions.len(),
                "Incomplete evidence model output."
            );
            for (&i, row) in positions.iter().zip(scores) {
                results[i] = decide(&row, self.support_min, self.conflict_min)?;
            }
        }
        Ok(results)
    }

    // A vendor assertion in one paragraph and a different control's audit
    // in the next can look like verified evidence when read together.
    fn check(&self, pairs: &[Pair]) -> anyhow::Result<Vec<Verdict>> {
        let mut results = self.classify(pairs)?;
        for (pair, result) in pairs.iter().zip(&mut results) {
            if !matches!(result, Verdict::Supports | Verdict::Contradicts) {
                continue;
            }
            let parts = paragraphs(&pair.passage).collect::<Vec<_>>();
            if parts.len() < 2 {
                continue;
            }
            let inputs = parts
                .into_iter()
                .map(|part| Pair {
                    passage: part.to_owned(),
                    claim: pair.claim.clone(),
                })
                .collect::<Vec<_>>();
            let votes = self.classify(&inputs)?;
            if !votes.contains(result)
                || votes.iter().any(|v| *v != Verdict::Unknown && v != result)
            {
                *result = Verdict::Unknown;
            }
        }
        Ok(results)
    }
}

fn paragraphs(text: &str) -> impl Iterator<Item = &str> {
    BREAK
        .split(text)
        .map(str::trim)
        .filter(|part| !part.is_empty())
}

fn check_profile(app: &AppHandle, token: &str) -> Result<(), String> {
    if super::scope::current(app)?.token != token {
        return Err("Workspace or account changed.".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn evidence_check(
    app: AppHandle,
    token: String,
    pairs: Vec<Pair>,
) -> Result<Vec<Verdict>, String> {
    if pairs.is_empty()
        || pairs.len() > MAX_PAIRS
        || pairs
            .iter()
            .any(|p| p.passage.trim().is_empty() || p.claim.trim().is_empty())
    {
        return Err("Provide a claim and passage for each local check.".into());
    }
    let mut cache = CACHE.lock().await;
    check_profile(&app, &token)?;
    let dir = install::directory(&app)?;
    let result = tokio::task::spawn_blocking(move || {
        if cache.is_none() {
            let model = Model::load(&dir).map_err(|_| {
                "Could not load the evidence model. Remove it and install it again in Settings."
            })?;
            *cache = Some((model, Instant::now()));
        }
        let (model, used) = cache.as_mut().expect("loaded evidence model");
        let result = model
            .check(&pairs)
            .map_err(|_| "Could not check the passage locally.");
        *used = Instant::now();
        result
    })
    .await
    .map_err(|_| "The local evidence check stopped.")?;
    tokio::spawn(async {
        tokio::time::sleep(IDLE).await;
        let mut cache = CACHE.lock().await;
        if cache
            .as_ref()
            .is_some_and(|(_, used)| used.elapsed() >= IDLE)
        {
            cache.take();
        }
    });
    check_profile(&app, &token)?;
    Ok(result?)
}

#[cfg(test)]
mod tests;
