//! Semantic search across the notes folder and linked projects. Files are cut
//! into passages with exact line ranges, embedded on this Mac, and ranked by
//! meaning and wording together. A reference to a passage resolves back to its
//! live lines even after the file around it changed.
//!
//! The index is a cache of the files on disk, kept in app data (never in the
//! notes folder or a linked folder). `sync` reconciles it with a fresh walk,
//! re-reading only files whose size or modification time changed, so any
//! caller converges on the same state however many changes it missed.

mod chunk;
mod embed;
mod resolve;

use crate::agent::{projects, scope, workspace};
use chunk::Chunk;
use embed::{dot, Embedder, Term};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::Manager;

const DEFAULT_LIMIT: usize = 12;
const MAX_LIMIT: usize = 50;
/// Two sections of one long note can both be what the writer wants.
const PASSAGES_PER_DOC: usize = 2;
const MAX_FILE_BYTES: u64 = 1_000_000;
/// How much a word counts in the title and headings, against the body's 1.
const TITLE_WEIGHT: f32 = 1.8;
const SECTION_WEIGHT: f32 = 1.4;
/// A search checks the files again when the last check is older than this.
const STALE_AFTER: Duration = Duration::from_secs(3);
/// The cache on disk is rewritten at most this often. A missed write costs a
/// later sync re-reading the files changed since, nothing more.
const SAVE_EVERY: Duration = Duration::from_secs(15);
const FORMAT: u32 = 1;
const CACHE_DIR: &str = "semantic-index";
/// BM25's term saturation and length normalization.
const K1: f32 = 1.2;
const B: f32 = 0.75;
/// The embedder's own center counts as this many passages, so a small corpus
/// is centered mostly on language in general and a large one on itself.
const CENTER_PRIOR_WEIGHT: f32 = 24.0;
/// Shares of the final score.
const DENSE_SHARE: f32 = 0.55;
const LEXICAL_SHARE: f32 = 0.25;
const COVERAGE_SHARE: f32 = 0.10;
const TITLE_SHARE: f32 = 0.06;
const SECTION_SHARE: f32 = 0.04;
const PHRASE_BONUS: f32 = 0.05;
/// A passage needs this much meaning in common with the query, or half its words.
const DENSE_FLOOR: f32 = 0.25;
const MIN_COVERAGE: f32 = 0.5;

/// Where a document lives.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Origin {
    Note,
    Project { project: String, folder: String },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    Note,
    Project,
}

impl Origin {
    fn source(&self) -> Source {
        match self {
            Origin::Note => Source::Note,
            Origin::Project { .. } => Source::Project,
        }
    }

    fn of_id(id: &str) -> Source {
        if id.starts_with(projects::ID_PREFIX) {
            Source::Project
        } else {
            Source::Note
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Scope {
    #[default]
    All,
    Notes,
    Projects,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SemanticSearchRequest {
    pub query: String,
    pub limit: Option<usize>,
    pub scope: Option<Scope>,
    /// One project's name; only its files are searched.
    pub project: Option<String>,
    pub exclude_doc_id: Option<String>,
}

impl SemanticSearchRequest {
    fn admits(&self, doc: &Doc) -> bool {
        let scoped = matches!(
            (self.scope.unwrap_or_default(), &doc.origin),
            (Scope::All, _) | (Scope::Notes, Origin::Note) | (Scope::Projects, Origin::Project { .. })
        );
        let in_project = match (self.project.as_deref().map(str::trim).filter(|name| !name.is_empty()), &doc.origin) {
            (None, _) => true,
            (Some(name), Origin::Project { project, .. }) => project.eq_ignore_ascii_case(name),
            (Some(_), Origin::Note) => false,
        };
        scoped && in_project && self.exclude_doc_id.as_deref() != Some(doc.id.as_str())
    }
}

/// A passage that matches a search.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SemanticMatch {
    pub doc_id: String,
    pub source: Source,
    pub project_name: Option<String>,
    pub folder_label: Option<String>,
    pub title: String,
    pub section: Option<String>,
    pub start_line: usize,
    pub end_line: usize,
    pub snippet: String,
    pub anchor: String,
    /// Seconds since the Unix epoch.
    pub modified: i64,
    pub score: f32,
}

/// A writer's `@[...]` reference to a passage, as the composer made it.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReferenceToken {
    pub token: String,
    pub doc_id: String,
    pub title: Option<String>,
    pub section: Option<String>,
    pub start_line: usize,
    pub end_line: usize,
    pub anchor: Option<String>,
}

/// A reference found in its file as it is now, with the exact lines.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedReference {
    pub token: String,
    pub doc_id: String,
    pub source: Source,
    pub title: String,
    pub section: Option<String>,
    pub start_line: usize,
    pub end_line: usize,
    pub total_lines: usize,
    /// The passage moved since the reference was made.
    pub relocated: bool,
    /// `start_line..=end_line` as `12: text` lines.
    pub exact_excerpt: String,
}

impl ResolvedReference {
    /// The read as the agent and the panel see it.
    pub fn text(&self) -> String {
        let section = self.section.as_deref().map(|section| format!("\nSection: {section}")).unwrap_or_default();
        let moved = if self.relocated { " (the passage moved since it was referenced; these are its lines now)" } else { "" };
        format!(
            "## {}\nID: {}{section}\nLines {}-{} of {}{moved}\n\n{}",
            self.title, self.doc_id, self.start_line, self.end_line, self.total_lines, self.exact_excerpt
        )
    }
}

/// The reference `token` in `content`, the live text of the file `doc_id`.
fn reference(token: &ReferenceToken, doc_id: &str, content: &str) -> ResolvedReference {
    let title = crate::extract_title(content);
    let found = resolve::locate(
        content,
        &resolve::Wanted {
            start_line: token.start_line,
            end_line: token.end_line,
            anchor: token.anchor.as_deref(),
            section: token.section.as_deref(),
        },
    );
    let section = chunk::section_at(content, &title, found.start_line).or_else(|| token.section.clone().filter(|section| !section.is_empty()));
    ResolvedReference {
        token: token.token.clone(),
        doc_id: doc_id.to_owned(),
        source: Origin::of_id(doc_id),
        title,
        section,
        start_line: found.start_line,
        end_line: found.end_line,
        total_lines: found.total_lines,
        relocated: found.relocated,
        exact_excerpt: resolve::numbered(content, found.start_line, found.end_line),
    }
}

/// Search results as the agent reads them.
pub fn describe_matches(query: &str, matches: &[SemanticMatch]) -> String {
    if matches.is_empty() {
        return format!("No passages match {query:?}.");
    }
    let lines: Vec<String> = matches
        .iter()
        .map(|hit| {
            let section = hit.section.as_deref().map(|section| format!(" § {section}")).unwrap_or_default();
            format!(
                "- {} — {}{section} (lines {}-{}, modified {}): {}",
                hit.doc_id,
                hit.title,
                hit.start_line,
                hit.end_line,
                workspace::modified_label(hit.modified),
                hit.snippet
            )
        })
        .collect();
    format!("{} passages, best first.\n{}", matches.len(), lines.join("\n"))
}

/// The file's size and modification time: unchanged means not read again.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct Stamp {
    modified_ns: u64,
    len: u64,
}

impl Stamp {
    fn of(metadata: &std::fs::Metadata) -> Self {
        let modified_ns = metadata
            .modified()
            .ok()
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .map_or(0, |since| since.as_nanos() as u64);
        Self { modified_ns, len: metadata.len() }
    }

    fn seconds(&self) -> i64 {
        (self.modified_ns / 1_000_000_000) as i64
    }
}

#[derive(Clone, Serialize, Deserialize)]
struct Passage {
    section: Option<String>,
    start_line: usize,
    end_line: usize,
    snippet: String,
    anchor: String,
    /// Stems with their weighted counts, sorted by stem.
    terms: Vec<(String, f32)>,
    /// How many body words it has, for BM25's length normalization.
    length: f32,
    /// A unit vector, or empty when nothing in the passage could be embedded.
    #[serde(with = "packed")]
    vector: Vec<f32>,
    /// `vector · center` for the current corpus.
    #[serde(skip)]
    center_dot: f32,
}

impl Passage {
    fn new(chunk: Chunk, title: &str, embedder: &dyn Embedder) -> Self {
        let mut terms: Vec<Term> = Vec::new();
        embed::terms(title, TITLE_WEIGHT, &mut terms);
        if let Some(section) = &chunk.section {
            embed::terms(section, SECTION_WEIGHT, &mut terms);
        }
        let body_start = terms.len();
        embed::terms(&chunk.text, 1.0, &mut terms);
        let length = (terms.len() - body_start) as f32;
        let mut vector = embedder.embed(&terms);
        if vector.iter().all(|x| *x == 0.0) {
            vector.clear();
        }
        let mut counts: HashMap<String, f32> = HashMap::new();
        for term in terms {
            *counts.entry(term.stem).or_default() += term.weight;
        }
        let mut terms: Vec<(String, f32)> = counts.into_iter().collect();
        terms.sort_by(|a, b| a.0.cmp(&b.0));
        Self {
            section: chunk.section,
            start_line: chunk.start_line,
            end_line: chunk.end_line,
            snippet: chunk.snippet,
            anchor: chunk.anchor,
            terms,
            length,
            vector,
            center_dot: 0.0,
        }
    }

    fn count(&self, stem: &str) -> f32 {
        self.terms.binary_search_by(|(term, _)| term.as_str().cmp(stem)).map_or(0.0, |at| self.terms[at].1)
    }
}

#[derive(Clone, Serialize, Deserialize)]
struct Doc {
    id: String,
    path: PathBuf,
    origin: Origin,
    title: String,
    stamp: Stamp,
    passages: Vec<Passage>,
}

impl Doc {
    fn read(found: &Found, stamp: Stamp, embedder: &dyn Embedder) -> Option<Self> {
        let content = std::fs::read_to_string(&found.path).ok()?;
        let title = crate::extract_title(&content);
        let passages = chunk::chunk_markdown(&content, &title).into_iter().map(|chunk| Passage::new(chunk, &title, embedder)).collect();
        Some(Self { id: found.id.clone(), path: found.path.clone(), origin: found.origin.clone(), title, stamp, passages })
    }

    fn found(&self, passage: &Passage, score: f32) -> SemanticMatch {
        let (project_name, folder_label) = match &self.origin {
            Origin::Note => (None, None),
            Origin::Project { project, folder } => (Some(project.clone()), Some(folder.clone())),
        };
        SemanticMatch {
            doc_id: self.id.clone(),
            source: self.origin.source(),
            project_name,
            folder_label,
            title: self.title.clone(),
            section: passage.section.clone(),
            start_line: passage.start_line,
            end_line: passage.end_line,
            snippet: passage.snippet.clone(),
            anchor: passage.anchor.clone(),
            modified: self.stamp.seconds(),
            score,
        }
    }
}

/// A markdown file a walk found, and where it belongs.
pub struct Found {
    pub path: PathBuf,
    pub id: String,
    pub origin: Origin,
}

#[derive(Debug, Default, PartialEq)]
pub struct SyncReport {
    /// Unchanged files kept without reading them.
    pub reused: usize,
    pub read: usize,
    pub removed: usize,
}

/// What every passage is weighed against: word rarity, length, and the
/// direction all of the corpus shares.
#[derive(Default)]
struct Stats {
    df: HashMap<String, u32>,
    passages: usize,
    average_length: f32,
    center: Vec<f32>,
    center_norm2: f32,
}

#[derive(Serialize, Deserialize)]
struct Saved {
    format: u32,
    embedder: String,
    docs: Vec<Doc>,
}

pub struct Index {
    embedder: &'static dyn Embedder,
    docs: HashMap<String, Doc>,
    stats: Stats,
    file: Option<PathBuf>,
    unsaved: bool,
    saved_at: Option<Instant>,
}

impl Index {
    /// The index cached in `file`, or an empty one when there is none from this embedder.
    pub fn open(embedder: &'static dyn Embedder, file: Option<PathBuf>) -> Self {
        let saved = file
            .as_deref()
            .and_then(|file| std::fs::read(file).ok())
            .and_then(|bytes| serde_json::from_slice::<Saved>(&bytes).ok())
            .filter(|saved| saved.format == FORMAT && saved.embedder == embedder.id());
        let docs = saved.map(|saved| saved.docs.into_iter().map(|doc| (doc.id.clone(), doc)).collect()).unwrap_or_default();
        let mut index = Self { embedder, docs, stats: Stats::default(), file, unsaved: false, saved_at: None };
        index.recount();
        index
    }

    /// Brings the index in line with `found`, the files there are now.
    pub fn sync(&mut self, found: Vec<Found>) -> SyncReport {
        let mut report = SyncReport::default();
        let mut docs = HashMap::with_capacity(found.len());
        let mut moved = false;
        for file in found {
            let Ok(metadata) = std::fs::metadata(&file.path) else { continue };
            if metadata.len() > MAX_FILE_BYTES || docs.contains_key(&file.id) {
                continue;
            }
            let stamp = Stamp::of(&metadata);
            let doc = match self.docs.remove(&file.id) {
                Some(mut doc) if doc.stamp == stamp => {
                    moved |= doc.path != file.path || doc.origin != file.origin;
                    doc.path = file.path;
                    doc.origin = file.origin;
                    report.reused += 1;
                    doc
                }
                _ => {
                    let Some(doc) = Doc::read(&file, stamp, self.embedder) else { continue };
                    report.read += 1;
                    doc
                }
            };
            docs.insert(doc.id.clone(), doc);
        }
        report.removed = self.docs.len();
        self.docs = docs;
        if report.read > 0 || report.removed > 0 {
            self.recount();
        }
        self.unsaved |= moved || report.read > 0 || report.removed > 0;
        report
    }

    fn recount(&mut self) {
        let mut stats = Stats { center: vec![0.0; self.embedder.dim()], ..Stats::default() };
        let mut embedded = 0.0;
        let mut length = 0.0;
        for passage in self.docs.values().flat_map(|doc| &doc.passages) {
            stats.passages += 1;
            length += passage.length;
            for (stem, _) in &passage.terms {
                *stats.df.entry(stem.clone()).or_default() += 1;
            }
            if passage.vector.len() == stats.center.len() {
                embedded += 1.0;
                stats.center.iter_mut().zip(&passage.vector).for_each(|(sum, x)| *sum += x);
            }
        }
        stats.average_length = if stats.passages > 0 { (length / stats.passages as f32).max(1.0) } else { 1.0 };
        if let Some(prior) = self.embedder.prior_center() {
            stats.center.iter_mut().zip(prior).for_each(|(sum, x)| *sum += CENTER_PRIOR_WEIGHT * x);
        }
        let scale = 1.0 / (embedded + CENTER_PRIOR_WEIGHT);
        stats.center.iter_mut().for_each(|x| *x *= scale);
        stats.center_norm2 = dot(&stats.center, &stats.center);
        for passage in self.docs.values_mut().flat_map(|doc| doc.passages.iter_mut()) {
            passage.center_dot = if passage.vector.len() == stats.center.len() { dot(&passage.vector, &stats.center) } else { 0.0 };
        }
        self.stats = stats;
    }

    /// Writes the cache when it changed, at most every `SAVE_EVERY` unless `now`.
    pub fn save(&mut self, now: bool) {
        let Some(file) = self.file.clone() else { return };
        if !self.unsaved || (!now && self.saved_at.is_some_and(|at| at.elapsed() < SAVE_EVERY)) {
            return;
        }
        let saved = Saved { format: FORMAT, embedder: self.embedder.id().to_owned(), docs: self.docs.values().cloned().collect() };
        let written = serde_json::to_vec(&saved).map_err(std::io::Error::other).and_then(|bytes| {
            if let Some(parent) = file.parent() {
                std::fs::create_dir_all(parent)?;
            }
            let temporary = file.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
            std::fs::write(&temporary, bytes)?;
            std::fs::rename(&temporary, &file)
        });
        match written {
            Ok(()) => {
                self.unsaved = false;
                self.saved_at = Some(Instant::now());
            }
            Err(error) => eprintln!("Couldn't save the semantic index: {error}"),
        }
    }

    /// The passages that best match `request`, or the latest changed documents for an empty query.
    pub fn search(&self, request: &SemanticSearchRequest) -> Vec<SemanticMatch> {
        let limit = request.limit.unwrap_or(DEFAULT_LIMIT).clamp(1, MAX_LIMIT);
        let docs: Vec<&Doc> = self.docs.values().filter(|doc| request.admits(doc) && !doc.passages.is_empty()).collect();
        let mut terms = Vec::new();
        embed::terms(&request.query, 1.0, &mut terms);
        if terms.is_empty() {
            return if request.query.trim().is_empty() { recent(docs, limit) } else { Vec::new() };
        }
        let query = Query::new(&request.query, terms, &self.stats, self.embedder);
        let mut scored: Vec<(Signals, &Doc, &Passage)> = Vec::new();
        for doc in docs {
            let title = stems_of(&doc.title);
            for passage in &doc.passages {
                scored.push((query.signals(doc, &title, passage), doc, passage));
            }
        }
        let top_lexical = scored.iter().map(|(signals, ..)| signals.lexical).fold(0.0, f32::max);
        let mut ranked: Vec<(f32, &Doc, &Passage)> = scored
            .into_iter()
            .filter(|(signals, ..)| signals.relevant())
            .map(|(signals, doc, passage)| (signals.score(top_lexical), doc, passage))
            .collect();
        ranked.sort_by(|a, b| b.0.total_cmp(&a.0).then_with(|| b.1.stamp.modified_ns.cmp(&a.1.stamp.modified_ns)));
        let mut per_doc: HashMap<&str, usize> = HashMap::new();
        let mut matches = Vec::new();
        for (score, doc, passage) in ranked {
            let taken = per_doc.entry(doc.id.as_str()).or_default();
            if *taken == PASSAGES_PER_DOC {
                continue;
            }
            *taken += 1;
            matches.push(doc.found(passage, score));
            if matches.len() == limit {
                break;
            }
        }
        matches
    }

    /// The document a hand-typed reference names: its ID, its title, or `Project/Title`.
    fn named(&self, label: &str) -> Option<&Doc> {
        let label = label.trim().trim_start_matches(projects::ID_PREFIX).to_lowercase();
        let names = |doc: &Doc| -> Vec<String> {
            let mut names = vec![doc.id.trim_start_matches(projects::ID_PREFIX).to_lowercase(), doc.title.to_lowercase()];
            if let Origin::Project { project, .. } = &doc.origin {
                names.push(format!("{}/{}", project, doc.title).to_lowercase());
            }
            names
        };
        self.docs
            .values()
            .filter(|doc| names(doc).contains(&label))
            .max_by_key(|doc| (doc.origin == Origin::Note, doc.stamp.modified_ns))
    }
}

/// Each document's opening passage, latest changed first.
fn recent(mut docs: Vec<&Doc>, limit: usize) -> Vec<SemanticMatch> {
    docs.sort_by(|a, b| b.stamp.modified_ns.cmp(&a.stamp.modified_ns).then_with(|| a.id.cmp(&b.id)));
    docs.into_iter().take(limit).map(|doc| doc.found(&doc.passages[0], 0.0)).collect()
}

fn stems_of(text: &str) -> HashSet<String> {
    let mut terms = Vec::new();
    embed::terms(text, 1.0, &mut terms);
    terms.into_iter().map(|term| term.stem).collect()
}

struct Query<'a> {
    /// Each distinct stem with its BM25 weight.
    stems: Vec<(String, f32)>,
    vector: Vec<f32>,
    /// How much of the query the embedder understood; meaning counts only that far.
    understood: f32,
    center_dot: f32,
    centered_norm: f32,
    /// The words in order, lowercase, when there are several.
    phrase: Option<String>,
    stats: &'a Stats,
}

/// How a passage relates to a query, before weighing.
struct Signals {
    /// Cosine after removing what the whole corpus shares.
    dense: f32,
    lexical: f32,
    /// Share of the query's words it holds.
    coverage: f32,
    title: f32,
    section: f32,
    phrase: bool,
}

impl Signals {
    fn relevant(&self) -> bool {
        self.dense >= DENSE_FLOOR || self.coverage >= MIN_COVERAGE
    }

    fn score(&self, top_lexical: f32) -> f32 {
        let lexical = if top_lexical > 0.0 { self.lexical / top_lexical } else { 0.0 };
        DENSE_SHARE * self.dense.max(0.0)
            + LEXICAL_SHARE * lexical
            + COVERAGE_SHARE * self.coverage
            + TITLE_SHARE * self.title
            + SECTION_SHARE * self.section
            + if self.phrase { PHRASE_BONUS } else { 0.0 }
    }
}

impl<'a> Query<'a> {
    fn new(text: &str, mut terms: Vec<Term>, stats: &'a Stats, embedder: &dyn Embedder) -> Self {
        let documents = stats.passages as f32;
        let df = |stem: &str| stats.df.get(stem).copied().unwrap_or(0) as f32;
        let mut stems: Vec<(String, f32)> = Vec::new();
        for term in &mut terms {
            // Rare words carry the query's meaning; common ones say little.
            term.weight = (1.0 + (documents + 1.0) / (df(&term.stem) + 1.0)).ln();
            if !stems.iter().any(|(stem, _)| *stem == term.stem) {
                let n = df(&term.stem);
                stems.push((term.stem.clone(), (1.0 + (documents - n + 0.5) / (n + 0.5)).ln()));
            }
        }
        let vector = embedder.embed(&terms);
        let understood = embedder.understood(&terms);
        let center_dot = if vector.len() == stats.center.len() { dot(&vector, &stats.center) } else { 0.0 };
        let centered_norm = (1.0 - 2.0 * center_dot + stats.center_norm2).max(1e-6).sqrt();
        let phrase = (terms.len() > 1).then(|| text.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase());
        Self { stems, vector, understood, center_dot, centered_norm, phrase, stats }
    }

    fn signals(&self, doc: &Doc, title: &HashSet<String>, passage: &Passage) -> Signals {
        let stats = self.stats;
        let dense = if passage.vector.len() == self.vector.len() && self.vector.iter().any(|x| *x != 0.0) {
            let centered_norm = (1.0 - 2.0 * passage.center_dot + stats.center_norm2).max(1e-6).sqrt();
            self.understood * (dot(&self.vector, &passage.vector) - self.center_dot - passage.center_dot + stats.center_norm2)
                / (self.centered_norm * centered_norm)
        } else {
            0.0
        };
        let length_ratio = passage.length / stats.average_length;
        let mut lexical = 0.0;
        let mut held = 0;
        for (stem, weight) in &self.stems {
            let count = passage.count(stem);
            if count > 0.0 {
                held += 1;
                lexical += weight * count * (K1 + 1.0) / (count + K1 * (1.0 - B + B * length_ratio));
            }
        }
        let share = |set: &HashSet<String>| self.stems.iter().filter(|(stem, _)| set.contains(stem)).count() as f32 / self.stems.len() as f32;
        let section = passage.section.as_deref().map(stems_of).unwrap_or_default();
        let phrase = self.phrase.as_deref().is_some_and(|phrase| {
            [doc.title.as_str(), passage.section.as_deref().unwrap_or(""), passage.snippet.as_str()]
                .iter()
                .any(|text| text.to_lowercase().contains(phrase))
        });
        Signals { dense, lexical, coverage: held as f32 / self.stems.len() as f32, title: share(title), section: share(&section), phrase }
    }
}

/// Vectors on disk as one scale and signed bytes, a quarter of their size as floats.
mod packed {
    use base64::Engine;
    use serde::{Deserialize, Deserializer, Serializer};

    pub fn serialize<S: Serializer>(vector: &[f32], serializer: S) -> Result<S::Ok, S::Error> {
        let scale = vector.iter().fold(0.0f32, |top, x| top.max(x.abs()));
        let bytes: Vec<u8> = vector
            .iter()
            .map(|x| if scale > 0.0 { (x / scale * 127.0).round() as i8 as u8 } else { 0 })
            .collect();
        serializer.serialize_str(&format!("{scale}:{}", base64::engine::general_purpose::STANDARD.encode(bytes)))
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Vec<f32>, D::Error> {
        let text = String::deserialize(deserializer)?;
        let (scale, data) = text.split_once(':').ok_or_else(|| serde::de::Error::custom("packed vector without a scale"))?;
        let scale: f32 = scale.parse().map_err(serde::de::Error::custom)?;
        let bytes = base64::engine::general_purpose::STANDARD.decode(data).map_err(serde::de::Error::custom)?;
        Ok(bytes.into_iter().map(|byte| f32::from(byte as i8) / 127.0 * scale).collect())
    }
}

/// What to index right now, read from the app's settings and projects.
struct Sources {
    root: Option<PathBuf>,
    ignored: Vec<String>,
    projects: Vec<projects::Project>,
    cache_dir: Option<PathBuf>,
}

impl Sources {
    async fn current(app: &tauri::AppHandle) -> Result<Self, String> {
        let (root, ignored) = {
            let state = app.state::<crate::AppState>();
            let root = state.app_config.read().expect("app_config read lock").notes_folder.clone().map(PathBuf::from);
            let ignored = crate::get_effective_ignored_dirs(&state.settings.read().expect("settings read lock"));
            (root, ignored)
        };
        let (include_projects, partition) = match root.as_deref() {
            Some(root) => scope::search_scope(app, root)?,
            None => (true, None),
        };
        let mut cache_dir = app.path().app_data_dir().ok().map(|dir| dir.join(CACHE_DIR));
        if let Some(partition) = partition {
            // Never reopen a combined index after a grant or identity change.
            cache_dir = cache_dir.map(|dir| dir.join(partition));
        }
        Ok(Self {
            root,
            ignored,
            // A projects file that can't be read leaves the notes searchable.
            projects: if include_projects { projects::read(app).await.unwrap_or_default() } else { Vec::new() },
            cache_dir,
        })
    }

    /// One cache per notes folder, since note IDs are relative to it.
    fn cache_file(&self) -> Option<PathBuf> {
        use sha2::{Digest, Sha256};
        let name = match &self.root {
            Some(root) => format!("{:x}", Sha256::digest(root.to_string_lossy().as_bytes()))[..16].to_owned(),
            None => "global".to_owned(),
        };
        self.cache_dir.as_ref().map(|dir| dir.join(format!("{name}.json")))
    }

    fn files(&self) -> Vec<Found> {
        let mut found = self.root.as_deref().map(|root| notes_in(root, &self.ignored)).unwrap_or_default();
        found.extend(projects::linked_files(&self.projects, &self.ignored).into_iter().map(|file| Found {
            path: file.path,
            id: file.id,
            origin: Origin::Project { project: file.project, folder: file.folder },
        }));
        found
    }
}

/// The notes under `root`, walked the way the notes list walks them.
fn notes_in(root: &Path, ignored: &[String]) -> Vec<Found> {
    walkdir::WalkDir::new(root)
        .max_depth(10)
        .into_iter()
        .filter_entry(|entry| crate::is_visible_notes_entry(entry, ignored))
        .flatten()
        .filter(|entry| entry.file_type().is_file())
        .filter_map(|entry| {
            let id = crate::id_from_abs_path(root, entry.path(), ignored)?;
            Some(Found { path: entry.into_path(), id, origin: Origin::Note })
        })
        .collect()
}

/// The app's index, kept on `AppState`.
#[derive(Default)]
pub struct Semantic {
    index: Mutex<Option<Index>>,
    /// Something changed since the last sync; the next search syncs first.
    stale: AtomicBool,
    synced_at: Mutex<Option<Instant>>,
}

impl Semantic {
    pub fn invalidate(&self) {
        self.stale.store(true, Ordering::SeqCst);
    }

    /// Runs `work` on an index that matches the files as they are. Blocks.
    fn fresh<T>(&self, sources: &Sources, work: impl FnOnce(&Index) -> T) -> T {
        let mut slot = self.index.lock().expect("semantic index lock");
        let file = sources.cache_file();
        let reopened = slot.as_ref().is_none_or(|index| index.file != file);
        if reopened {
            if let Some(previous) = slot.as_mut() {
                previous.save(true);
            }
            *slot = Some(Index::open(embed::system(), file));
        }
        let index = slot.as_mut().expect("the index was just opened");
        let invalidated = self.stale.swap(false, Ordering::SeqCst);
        let mut synced_at = self.synced_at.lock().expect("semantic sync time lock");
        if reopened || invalidated || synced_at.is_none_or(|at| at.elapsed() >= STALE_AFTER) {
            index.sync(sources.files());
            *synced_at = Some(Instant::now());
            index.save(false);
        }
        work(index)
    }
}

async fn on_index<T: Send + 'static>(app: &tauri::AppHandle, work: impl FnOnce(&Index) -> T + Send + 'static) -> Result<T, String> {
    let sources = Sources::current(app).await?;
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || app.state::<crate::AppState>().semantic.fresh(&sources, work))
        .await
        .map_err(|error| format!("Search failed: {error}"))
}

pub async fn search(app: &tauri::AppHandle, request: SemanticSearchRequest) -> Result<Vec<SemanticMatch>, String> {
    on_index(app, move |index| index.search(&request)).await
}

/// Builds the index in the background, so the first search is quick.
pub fn warm(app: &tauri::AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let _ = on_index(&app, |_| ()).await;
    });
}

/// The saved file behind a note or project file ID.
async fn file_for(app: &tauri::AppHandle, id: &str) -> Result<PathBuf, String> {
    if Origin::of_id(id) == Source::Project {
        if !scope::current(app)?.projects {
            return Err("Linked projects are disabled for this workspace.".into());
        }
        return projects::note_path(app, id).await;
    }
    let folder = app.state::<crate::AppState>().app_config.read().expect("app_config read lock").notes_folder.clone();
    let root = tokio::fs::canonicalize(folder.ok_or("Notes folder not set")?).await.map_err(|error| error.to_string())?;
    workspace::note_path(&root, id).await
}

async fn resolve_one(app: &tauri::AppHandle, token: &ReferenceToken) -> Result<ResolvedReference, String> {
    let (id, path) = match file_for(app, &token.doc_id).await {
        Ok(path) => (token.doc_id.clone(), path),
        Err(error) => {
            let names = [Some(token.doc_id.clone()), token.title.clone()];
            let named = on_index(app, move |index| names.iter().flatten().find_map(|name| index.named(name)).map(|doc| doc.id.clone())).await?;
            let id = named.ok_or(error)?;
            let path = file_for(app, &id).await?;
            (id, path)
        }
    };
    let content = tokio::fs::read_to_string(&path).await.map_err(|error| error.to_string())?;
    Ok(reference(token, &id, &content))
}

/// Each token found in its file as it is now. A token whose file is gone is left out.
pub async fn resolve(app: &tauri::AppHandle, tokens: Vec<ReferenceToken>) -> Vec<ResolvedReference> {
    let mut resolved = Vec::with_capacity(tokens.len());
    for token in &tokens {
        if let Ok(found) = resolve_one(app, token).await {
            resolved.push(found);
        }
    }
    resolved
}

/// A token from its text alone, for the agent: `@[Label#L12-L19]` or an ID with lines.
pub fn token_from(text: Option<&str>, id: Option<&str>, lines: (Option<usize>, Option<usize>), anchor: Option<&str>, section: Option<&str>) -> Result<ReferenceToken, String> {
    let parsed = text.and_then(resolve::parse_token);
    let (doc_id, start, end) = match (id.filter(|id| !id.trim().is_empty()), parsed) {
        (Some(id), parsed) => {
            let start = lines.0.or(parsed.map(|(_, start, _)| start)).unwrap_or(1);
            (id.trim().to_owned(), start, lines.1.or(parsed.map(|(.., end)| end)).unwrap_or(start))
        }
        (None, Some((label, start, end))) => (label.to_owned(), lines.0.unwrap_or(start), lines.1.unwrap_or(end)),
        (None, None) => return Err("Pass a token like @[Title#L12-L19], or an id with start_line and end_line".into()),
    };
    Ok(ReferenceToken {
        token: text.map(str::to_owned).unwrap_or_else(|| format!("@[{doc_id}#L{start}-{end}]")),
        doc_id,
        title: None,
        section: section.map(str::to_owned),
        start_line: start,
        end_line: end.max(start),
        anchor: anchor.map(str::to_owned),
    })
}

#[tauri::command]
pub async fn semantic_search(app: tauri::AppHandle, request: SemanticSearchRequest) -> Result<Vec<SemanticMatch>, String> {
    search(&app, request).await
}

#[tauri::command]
pub async fn resolve_note_references(app: tauri::AppHandle, tokens: Vec<ReferenceToken>) -> Result<Vec<ResolvedReference>, String> {
    Ok(resolve(&app, tokens).await)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixture {
        base: PathBuf,
        notes: PathBuf,
        project: PathBuf,
    }

    impl Fixture {
        fn new() -> Self {
            let base = std::env::temp_dir().join(format!("chatgsd-semantic-{}", uuid::Uuid::new_v4()));
            let (notes, project) = (base.join("notes"), base.join("linked"));
            std::fs::create_dir_all(notes.join("ops")).unwrap();
            std::fs::create_dir_all(&project).unwrap();
            Self { base, notes, project }
        }

        fn write(&self, path: &Path, content: &str) {
            std::fs::write(path, content).unwrap();
        }

        fn found(&self) -> Vec<Found> {
            let mut found = notes_in(&self.notes, &[]);
            for entry in std::fs::read_dir(&self.project).unwrap().flatten() {
                let name = entry.file_name().to_string_lossy().trim_end_matches(".md").to_owned();
                found.push(Found {
                    path: entry.path(),
                    id: format!("project:Docs/linked/{name}"),
                    origin: Origin::Project { project: "Docs".into(), folder: "linked".into() },
                });
            }
            found
        }

        /// Every file under the notes and linked folders, to prove nothing is written there.
        fn tree(&self) -> Vec<PathBuf> {
            let mut files: Vec<PathBuf> = walkdir::WalkDir::new(&self.base).into_iter().flatten().map(|entry| entry.into_path()).filter(|path| !path.starts_with(self.base.join("app"))).collect();
            files.sort();
            files
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.base);
        }
    }

    #[test]
    fn switching_search_partitions_drops_unshared_projects_and_same_named_notes() {
        let fixture = Fixture::new();
        let other = fixture.base.join("other");
        std::fs::create_dir(&other).unwrap();
        fixture.write(&fixture.notes.join("Trial.md"), "Alpha forecast");
        fixture.write(&other.join("Trial.md"), "Beta forecast");
        fixture.write(&fixture.project.join("History.md"), "Project forecast");
        let mut sources = Sources {
            root: Some(fixture.notes.clone()), ignored: vec![],
            projects: vec![projects::Project {
                id: "1".into(), name: "Docs".into(),
                folders: vec![projects::Folder {
                    label: "linked".into(), path: fixture.project.canonicalize().unwrap().to_string_lossy().into_owned(),
                }],
            }],
            cache_dir: Some(fixture.base.join("app")),
        };
        let semantic = Semantic::default();
        let results = |sources: &Sources| semantic.fresh(sources, |index| {
            query(index, "forecast").into_iter().map(|item| item.snippet).collect::<Vec<_>>()
        });
        assert_eq!(results(&sources).len(), 2);
        sources.projects.clear();
        sources.cache_dir = Some(fixture.base.join("app/private"));
        assert_eq!(results(&sources), ["Alpha forecast"]);
        sources.root = Some(other);
        assert_eq!(results(&sources), ["Beta forecast"]);
    }

    fn handbook(fixture: &Fixture) {
        fixture.write(&fixture.notes.join("handbook.md"), "# Handbook\n\nWelcome aboard. This page collects team habits.\n\n## Sign-in\n\nEveryone authenticates with the company identity provider and a password.\nAccounts lock after five failed attempts.\n\n## Lunch\n\nThe kitchen serves soup and sandwiches at noon.\n");
        fixture.write(&fixture.notes.join("ops/garden.md"), "# Garden\n\nWater the tomatoes every morning. Prune the roses in spring.\n");
        fixture.write(&fixture.project.join("billing.md"), "# Billing\n\n## Invoices\n\nCustomers receive an invoice each month with the amount due and the payment date.\n");
        fixture.write(&fixture.project.join("release.md"), "# Release\n\nBuild the DMG, notarize it, and publish the update feed.\n");
    }

    fn query(index: &Index, text: &str) -> Vec<SemanticMatch> {
        index.search(&SemanticSearchRequest { query: text.into(), ..Default::default() })
    }

    fn top(index: &Index, text: &str) -> Option<(String, Option<String>)> {
        query(index, text).into_iter().next().map(|hit| (hit.doc_id, hit.section))
    }

    fn indexed(fixture: &Fixture, embedder: &'static dyn Embedder) -> Index {
        let mut index = Index::open(embedder, None);
        index.sync(fixture.found());
        index
    }

    #[test]
    fn meaning_finds_passages_that_share_no_words_with_the_query() {
        let fixture = Fixture::new();
        handbook(&fixture);
        let index = indexed(&fixture, embed::system());
        if embed::system().id() == embed::Portable.id() {
            eprintln!("NaturalLanguage is unavailable here; the portable embedder's own test covers word roots");
            return;
        }
        assert_eq!(top(&index, "username and passcode"), Some(("handbook".into(), Some("Sign-in".into()))));
        assert_eq!(top(&index, "bill sent to clients"), Some(("project:Docs/linked/billing".into(), Some("Invoices".into()))));
        assert_eq!(top(&index, "vegetables and flowers"), Some(("ops/garden".into(), None)));
        assert_eq!(top(&index, "food at midday"), Some(("handbook".into(), Some("Lunch".into()))));
    }

    #[test]
    fn the_portable_embedder_matches_word_roots_across_notes_and_projects() {
        let fixture = Fixture::new();
        handbook(&fixture);
        let index = indexed(&fixture, &embed::Portable);
        assert_eq!(top(&index, "authentication passwords"), Some(("handbook".into(), Some("Sign-in".into()))));
        assert_eq!(top(&index, "invoicing customer"), Some(("project:Docs/linked/billing".into(), Some("Invoices".into()))));
        assert_eq!(top(&index, "notarizing dmg"), Some(("project:Docs/linked/release".into(), None)));
    }

    #[test]
    fn unrelated_queries_find_nothing() {
        let fixture = Fixture::new();
        handbook(&fixture);
        for embedder in [embed::system(), &embed::Portable] {
            let index = indexed(&fixture, embedder);
            for noise in ["kubernetes cluster autoscaling", "football world cup results", "zxqv plorf", "the of and"] {
                assert!(query(&index, noise).is_empty(), "{} found {:?} for {noise:?}", embedder.id(), query(&index, noise));
            }
        }
    }

    #[test]
    fn an_empty_query_lists_each_documents_opening_latest_first() {
        let fixture = Fixture::new();
        handbook(&fixture);
        let past = std::time::SystemTime::now() - Duration::from_secs(3600);
        std::fs::File::options().write(true).open(fixture.notes.join("ops/garden.md")).unwrap().set_modified(past).unwrap();
        let index = indexed(&fixture, &embed::Portable);
        let hits = query(&index, "  ");
        assert_eq!(hits.len(), 4);
        assert_eq!(hits.last().map(|hit| hit.doc_id.as_str()), Some("ops/garden"));
        assert!(hits.iter().all(|hit| hit.start_line == 1));
    }

    #[test]
    fn scope_project_and_exclusion_narrow_the_search() {
        let fixture = Fixture::new();
        handbook(&fixture);
        let index = indexed(&fixture, &embed::Portable);
        let ids = |request: SemanticSearchRequest| index.search(&request).into_iter().map(|hit| hit.doc_id).collect::<Vec<_>>();
        let all = SemanticSearchRequest::default();
        let notes = ids(SemanticSearchRequest { scope: Some(Scope::Notes), ..all.clone() });
        assert_eq!(notes.len(), 2);
        assert!(notes.iter().all(|id| !id.starts_with("project:")));
        let projects = ids(SemanticSearchRequest { scope: Some(Scope::Projects), ..all.clone() });
        assert!(projects.len() == 2 && projects.iter().all(|id| id.starts_with("project:Docs/")));
        assert!(ids(SemanticSearchRequest { project: Some("docs".into()), ..all.clone() }).iter().all(|id| id.starts_with("project:")));
        assert!(ids(SemanticSearchRequest { project: Some("Other".into()), ..all.clone() }).is_empty());
        assert!(!ids(SemanticSearchRequest { exclude_doc_id: Some("handbook".into()), ..all }).contains(&"handbook".to_owned()));
    }

    #[test]
    fn a_long_document_offers_at_most_two_passages() {
        let fixture = Fixture::new();
        let sections: Vec<String> = (1..=5).map(|n| format!("## Password rule {n}\n\nPasswords need {n} symbols and rotate yearly.\n")).collect();
        fixture.write(&fixture.notes.join("policy.md"), &format!("# Policy\n\n{}", sections.join("\n")));
        let index = indexed(&fixture, &embed::Portable);
        let hits = query(&index, "password symbols");
        assert_eq!(hits.len(), 2);
        assert!(hits[0].start_line != hits[1].start_line);
    }

    #[test]
    fn syncing_reuses_unchanged_files_and_follows_edits_and_deletions() {
        let fixture = Fixture::new();
        handbook(&fixture);
        let before = fixture.tree();
        let cache = fixture.base.join("app").join(CACHE_DIR).join("test.json");
        let mut index = Index::open(&embed::Portable, Some(cache.clone()));
        assert_eq!(index.sync(fixture.found()), SyncReport { reused: 0, read: 4, removed: 0 });
        index.save(true);
        assert!(cache.is_file());

        let mut reopened = Index::open(&embed::Portable, Some(cache.clone()));
        assert_eq!(reopened.sync(fixture.found()), SyncReport { reused: 4, read: 0, removed: 0 }, "a restart reads nothing unchanged");
        assert_eq!(top(&reopened, "invoicing customer").map(|(id, _)| id), Some("project:Docs/linked/billing".into()), "vectors survive the cache");

        fixture.write(&fixture.notes.join("ops/garden.md"), "# Garden\n\nThe greenhouse heater keeps seedlings warm in winter.\n");
        std::fs::remove_file(fixture.project.join("release.md")).unwrap();
        assert_eq!(reopened.sync(fixture.found()), SyncReport { reused: 2, read: 1, removed: 1 });
        assert_eq!(top(&reopened, "greenhouse heater").map(|(id, _)| id), Some("ops/garden".into()));
        assert!(query(&reopened, "notarizing dmg").is_empty(), "a deleted file no longer matches");

        reopened.save(true);
        let other_embedder = Index::open(embed::system(), Some(cache));
        if embed::system().id() != embed::Portable.id() {
            assert!(other_embedder.docs.is_empty(), "a cache from another embedder is not mixed in");
        }
        let mut after = fixture.tree();
        after.retain(|path| !path.ends_with("release.md"));
        let mut expected = before;
        expected.retain(|path| !path.ends_with("release.md"));
        assert_eq!(after, expected, "nothing is written in the notes or linked folders");
    }

    #[test]
    fn a_reference_resolves_to_its_exact_lines_and_follows_them_after_edits() {
        let fixture = Fixture::new();
        handbook(&fixture);
        let index = indexed(&fixture, &embed::Portable);
        let hit = query(&index, "authentication passwords").remove(0);
        let token = ReferenceToken {
            token: "@[Handbook#L5-8]".into(),
            doc_id: hit.doc_id.clone(),
            title: Some(hit.title.clone()),
            section: hit.section.clone(),
            start_line: hit.start_line,
            end_line: hit.end_line,
            anchor: Some(hit.anchor.clone()),
        };
        assert_eq!((token.start_line, token.end_line), (5, 8));

        let path = fixture.notes.join("handbook.md");
        let resolved = reference(&token, "handbook", &std::fs::read_to_string(&path).unwrap());
        assert!(!resolved.relocated);
        assert_eq!(resolved.section.as_deref(), Some("Sign-in"));
        assert_eq!(
            resolved.exact_excerpt,
            "5: ## Sign-in\n6: \n7: Everyone authenticates with the company identity provider and a password.\n8: Accounts lock after five failed attempts."
        );

        let edited = std::fs::read_to_string(&path).unwrap().replace("Welcome aboard.", "Welcome aboard.\n\nRead this first.\nThen ask questions.");
        fixture.write(&path, &edited);
        let moved = reference(&token, "handbook", &edited);
        assert!(moved.relocated);
        assert_eq!((moved.start_line, moved.end_line, moved.total_lines), (8, 11, 15));
        assert!(moved.exact_excerpt.starts_with("8: ## Sign-in\n"));
        assert!(moved.text().contains("Lines 8-11 of 15 (the passage moved"));
    }

    #[test]
    fn tokens_for_the_agent_come_from_text_or_an_id() {
        let token = token_from(Some("@[Docs/Release#L3-5]"), None, (None, None), None, None).unwrap();
        assert_eq!((token.doc_id.as_str(), token.start_line, token.end_line), ("Docs/Release", 3, 5));
        let by_id = token_from(None, Some("handbook"), (Some(5), None), Some("## Sign-in"), None).unwrap();
        assert_eq!((by_id.doc_id.as_str(), by_id.start_line, by_id.end_line, by_id.token.as_str()), ("handbook", 5, 5, "@[handbook#L5-5]"));
        assert!(token_from(Some("Release"), None, (None, None), None, None).is_err());
    }

    #[test]
    fn hand_typed_labels_name_documents_by_title_or_project_and_title() {
        let fixture = Fixture::new();
        handbook(&fixture);
        let index = indexed(&fixture, &embed::Portable);
        assert_eq!(index.named("handbook").map(|doc| doc.id.as_str()), Some("handbook"));
        assert_eq!(index.named("Docs/Billing").map(|doc| doc.id.as_str()), Some("project:Docs/linked/billing"));
        assert_eq!(index.named("project:Docs/linked/release").map(|doc| doc.id.as_str()), Some("project:Docs/linked/release"));
        assert!(index.named("Nope").is_none());
    }
}
