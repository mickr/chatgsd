use anyhow::Result;
use base64::Engine;
use notify::{Config, RecommendedWatcher, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};
use tantivy::collector::TopDocs;
use tantivy::query::QueryParser;
use tantivy::schema::*;
use tantivy::{doc, Index, IndexReader, IndexWriter, ReloadPolicy};
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl};
use tauri::webview::WebviewWindowBuilder;
use tauri_plugin_clipboard_manager::ClipboardExt;
use tokio::fs;
use tokio::io::AsyncWriteExt;

mod git;
mod agent;
mod semantic;
mod legacy_data;
mod menu;
mod speech;

// Note metadata for list display
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NoteMetadata {
    pub id: String,
    pub title: String,
    pub preview: String,
    pub modified: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CliStatus {
    pub supported: bool,
    pub installed: bool,
    pub path: Option<String>,
}

// Full note content
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Note {
    pub id: String,
    pub title: String,
    pub content: String,
    pub path: String,
    pub modified: i64,
}

// Theme color customization
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ThemeColors {
    pub bg: Option<String>,
    pub bg_secondary: Option<String>,
    pub bg_muted: Option<String>,
    pub bg_emphasis: Option<String>,
    pub text: Option<String>,
    pub text_muted: Option<String>,
    pub text_inverse: Option<String>,
    pub border: Option<String>,
    pub accent: Option<String>,
}

// Theme settings
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThemeSettings {
    pub mode: String, // "light" | "dark" | "system"
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub light_theme: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dark_theme: Option<String>,
    pub custom_light_colors: Option<ThemeColors>,
    pub custom_dark_colors: Option<ThemeColors>,
}

impl Default for ThemeSettings {
    fn default() -> Self {
        Self {
            mode: "system".to_string(),
            light_theme: None,
            dark_theme: None,
            custom_light_colors: None,
            custom_dark_colors: None,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ThemeUpdateEvent {
    theme: ThemeSettings,
    custom_colors_light: Option<std::collections::HashMap<String, String>>,
    custom_colors_dark: Option<std::collections::HashMap<String, String>>,
}

// Editor font settings (simplified)
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct EditorFontSettings {
    pub base_font_family: Option<String>, // "system-sans" | "serif" | "monospace"
    pub base_font_size: Option<f32>,      // in px, default 16
    pub bold_weight: Option<i32>,         // 600, 700, 800 for headings and bold
    pub line_height: Option<f32>,         // default 1.6
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum TextDirection {
    Auto,
    Ltr,
    Rtl,
}

// App config (stored in app data directory - just the notes folder path)
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct AppConfig {
    pub notes_folder: Option<String>,
}

// Per-folder settings (stored in .scratch/settings.json within notes folder)
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct Settings {
    pub theme: ThemeSettings,
    #[serde(rename = "editorFont")]
    pub editor_font: Option<EditorFontSettings>,
    #[serde(rename = "gitEnabled")]
    pub git_enabled: Option<bool>,
    #[serde(rename = "pinnedNoteIds")]
    pub pinned_note_ids: Option<Vec<String>>,
    #[serde(rename = "textDirection")]
    pub text_direction: Option<TextDirection>,
    #[serde(rename = "editorWidth")]
    pub editor_width: Option<String>,
    #[serde(rename = "defaultNoteName")]
    pub default_note_name: Option<String>,
    #[serde(rename = "interfaceZoom")]
    pub interface_zoom: Option<f32>,
    #[serde(rename = "customEditorWidthPx")]
    pub custom_editor_width_px: Option<u32>,
    /// Custom sidebar width in px; `None` means the default width is used.
    #[serde(rename = "sidebarWidthPx")]
    pub sidebar_width_px: Option<u32>,
    /// ChatGPT model slug for the agent panel; `None` uses the first model listed.
    #[serde(rename = "agentModel")]
    pub agent_model: Option<String>,
    /// Selected reasoning/thinking level for the agent panel; `None` uses the model's default.
    #[serde(rename = "agentReasoningEffort")]
    pub agent_reasoning_effort: Option<String>,
    /// Enable priority/fast service tier for GPT models that support it.
    #[serde(rename = "agentPriorityMode")]
    pub agent_priority_mode: Option<bool>,
    #[serde(rename = "agentQuickReplies")]
    pub agent_quick_replies: Option<bool>,
    #[serde(rename = "agentPanelWidthPx")]
    pub agent_panel_width_px: Option<u32>,
    #[serde(rename = "agentComputerAccess")]
    pub agent_computer_access: Option<bool>,
    #[serde(rename = "agentWebAccess")]
    pub agent_web_access: Option<bool>,
    #[serde(rename = "agentReadingLens")]
    pub agent_reading_lens: Option<bool>,
    #[serde(rename = "agentLensLabels")]
    pub agent_lens_labels: Option<bool>,
    #[serde(rename = "agentLensLabeller")]
    pub agent_lens_labeller: Option<String>,
    /// Model slug for the research role; `None` picks the default (Luna).
    #[serde(rename = "agentResearchModel")]
    pub agent_research_model: Option<String>,
    /// The user's brief for the research role; `None` uses the built-in one.
    #[serde(rename = "agentResearchBrief")]
    pub agent_research_brief: Option<String>,
    /// Enable the local Antigravity (`agy acp`) integration alongside Codex.
    #[serde(rename = "agentAntigravityEnabled")]
    pub agent_antigravity_enabled: Option<bool>,
    /// Hand substantial edits from ChatGPT or Antigravity to Engine Room fast editors.
    #[serde(rename = "agentFastEditorHandoff")]
    pub agent_fast_editor_handoff: Option<bool>,
    /// The Engine Room model fast editors run on (`er:` ID).
    #[serde(rename = "agentFastEditorModel")]
    pub agent_fast_editor_model: Option<String>,
    /// Optional model override for background follow-along check-ins, writing help, and starters.
    #[serde(rename = "agentCompanionModel")]
    pub agent_companion_model: Option<String>,
    /// Global permission mode for local harnesses (Codex and Antigravity): read_only, ask, auto, or full_access.
    #[serde(rename = "agentPermissionMode")]
    pub agent_permission_mode: Option<String>,
    #[serde(rename = "foldersEnabled")]
    pub folders_enabled: Option<bool>,
    #[serde(rename = "ignoredPatterns")]
    pub ignored_patterns: Option<Vec<String>>,
    #[serde(rename = "customColorsLight")]
    pub custom_colors_light: Option<std::collections::HashMap<String, String>>,
    #[serde(rename = "customColorsDark")]
    pub custom_colors_dark: Option<std::collections::HashMap<String, String>>,
}

// Search result
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SearchResult {
    pub id: String,
    pub title: String,
    pub preview: String,
    pub modified: i64,
    pub score: f32,
}


// File watcher state
pub struct FileWatcherState {
    #[allow(dead_code)]
    watcher: RecommendedWatcher,
}

// Tantivy search index state
pub struct SearchIndex {
    index: Index,
    reader: IndexReader,
    writer: Mutex<IndexWriter>,
    #[allow(dead_code)]
    schema: Schema,
    id_field: Field,
    title_field: Field,
    content_field: Field,
    modified_field: Field,
}

impl SearchIndex {
    fn new(index_path: &PathBuf) -> Result<Self> {
        // Build schema
        let mut schema_builder = Schema::builder();
        let id_field = schema_builder.add_text_field("id", STRING | STORED);
        let title_field = schema_builder.add_text_field("title", TEXT | STORED);
        let content_field = schema_builder.add_text_field("content", TEXT | STORED);
        let modified_field = schema_builder.add_i64_field("modified", INDEXED | STORED);
        let schema = schema_builder.build();

        // Create or open index
        std::fs::create_dir_all(index_path)?;
        let index = Index::create_in_dir(index_path, schema.clone())
            .or_else(|_| Index::open_in_dir(index_path))?;

        let reader = index
            .reader_builder()
            .reload_policy(ReloadPolicy::OnCommitWithDelay)
            .try_into()?;

        let writer = index.writer(50_000_000)?; // 50MB buffer

        Ok(Self {
            index,
            reader,
            writer: Mutex::new(writer),
            schema,
            id_field,
            title_field,
            content_field,
            modified_field,
        })
    }

    fn index_note(&self, id: &str, title: &str, content: &str, modified: i64) -> Result<()> {
        let mut writer = self.writer.lock().expect("search writer mutex");

        // Delete existing document with this ID
        let id_term = tantivy::Term::from_field_text(self.id_field, id);
        writer.delete_term(id_term);

        // Add new document
        writer.add_document(doc!(
            self.id_field => id,
            self.title_field => title,
            self.content_field => content,
            self.modified_field => modified,
        ))?;

        writer.commit()?;
        Ok(())
    }

    fn delete_note(&self, id: &str) -> Result<()> {
        let mut writer = self.writer.lock().expect("search writer mutex");
        let id_term = tantivy::Term::from_field_text(self.id_field, id);
        writer.delete_term(id_term);
        writer.commit()?;
        Ok(())
    }

    fn search(&self, query_str: &str, limit: usize) -> Result<Vec<SearchResult>> {
        let searcher = self.reader.searcher();
        let query_parser =
            QueryParser::for_index(&self.index, vec![self.title_field, self.content_field]);

        // Parse query, fall back to prefix query if parsing fails
        let query = query_parser
            .parse_query(query_str)
            .or_else(|_| query_parser.parse_query(&format!("{}*", query_str)))?;

        let top_docs = searcher.search(&query, &TopDocs::with_limit(limit))?;

        let mut results = Vec::with_capacity(top_docs.len());
        for (score, doc_address) in top_docs {
            let doc: TantivyDocument = searcher.doc(doc_address)?;

            let id = doc
                .get_first(self.id_field)
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();

            let title = doc
                .get_first(self.title_field)
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();

            let content = doc
                .get_first(self.content_field)
                .and_then(|v| v.as_str())
                .unwrap_or("");

            let modified = doc
                .get_first(self.modified_field)
                .and_then(|v| v.as_i64())
                .unwrap_or(0);

            let preview = generate_preview(content);

            results.push(SearchResult {
                id,
                title,
                preview,
                modified,
                score,
            });
        }

        Ok(results)
    }

    fn rebuild_index(&self, notes_folder: &PathBuf, ignored_dirs: &[String]) -> Result<()> {
        let mut writer = self.writer.lock().expect("search writer mutex");
        writer.delete_all_documents()?;

        if notes_folder.exists() {
            use walkdir::WalkDir;
            for entry in WalkDir::new(notes_folder)
                .max_depth(10)
                .into_iter()
                .filter_entry(|e| is_visible_notes_entry(e, ignored_dirs))
                .flatten()
            {
                let file_path = entry.path();
                if !file_path.is_file() {
                    continue;
                }
                if let Some(id) = id_from_abs_path(notes_folder, file_path, ignored_dirs) {
                    if let Ok(content) = std::fs::read_to_string(file_path) {
                        let modified = entry
                            .metadata()
                            .ok()
                            .and_then(|m| m.modified().ok())
                            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                            .map(|d| d.as_secs() as i64)
                            .unwrap_or(0);

                        let title = extract_title(&content);

                        writer.add_document(doc!(
                            self.id_field => id.as_str(),
                            self.title_field => title,
                            self.content_field => content.as_str(),
                            self.modified_field => modified,
                        ))?;
                    }
                }
            }
        }

        writer.commit()?;
        Ok(())
    }
}

// App state with improved structure
pub struct AppState {
    pub app_config: RwLock<AppConfig>,  // notes_folder path (stored in app data)
    pub settings: RwLock<Settings>,      // per-folder settings (stored in .scratch/)
    pub notes_cache: RwLock<HashMap<String, NoteMetadata>>,
    pub file_watcher: Mutex<Option<FileWatcherState>>,
    pub search_index: Mutex<Option<SearchIndex>>,
    pub semantic: semantic::Semantic,
    pub debounce_map: Arc<Mutex<HashMap<PathBuf, Instant>>>,
}

impl Default for AppState {
    fn default() -> Self {
        Self {
            app_config: RwLock::new(AppConfig::default()),
            settings: RwLock::new(Settings::default()),
            notes_cache: RwLock::new(HashMap::new()),
            file_watcher: Mutex::new(None),
            search_index: Mutex::new(None),
            semantic: semantic::Semantic::default(),
            debounce_map: Arc::new(Mutex::new(HashMap::new())),
        }
    }
}

// Utility: Sanitize filename from title
fn sanitize_filename(title: &str) -> String {
    let sanitized: String = title
        .chars()
        .filter(|c| *c != '\u{00A0}' && *c != '\u{FEFF}')
        .map(|c| match c {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '-',
            _ => c,
        })
        .collect();

    let trimmed = sanitized.trim();
    if trimmed.is_empty() || is_effectively_empty(trimmed) {
        "Untitled".to_string()
    } else {
        trimmed.to_string()
    }
}

fn ordinal_suffix(day: u32) -> &'static str {
    match (day % 100, day % 10) {
        (11..=13, _) => "th",
        (_, 1) => "st",
        (_, 2) => "nd",
        (_, 3) => "rd",
        _ => "th",
    }
}

/// Expands template tags in a note name template using local timezone
fn expand_note_name_template(template: &str) -> String {
    use chrono::{Datelike, Local};

    let mut result = template.to_string();

    // Get current time in local timezone
    let now = Local::now();

    // Timestamp tag (Unix timestamp)
    result = result.replace("{timestamp}", &now.timestamp().to_string());

    // Date tags
    result = result.replace("{date}", &now.format("%Y-%m-%d").to_string());
    result = result.replace("{year}", &now.format("%Y").to_string());
    result = result.replace("{month}", &now.format("%m").to_string());
    result = result.replace("{day}", &now.format("%d").to_string());

    // Text-based date tags (English, locale-independent)
    result = result.replace("{monthName}", &now.format("%B").to_string());
    result = result.replace("{monthShort}", &now.format("%b").to_string());
    result = result.replace("{weekday}", &now.format("%A").to_string());
    result = result.replace("{weekdayShort}", &now.format("%a").to_string());
    let day_num = now.day();
    result = result.replace(
        "{dayOrdinal}",
        &format!("{}{}", day_num, ordinal_suffix(day_num)),
    );

    // Time tags (use dash instead of colon for filename safety)
    result = result.replace("{time}", &now.format("%H-%M-%S").to_string());

    // Note: {counter} is handled in create_note function

    result
}

/// Extracts a display title from a note ID (filename)
fn extract_title_from_id(id: &str) -> String {
    // Get last path component (filename)
    let filename = id.rsplit('/').next().unwrap_or(id);

    // Convert to display title (replace dashes/underscores with spaces)
    let title = filename.replace(['-', '_'], " ");

    // Title case
    title
        .split_whitespace()
        .map(|word| {
            let mut chars = word.chars();
            match chars.next() {
                None => String::new(),
                Some(first) => first.to_uppercase().to_string() + chars.as_str(),
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

// Utility: Check if a string is effectively empty
fn is_effectively_empty(s: &str) -> bool {
    s.chars()
        .all(|c| c.is_whitespace() || c == '\u{00A0}' || c == '\u{FEFF}')
}

/// Strip YAML frontmatter (leading `---` ... `---` block) from content.
fn strip_frontmatter(content: &str) -> &str {
    let trimmed = content.trim_start();
    if trimmed.starts_with("---") {
        // Find the closing --- (skip the opening line)
        if let Some(rest) = trimmed.strip_prefix("---") {
            if let Some(end) = rest.find("\n---") {
                // Skip past closing --- and the newline after it (handle CRLF)
                let after_close = &rest[end + 4..];
                return after_close
                    .strip_prefix("\r\n")
                    .or_else(|| after_close.strip_prefix('\n'))
                    .unwrap_or(after_close);
            }
        }
    }
    content
}

// Utility: Extract title from markdown content
fn extract_title(content: &str) -> String {
    let body = strip_frontmatter(content);
    for line in body.lines() {
        let trimmed = line.trim();
        if let Some(title) = trimmed.strip_prefix("# ") {
            let title = title.trim();
            if !is_effectively_empty(title) {
                return title.to_string();
            }
        }
        if !is_effectively_empty(trimmed) {
            return trimmed.chars().take(50).collect();
        }
    }
    "Untitled".to_string()
}

// Utility: Generate preview from content (strip markdown formatting)
fn generate_preview(content: &str) -> String {
    let body = strip_frontmatter(content);
    // Skip the first line (title), find first non-empty line
    for line in body.lines().skip(1) {
        let trimmed = line.trim();
        if !trimmed.is_empty() {
            let stripped = strip_markdown(trimmed);
            if !stripped.is_empty() {
                return stripped.chars().take(100).collect();
            }
        }
    }
    String::new()
}

// Strip common markdown formatting from text
fn strip_markdown(text: &str) -> String {
    let mut result = text.to_string();

    // Remove heading markers (##, ###, etc.)
    let trimmed = result.trim_start();
    if trimmed.starts_with('#') {
        result = trimmed.trim_start_matches('#').trim_start().to_string();
    }

    // Remove strikethrough (~~text~~) - before other markers
    while let Some(start) = result.find("~~") {
        if let Some(end) = result[start + 2..].find("~~") {
            let inner = &result[start + 2..start + 2 + end];
            result = format!("{}{}{}", &result[..start], inner, &result[start + 4 + end..]);
        } else {
            break;
        }
    }

    // Remove bold (**text** or __text__) - before italic
    while let Some(start) = result.find("**") {
        if let Some(end) = result[start + 2..].find("**") {
            let inner = &result[start + 2..start + 2 + end];
            result = format!("{}{}{}", &result[..start], inner, &result[start + 4 + end..]);
        } else {
            break;
        }
    }
    while let Some(start) = result.find("__") {
        if let Some(end) = result[start + 2..].find("__") {
            let inner = &result[start + 2..start + 2 + end];
            result = format!("{}{}{}", &result[..start], inner, &result[start + 4 + end..]);
        } else {
            break;
        }
    }

    // Remove inline code (`code`)
    while let Some(start) = result.find('`') {
        if let Some(end) = result[start + 1..].find('`') {
            let inner = &result[start + 1..start + 1 + end];
            result = format!("{}{}{}", &result[..start], inner, &result[start + 2 + end..]);
        } else {
            break;
        }
    }

    // Remove images ![alt](url) - must come before links
    let img_re = regex::Regex::new(r"!\[([^\]]*)\]\([^)]+\)").unwrap();
    result = img_re.replace_all(&result, "$1").to_string();

    // Remove links [text](url)
    let link_re = regex::Regex::new(r"\[([^\]]+)\]\([^)]+\)").unwrap();
    result = link_re.replace_all(&result, "$1").to_string();

    // Remove italic (*text* or _text_) - simple approach after bold is removed
    // Match *text* where text doesn't contain *
    while let Some(start) = result.find('*') {
        if let Some(end) = result[start + 1..].find('*') {
            if end > 0 {
                let inner = &result[start + 1..start + 1 + end];
                result = format!("{}{}{}", &result[..start], inner, &result[start + 2 + end..]);
            } else {
                break;
            }
        } else {
            break;
        }
    }
    // Match _text_ where text doesn't contain _
    while let Some(start) = result.find('_') {
        if let Some(end) = result[start + 1..].find('_') {
            if end > 0 {
                let inner = &result[start + 1..start + 1 + end];
                result = format!("{}{}{}", &result[..start], inner, &result[start + 2 + end..]);
            } else {
                break;
            }
        } else {
            break;
        }
    }

    // Remove task list markers
    result = result
        .replace("- [ ] ", "")
        .replace("- [x] ", "")
        .replace("- [X] ", "");

    // Remove list markers at start (-, *, +, 1.)
    let list_re = regex::Regex::new(r"^(\s*[-+*]|\s*\d+\.)\s+").unwrap();
    result = list_re.replace(&result, "").to_string();

    result.trim().to_string()
}

/// Directories to exclude from note discovery and ID resolution (app-internal, always excluded).
const EXCLUDED_DIRS: &[&str] = &[".git", ".scratch", ".obsidian", ".trash", "assets"];

/// Default user-configurable directories to ignore (common build/dependency folders).
const DEFAULT_IGNORED_DIRS: &[&str] = &[
    "node_modules",
    ".next",
    ".nuxt",
    "dist",
    "build",
    "out",
    "target",
    "vendor",
    "__pycache__",
    ".venv",
    "venv",
    ".cache",
    "coverage",
    ".svn",
    ".hg",
    "bower_components",
    ".turbo",
    ".parcel-cache",
];

/// Get the effective ignored directories from settings (or defaults if not customized).
fn get_effective_ignored_dirs(settings: &Settings) -> Vec<String> {
    settings.ignored_patterns.clone().unwrap_or_else(|| {
        DEFAULT_IGNORED_DIRS.iter().map(|s| s.to_string()).collect()
    })
}

/// Filter for WalkDir: skips excluded and user-ignored directories.
fn is_visible_notes_entry(entry: &walkdir::DirEntry, ignored_dirs: &[String]) -> bool {
    if entry.file_type().is_dir() {
        let name = entry.file_name().to_str().unwrap_or("");
        return !EXCLUDED_DIRS.contains(&name) && !ignored_dirs.iter().any(|d| d == name);
    }
    true
}

/// Convert an absolute file path to a note ID (relative path from notes root, no .md extension, POSIX separators).
/// Returns None if the path is outside the root, not a .md file, or in an excluded/ignored directory.
fn id_from_abs_path(notes_root: &Path, file_path: &Path, ignored_dirs: &[String]) -> Option<String> {
    let rel = file_path.strip_prefix(notes_root).ok()?;

    // Skip files inside excluded or ignored directories.
    // Only block specific known dirs so that dot-prefixed *files* like ".foo.md" are still visible.
    for component in rel.parent().unwrap_or(Path::new("")).components() {
        if let std::path::Component::Normal(name) = component {
            let name_str = name.to_str()?;
            if EXCLUDED_DIRS.contains(&name_str) || ignored_dirs.iter().any(|d| d == name_str) {
                return None;
            }
        }
    }

    // Must be a .md file
    if file_path.extension()?.to_str()? != "md" {
        return None;
    }

    // Build ID: relative path without .md suffix, using POSIX separators.
    // Strip .md by converting to string and trimming (avoids with_extension
    // which breaks on stems containing dots like "meeting.2024-01-15.md").
    let rel_str = rel.to_str()?;
    let id = rel_str.strip_suffix(".md")?.replace(std::path::MAIN_SEPARATOR, "/");

    if id.is_empty() {
        None
    } else {
        Some(id)
    }
}

/// Convert a note ID to an absolute file path. Validates against path traversal.
fn abs_path_from_id(notes_root: &Path, id: &str) -> Result<PathBuf, String> {
    if id.contains('\\') {
        return Err("Invalid note ID: backslashes not allowed".to_string());
    }

    let rel = Path::new(id);

    for component in rel.components() {
        match component {
            std::path::Component::ParentDir => {
                return Err("Invalid note ID: parent directory references not allowed".to_string());
            }
            std::path::Component::CurDir => {
                return Err("Invalid note ID: current directory references not allowed".to_string());
            }
            std::path::Component::RootDir | std::path::Component::Prefix(_) => {
                return Err("Invalid note ID: absolute paths not allowed".to_string());
            }
            _ => {}
        }
    }

    // Append ".md" via OsString to avoid with_extension replacing dots in stems
    // (e.g. "meeting.2024-01-15" would become "meeting.md" with with_extension)
    let joined = notes_root.join(rel);
    let mut file_path_os = joined.into_os_string();
    file_path_os.push(".md");
    let file_path = PathBuf::from(file_path_os);

    if !file_path.starts_with(notes_root) {
        return Err("Invalid note ID: path escapes notes folder".to_string());
    }

    Ok(file_path)
}

// Get app config file path (in app data directory)
fn get_app_config_path(app: &AppHandle) -> Result<PathBuf> {
    let app_data = app.path().app_data_dir()?;
    std::fs::create_dir_all(&app_data)?;
    Ok(app_data.join("config.json"))
}

// Get per-folder settings file path (in .scratch/ within notes folder)
fn get_settings_path(notes_folder: &str) -> PathBuf {
    let scratch_dir = PathBuf::from(notes_folder).join(".scratch");
    std::fs::create_dir_all(&scratch_dir).ok();
    scratch_dir.join("settings.json")
}

// Get search index path
fn get_search_index_path(app: &AppHandle) -> Result<PathBuf> {
    let app_data = app.path().app_data_dir()?;
    std::fs::create_dir_all(&app_data)?;
    Ok(app_data.join("search_index"))
}

// Load app config from disk (notes folder path)
fn load_app_config(app: &AppHandle) -> AppConfig {
    let path = match get_app_config_path(app) {
        Ok(p) => p,
        Err(_) => return AppConfig::default(),
    };

    if path.exists() {
        std::fs::read_to_string(&path)
            .ok()
            .and_then(|content| serde_json::from_str(&content).ok())
            .unwrap_or_default()
    } else {
        AppConfig::default()
    }
}

// Save app config to disk
fn save_app_config(app: &AppHandle, config: &AppConfig) -> Result<()> {
    let path = get_app_config_path(app)?;
    let content = serde_json::to_string_pretty(config)?;
    std::fs::write(path, content)?;
    Ok(())
}

// Load per-folder settings from disk
fn load_settings(notes_folder: &str) -> Settings {
    let path = get_settings_path(notes_folder);

    if path.exists() {
        std::fs::read_to_string(&path)
            .ok()
            .and_then(|content| serde_json::from_str(&content).ok())
            .unwrap_or_default()
    } else {
        Settings::default()
    }
}

// Save per-folder settings to disk
fn save_settings(notes_folder: &str, settings: &Settings) -> Result<()> {
    let path = get_settings_path(notes_folder);
    let content = serde_json::to_string_pretty(settings)?;
    std::fs::write(path, content)?;
    Ok(())
}

// Clean up old entries from debounce map (entries older than 5 seconds)
fn cleanup_debounce_map(map: &Mutex<HashMap<PathBuf, Instant>>) {
    let mut map = map.lock().expect("debounce map mutex");
    let now = Instant::now();
    map.retain(|_, last| now.duration_since(*last) < Duration::from_secs(5));
}

// Normalize notes folder path from plain paths and legacy file:// URIs.
fn normalize_notes_folder_path(path: &str) -> Result<PathBuf, String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("Notes folder path is empty".to_string());
    }

    if trimmed.starts_with("file://") {
        let parsed = url::Url::parse(trimmed)
            .map_err(|e| format!("Invalid file URL for notes folder: {}", e))?;
        return parsed
            .to_file_path()
            .map_err(|_| "Invalid file URL for notes folder".to_string());
    }

    Ok(PathBuf::from(trimmed))
}

/// Shared initialization logic for setting a notes folder.
/// Creates required directories, verifies write access, updates config/settings,
/// adds asset protocol scope, and rebuilds the search index.
fn initialize_notes_folder(app: &AppHandle, path_buf: &PathBuf, state: &AppState) -> Result<String, String> {
    let normalized_path = path_buf.to_string_lossy().into_owned();

    // Verify it's a valid directory
    if !path_buf.exists() {
        std::fs::create_dir_all(path_buf).map_err(|e| e.to_string())?;
    }

    // Create assets folder
    let assets = path_buf.join("assets");
    std::fs::create_dir_all(&assets).map_err(|e| e.to_string())?;

    // Create .scratch config folder
    let scratch_dir = path_buf.join(".scratch");
    std::fs::create_dir_all(&scratch_dir).map_err(|e| e.to_string())?;

    // Verify write access early to avoid later silent failures
    let write_test_path = scratch_dir.join(".write-test");
    std::fs::write(&write_test_path, b"ok")
        .map_err(|e| format!("Notes folder is not writable: {}", e))?;
    let _ = std::fs::remove_file(&write_test_path);

    // Load per-folder settings (starts fresh with defaults if none exist)
    let settings = load_settings(&normalized_path);

    // Update app config
    {
        let mut app_config = state.app_config.write().expect("app_config write lock");
        if app_config.notes_folder.as_ref() != Some(&normalized_path) {
            app_config.notes_folder = Some(normalized_path.clone());
            drop(app_config);
            agent::scope::invalidate(app);
        }
    }

    // Update settings in memory
    {
        let mut current_settings = state.settings.write().expect("settings write lock");
        *current_settings = settings;
    }

    // Save app config to disk
    {
        let app_config = state.app_config.read().expect("app_config read lock");
        save_app_config(app, &app_config).map_err(|e| e.to_string())?;
    }

    // Add notes folder to asset protocol scope so images can be served
    let _ = app.asset_protocol_scope().allow_directory(path_buf, true);

    // Initialize search index
    if let Ok(index_path) = get_search_index_path(app) {
        if let Ok(search_index) = SearchIndex::new(&index_path) {
            let ignored_dirs = {
                let settings = state.settings.read().expect("settings read lock");
                get_effective_ignored_dirs(&settings)
            };
            let _ = search_index.rebuild_index(path_buf, &ignored_dirs);
            let mut index = state.search_index.lock().expect("search index mutex");
            *index = Some(search_index);
        }
    }
    state.semantic.invalidate();
    semantic::warm(app);

    Ok(normalized_path)
}

// TAURI COMMANDS

#[tauri::command]
fn get_notes_folder(state: State<AppState>) -> Option<String> {
    state
        .app_config
        .read()
        .expect("app_config read lock")
        .notes_folder
        .clone()
}

#[tauri::command]
fn set_notes_folder(app: AppHandle, path: String, state: State<AppState>) -> Result<(), String> {
    let path_buf = normalize_notes_folder_path(&path)?;
    initialize_notes_folder(&app, &path_buf, &state)?;
    Ok(())
}

#[tauri::command]
async fn list_notes(state: State<'_, AppState>) -> Result<Vec<NoteMetadata>, String> {
    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config
            .notes_folder
            .clone()
            .ok_or("Notes folder not set")?
    };

    let path = PathBuf::from(&folder);
    if !path.exists() {
        return Ok(vec![]);
    }

    let ignored_dirs = {
        let settings = state.settings.read().expect("settings read lock");
        get_effective_ignored_dirs(&settings)
    };

    let path_clone = path.clone();
    let discovered = tokio::task::spawn_blocking(move || {
        use walkdir::WalkDir;
        let mut results: Vec<(String, String, String, i64)> = Vec::new();
        for entry in WalkDir::new(&path_clone)
            .max_depth(10)
            .into_iter()
            .filter_entry(|e| is_visible_notes_entry(e, &ignored_dirs))
            .flatten()
        {
            let file_path = entry.path();
            if !file_path.is_file() {
                continue;
            }
            if let Some(id) = id_from_abs_path(&path_clone, file_path, &ignored_dirs) {
                if let Ok(content) = std::fs::read_to_string(file_path) {
                    let modified = entry
                        .metadata()
                        .ok()
                        .and_then(|m| m.modified().ok())
                        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                        .map(|d| d.as_secs() as i64)
                        .unwrap_or(0);
                    let title = extract_title(&content);
                    let preview = generate_preview(&content);
                    results.push((id, title, preview, modified));
                }
            }
        }
        results
    })
    .await
    .map_err(|e| e.to_string())?;

    let mut notes: Vec<NoteMetadata> = discovered
        .into_iter()
        .map(|(id, title, preview, modified)| NoteMetadata {
            id,
            title,
            preview,
            modified,
        })
        .collect();

    // Load pinned note IDs from settings
    let pinned_ids: HashSet<String> = {
        let settings = state.settings.read().expect("settings read lock");
        settings
            .pinned_note_ids
            .as_ref()
            .map(|ids| ids.iter().cloned().collect())
            .unwrap_or_default()
    };

    // Sort: pinned notes first (by date), then unpinned notes (by date)
    notes.sort_by(|a, b| {
        let a_pinned = pinned_ids.contains(&a.id);
        let b_pinned = pinned_ids.contains(&b.id);

        match (a_pinned, b_pinned) {
            (true, false) => std::cmp::Ordering::Less,    // a pinned, b not -> a first
            (false, true) => std::cmp::Ordering::Greater, // b pinned, a not -> b first
            _ => b.modified.cmp(&a.modified),             // both same status -> sort by date (newest first)
        }
    });

    // Update cache efficiently
    {
        let mut cache = state.notes_cache.write().expect("cache write lock");
        cache.clear();
        for note in &notes {
            cache.insert(note.id.clone(), note.clone());
        }
    }

    Ok(notes)
}

#[tauri::command]
async fn read_note(id: String, state: State<'_, AppState>) -> Result<Note, String> {
    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config
            .notes_folder
            .clone()
            .ok_or("Notes folder not set")?
    };

    let folder_path = PathBuf::from(&folder);
    let file_path = abs_path_from_id(&folder_path, &id)?;
    if !file_path.exists() {
        return Err("Note not found".to_string());
    }

    let content = fs::read_to_string(&file_path)
        .await
        .map_err(|e| e.to_string())?;
    let metadata = fs::metadata(&file_path)
        .await
        .map_err(|e| e.to_string())?;

    let modified = metadata
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);

    Ok(Note {
        id,
        title: extract_title(&content),
        content,
        path: file_path.to_string_lossy().into_owned(),
        modified,
    })
}
#[derive(Debug, Serialize)]
#[serde(tag = "status", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum SaveResult<T> {
    Saved { note: T },
    Conflict { disk_content: String, disk_modified: i64 },
}

struct DiskConflict { content: String, modified: i64 }

async fn checked_write(
    current_path: &Path,
    destination: &Path,
    content: &str,
    expected_hash: Option<&str>,
) -> Result<Option<DiskConflict>, String> {
    use sha2::{Digest, Sha256};
    // Serialize Scratch saves so two concurrent editor saves cannot pass the same base.
    static SAVE_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _guard = SAVE_LOCK.lock().await;
    if let Some(expected) = expected_hash {
        match fs::read(current_path).await {
            Ok(disk) if format!("{:x}", Sha256::digest(&disk)) != expected => {
                let content = String::from_utf8(disk).map_err(|e| e.to_string())?;
                let modified = fs::metadata(current_path).await.map_err(|e| e.to_string())?
                    .modified().ok()
                    .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|duration| duration.as_secs() as i64).unwrap_or(0);
                return Ok(Some(DiskConflict { content, modified }));
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.to_string()),
        }
    }
    fs::write(destination, content).await.map_err(|e| e.to_string())?;
    Ok(None)
}


fn note_filename(id: Option<&str>, title: &str) -> String {
    // The tracker finds records by UUID even when the writer edits the Markdown.
    if let Some(("Hypotheses", stem)) = id.and_then(|id| id.split_once('/')) {
        if agent::hypotheses::record_id(stem).is_some() {
            return stem.to_owned();
        }
    }
    sanitize_filename(title)
}

#[tauri::command]
async fn save_note(
    app: AppHandle,
    id: Option<String>,
    content: String,
    expected_hash: Option<String>,
    state: State<'_, AppState>,
) -> Result<SaveResult<Note>, String> {
    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config
            .notes_folder
            .clone()
            .ok_or("Notes folder not set")?
    };
    let folder_path = PathBuf::from(&folder);

    let title = extract_title(&content);
    let sanitized_leaf = note_filename(id.as_deref(), &title);

    // Determine the file ID and path, handling renames
    let (final_id, file_path, old_id) = if let Some(existing_id) = id {
        // Preserve directory prefix for notes in subfolders
        let (dir_prefix, desired_id) = if let Some(pos) = existing_id.rfind('/') {
            let prefix = &existing_id[..pos];
            (Some(prefix.to_string()), format!("{}/{}", prefix, sanitized_leaf))
        } else {
            (None, sanitized_leaf.clone())
        };

        let old_file_path = abs_path_from_id(&folder_path, &existing_id)?;

        if existing_id != desired_id {
            let mut new_id = desired_id.clone();
            let mut counter = 1;

            while new_id != existing_id
                && abs_path_from_id(&folder_path, &new_id)
                    .map(|p| p.exists())
                    .unwrap_or(false)
            {
                new_id = if let Some(ref prefix) = dir_prefix {
                    format!("{}/{}-{}", prefix, sanitized_leaf, counter)
                } else {
                    format!("{}-{}", sanitized_leaf, counter)
                };
                counter += 1;
            }

            let new_file_path = abs_path_from_id(&folder_path, &new_id)?;
            (new_id, new_file_path, Some((existing_id, old_file_path)))
        } else {
            (existing_id, old_file_path, None)
        }
    } else {
        // New notes go in root
        let mut new_id = sanitized_leaf.clone();
        let mut counter = 1;

        while abs_path_from_id(&folder_path, &new_id)
            .map(|p| p.exists())
            .unwrap_or(false)
        {
            new_id = format!("{}-{}", sanitized_leaf, counter);
            counter += 1;
        }

        let new_file_path = abs_path_from_id(&folder_path, &new_id)?;
        (new_id, new_file_path, None)
    };

    let current_path = old_id.as_ref().map(|(_, path)| path.as_path()).unwrap_or(&file_path);
    if let Some(conflict) = checked_write(current_path, &file_path, &content, expected_hash.as_deref()).await? {
        return Ok(SaveResult::Conflict { disk_content: conflict.content, disk_modified: conflict.modified });
    }

    // Delete old file AFTER successful write (to prevent data loss)
    if let Some((old_id_str, old_file_path)) = &old_id {
        if old_file_path.exists() && *old_file_path != file_path {
            let _ = fs::remove_file(old_file_path).await;
        }
        agent::conversations::notes_moved(&app, &folder_path, old_id_str, &final_id).await;
    }

    let metadata = fs::metadata(&file_path)
        .await
        .map_err(|e| e.to_string())?;
    let modified = metadata
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);

    // Update search index (delete old entry if renamed, then add new)
    {
        let index = state.search_index.lock().expect("search index mutex");
        if let Some(ref search_index) = *index {
            if let Some((ref old_id_str, _)) = old_id {
                let _ = search_index.delete_note(old_id_str);
            }
            let _ = search_index.index_note(&final_id, &title, &content, modified);
        }
    }
    state.semantic.invalidate();

    // Update cache (remove old entry if renamed)
    if let Some((ref old_id_str, _)) = old_id {
        let mut cache = state.notes_cache.write().expect("cache write lock");
        cache.remove(old_id_str);
    }

    Ok(SaveResult::Saved { note: Note {
        id: final_id,
        title,
        content,
        path: file_path.to_string_lossy().into_owned(),
        modified,
    } })
}

#[tauri::command]
async fn delete_note(app: AppHandle, id: String, state: State<'_, AppState>) -> Result<(), String> {
    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config
            .notes_folder
            .clone()
            .ok_or("Notes folder not set")?
    };

    let folder_path = PathBuf::from(&folder);
    let file_path = abs_path_from_id(&folder_path, &id)?;
    if file_path.exists() {
        fs::remove_file(&file_path)
            .await
            .map_err(|e| e.to_string())?;
    }

    // Update search index
    {
        let index = state.search_index.lock().expect("search index mutex");
        if let Some(ref search_index) = *index {
            let _ = search_index.delete_note(&id);
        }
    }
    state.semantic.invalidate();

    // Remove from cache
    {
        let mut cache = state.notes_cache.write().expect("cache write lock");
        cache.remove(&id);
    }
    agent::conversations::notes_deleted(&app, &folder_path, &id).await;

    Ok(())
}

#[tauri::command]
async fn create_note(target_folder: Option<String>, state: State<'_, AppState>) -> Result<Note, String> {
    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config
            .notes_folder
            .clone()
            .ok_or("Notes folder not set")?
    };
    let folder_path = PathBuf::from(&folder);

    // Get template from settings (default "Untitled")
    let template = {
        let settings = state.settings.read().expect("settings read lock");
        settings
            .default_note_name
            .clone()
            .unwrap_or_else(|| "Untitled".to_string())
    };

    // Expand template tags
    let expanded = expand_note_name_template(&template);

    // Sanitize filename
    let sanitized = sanitize_filename(&expanded);

    // Prepend folder prefix if specified
    let sanitized = if let Some(ref folder_prefix) = target_folder {
        if folder_prefix.is_empty() {
            sanitized
        } else {
            format!("{}/{}", folder_prefix.trim_end_matches('/'), sanitized)
        }
    } else {
        sanitized
    };

    // Handle {counter} tag
    let has_counter = template.contains("{counter}");
    let base_id = if has_counter {
        sanitized.replace("{counter}", "1")
    } else {
        sanitized.clone()
    };

    let mut final_id = base_id.clone();
    let mut counter = if has_counter { 2 } else { 1 };

    // Ensure filename uniqueness
    while abs_path_from_id(&folder_path, &final_id)
        .map(|p| p.exists())
        .unwrap_or(false)
    {
        if has_counter {
            final_id = sanitized.replace("{counter}", &counter.to_string());
        } else {
            final_id = format!("{}-{}", base_id, counter);
        }
        counter += 1;
    }

    // Extract display title from filename
    let display_title = extract_title_from_id(&final_id);

    let content = format!("# {}\n\n", display_title);
    let file_path = abs_path_from_id(&folder_path, &final_id)?;

    // Create parent directories (for templates like {year}/{month}/{day})
    if let Some(parent) = file_path.parent() {
        fs::create_dir_all(parent)
            .await
            .map_err(|e| e.to_string())?;
    }

    fs::write(&file_path, &content)
        .await
        .map_err(|e| e.to_string())?;

    let modified = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);

    // Update search index
    {
        let index = state.search_index.lock().expect("search index mutex");
        if let Some(ref search_index) = *index {
            let _ = search_index.index_note(&final_id, &display_title, &content, modified);
        }
    }
    state.semantic.invalidate();

    Ok(Note {
        id: final_id,
        title: display_title,
        content,
        path: file_path.to_string_lossy().into_owned(),
        modified,
    })
}

/// Validate a relative folder path against traversal attacks
const RESERVED_FOLDER_NAMES: &[&str] = &[".git", ".scratch", ".obsidian", ".trash", "assets"];

fn validate_folder_path(path: &str) -> Result<(), String> {
    if path.contains('\\') {
        return Err("Invalid path: backslashes not allowed".to_string());
    }
    if path.is_empty() {
        return Err("Path cannot be empty".to_string());
    }
    let rel = Path::new(path);
    for component in rel.components() {
        match component {
            std::path::Component::ParentDir => {
                return Err("Path traversal not allowed".to_string());
            }
            std::path::Component::CurDir => {
                return Err("Invalid path: current directory references not allowed".to_string());
            }
            std::path::Component::RootDir | std::path::Component::Prefix(_) => {
                return Err("Invalid path: absolute paths not allowed".to_string());
            }
            std::path::Component::Normal(name) => {
                if let Some(name_str) = name.to_str() {
                    if RESERVED_FOLDER_NAMES.contains(&name_str) {
                        return Err(format!("'{}' is a reserved folder name", name_str));
                    }
                }
            }
        }
    }
    Ok(())
}

#[tauri::command]
async fn list_folders(state: State<'_, AppState>) -> Result<Vec<String>, String> {
    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config
            .notes_folder
            .clone()
            .ok_or("Notes folder not set")?
    };
    let folder_path = PathBuf::from(&folder);

    let ignored_dirs = {
        let settings = state.settings.read().expect("settings read lock");
        get_effective_ignored_dirs(&settings)
    };

    let fp = folder_path.clone();
    tokio::task::spawn_blocking(move || {
        let mut folders = Vec::new();
        use walkdir::WalkDir;
        for entry in WalkDir::new(&fp)
            .max_depth(10)
            .into_iter()
            .filter_entry(|e| is_visible_notes_entry(e, &ignored_dirs))
            .flatten()
        {
            if entry.file_type().is_dir() && entry.path() != fp {
                if let Ok(rel) = entry.path().strip_prefix(&fp) {
                    let rel_str = rel.to_string_lossy().replace('\\', "/");
                    if !rel_str.is_empty() {
                        folders.push(rel_str);
                    }
                }
            }
        }
        folders.sort();
        folders
    })
    .await
    .map_err(|e| format!("Failed to list folders: {}", e))
}

#[tauri::command]
async fn create_folder(path: String, state: State<'_, AppState>) -> Result<(), String> {
    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config
            .notes_folder
            .clone()
            .ok_or("Notes folder not set")?
    };

    validate_folder_path(&path)?;

    let target = PathBuf::from(&folder).join(path.replace('/', std::path::MAIN_SEPARATOR_STR));

    if !target.starts_with(&folder) {
        return Err("Invalid path: escapes notes folder".to_string());
    }

    fs::create_dir_all(&target)
        .await
        .map_err(|e| e.to_string())?;

    Ok(())
}

#[tauri::command]
async fn delete_folder(app: AppHandle, path: String, state: State<'_, AppState>) -> Result<(), String> {
    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config
            .notes_folder
            .clone()
            .ok_or("Notes folder not set")?
    };

    validate_folder_path(&path)?;

    let target = PathBuf::from(&folder).join(path.replace('/', std::path::MAIN_SEPARATOR_STR));

    if !target.starts_with(&folder) {
        return Err("Invalid path: escapes notes folder".to_string());
    }

    if !target.is_dir() {
        return Err("Path is not a directory".to_string());
    }

    // Remove notes from search index
    {
        let index = state.search_index.lock().expect("search index mutex");
        if let Some(ref search_index) = *index {
            let cache = state.notes_cache.read().expect("cache read lock");
            let prefix = format!("{}/", path);
            for note_id in cache.keys() {
                if note_id.starts_with(&prefix) {
                    let _ = search_index.delete_note(note_id);
                }
            }
        }
    }
    state.semantic.invalidate();

    // Remove notes from cache
    {
        let mut cache = state.notes_cache.write().expect("cache write lock");
        let prefix = format!("{}/", path);
        cache.retain(|id, _| !id.starts_with(&prefix));
    }

    fs::remove_dir_all(&target)
        .await
        .map_err(|e| e.to_string())?;
    agent::conversations::notes_deleted(&app, Path::new(&folder), &format!("{}/", path)).await;

    Ok(())
}

#[tauri::command]
async fn rename_folder(
    app: AppHandle,
    old_path: String,
    new_name: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config
            .notes_folder
            .clone()
            .ok_or("Notes folder not set")?
    };

    validate_folder_path(&old_path)?;

    // Sanitize new name (no slashes allowed in the name itself)
    let sanitized_name = new_name
        .replace(['/', '\\', ':', '*', '?', '"', '<', '>', '|'], "-")
        .trim()
        .to_string();
    if sanitized_name.is_empty() {
        return Err("Folder name cannot be empty".to_string());
    }

    let folder_root = PathBuf::from(&folder);
    let old_target = folder_root.join(old_path.replace('/', std::path::MAIN_SEPARATOR_STR));

    if !old_target.starts_with(&folder_root) {
        return Err("Invalid path: escapes notes folder".to_string());
    }
    if !old_target.is_dir() {
        return Err("Path is not a directory".to_string());
    }

    // Build new path: same parent, new name
    let new_target = old_target
        .parent()
        .ok_or("Cannot determine parent directory")?
        .join(&sanitized_name);

    if new_target.exists() {
        return Err("A folder with that name already exists".to_string());
    }

    // Compute old and new path prefixes for updating IDs
    let old_prefix = format!("{}/", old_path);
    let new_path = if old_path.contains('/') {
        let parent = &old_path[..old_path.rfind('/').unwrap()];
        format!("{}/{}", parent, sanitized_name)
    } else {
        sanitized_name.clone()
    };
    let new_prefix = format!("{}/", new_path);

    // Rename on disk
    tokio::fs::rename(&old_target, &new_target)
        .await
        .map_err(|e| e.to_string())?;
    agent::conversations::notes_moved(&app, &folder_root, &old_prefix, &new_prefix).await;

    // Update pinned note IDs in settings
    {
        let mut settings = state.settings.write().expect("settings write lock");
        if let Some(ref mut pinned) = settings.pinned_note_ids {
            for id in pinned.iter_mut() {
                if id.starts_with(&old_prefix) {
                    *id = format!("{}{}", new_prefix, &id[old_prefix.len()..]);
                } else if *id == old_path {
                    *id = new_path.clone();
                }
            }
        }
        // Save settings
        let _ = save_settings(&folder, &settings);
    }

    // Update cache
    {
        let mut cache = state.notes_cache.write().expect("cache write lock");
        let updates: Vec<(String, String)> = cache
            .keys()
            .filter(|id| id.starts_with(&old_prefix))
            .map(|id| {
                let new_id = format!("{}{}", new_prefix, &id[old_prefix.len()..]);
                (id.clone(), new_id)
            })
            .collect();
        for (old_id, new_id) in updates {
            if let Some(mut meta) = cache.remove(&old_id) {
                meta.id = new_id.clone();
                cache.insert(new_id, meta);
            }
        }
    }

    // Rebuild search index for affected notes
    {
        let index = state.search_index.lock().expect("search index mutex");
        if let Some(ref search_index) = *index {
            let ignored_dirs = {
                let settings = state.settings.read().expect("settings read lock");
                get_effective_ignored_dirs(&settings)
            };
            let _ = search_index.rebuild_index(&folder_root, &ignored_dirs);
        }
    }
    state.semantic.invalidate();

    Ok(())
}

#[tauri::command]
async fn move_note(
    app: AppHandle,
    id: String,
    target_folder: String,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config
            .notes_folder
            .clone()
            .ok_or("Notes folder not set")?
    };
    let folder_root = PathBuf::from(&folder);
    let source_path = abs_path_from_id(&folder_root, &id)?;

    if !source_path.exists() {
        return Err("Note not found".to_string());
    }

    // Extract the filename (leaf) from the note ID
    let leaf = id.rsplit('/').next().unwrap_or(&id);

    // Build new ID
    let new_id = if target_folder.is_empty() {
        leaf.to_string()
    } else {
        validate_folder_path(&target_folder)?;
        format!("{}/{}", target_folder, leaf)
    };

    if new_id == id {
        return Ok(id);
    }

    let dest_path = abs_path_from_id(&folder_root, &new_id)?;

    // Ensure target directory exists
    if let Some(parent) = dest_path.parent() {
        fs::create_dir_all(parent).await.map_err(|e| e.to_string())?;
    }

    // Handle collision
    if dest_path.exists() {
        return Err("A note with that name already exists in the target folder".to_string());
    }

    tokio::fs::rename(&source_path, &dest_path)
        .await
        .map_err(|e| e.to_string())?;
    agent::conversations::notes_moved(&app, &folder_root, &id, &new_id).await;

    // Update pinned note IDs
    {
        let mut settings = state.settings.write().expect("settings write lock");
        if let Some(ref mut pinned) = settings.pinned_note_ids {
            for pin_id in pinned.iter_mut() {
                if *pin_id == id {
                    *pin_id = new_id.clone();
                }
            }
        }
        let _ = save_settings(&folder, &settings);
    }

    // Update cache
    {
        let mut cache = state.notes_cache.write().expect("cache write lock");
        if let Some(mut meta) = cache.remove(&id) {
            meta.id = new_id.clone();
            cache.insert(new_id.clone(), meta);
        }
    }

    // Rebuild search index
    {
        let index = state.search_index.lock().expect("search index mutex");
        if let Some(ref search_index) = *index {
            let ignored_dirs = {
                let settings = state.settings.read().expect("settings read lock");
                get_effective_ignored_dirs(&settings)
            };
            let _ = search_index.rebuild_index(&folder_root, &ignored_dirs);
        }
    }
    state.semantic.invalidate();

    Ok(new_id)
}

#[tauri::command]
async fn move_folder(
    app: AppHandle,
    path: String,
    target_parent: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config
            .notes_folder
            .clone()
            .ok_or("Notes folder not set")?
    };

    validate_folder_path(&path)?;
    if !target_parent.is_empty() {
        validate_folder_path(&target_parent)?;
    }

    let folder_root = PathBuf::from(&folder);
    let source = folder_root.join(path.replace('/', std::path::MAIN_SEPARATOR_STR));

    if !source.is_dir() {
        return Err("Source is not a directory".to_string());
    }

    // Get folder name
    let name = source
        .file_name()
        .ok_or("Cannot determine folder name")?
        .to_string_lossy()
        .to_string();

    let dest = if target_parent.is_empty() {
        folder_root.join(&name)
    } else {
        folder_root
            .join(target_parent.replace('/', std::path::MAIN_SEPARATOR_STR))
            .join(&name)
    };

    // Prevent moving into itself
    if dest.starts_with(&source) {
        return Err("Cannot move a folder into itself".to_string());
    }

    if dest.exists() {
        return Err("A folder with that name already exists in the target".to_string());
    }

    // Ensure target parent exists
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).await.map_err(|e| e.to_string())?;
    }

    // Compute old and new path prefixes for updating IDs
    let old_prefix = format!("{}/", path);
    let new_path = if target_parent.is_empty() {
        name.clone()
    } else {
        format!("{}/{}", target_parent, name)
    };
    let new_prefix = format!("{}/", new_path);

    tokio::fs::rename(&source, &dest)
        .await
        .map_err(|e| e.to_string())?;
    agent::conversations::notes_moved(&app, &folder_root, &old_prefix, &new_prefix).await;

    // Update pinned note IDs
    {
        let mut settings = state.settings.write().expect("settings write lock");
        if let Some(ref mut pinned) = settings.pinned_note_ids {
            for pin_id in pinned.iter_mut() {
                if pin_id.starts_with(&old_prefix) {
                    *pin_id = format!("{}{}", new_prefix, &pin_id[old_prefix.len()..]);
                }
            }
        }
        let _ = save_settings(&folder, &settings);
    }

    // Update cache
    {
        let mut cache = state.notes_cache.write().expect("cache write lock");
        let updates: Vec<(String, String)> = cache
            .keys()
            .filter(|id| id.starts_with(&old_prefix))
            .map(|id| {
                let new_id = format!("{}{}", new_prefix, &id[old_prefix.len()..]);
                (id.clone(), new_id)
            })
            .collect();
        for (old_id, new_id) in updates {
            if let Some(mut meta) = cache.remove(&old_id) {
                meta.id = new_id.clone();
                cache.insert(new_id, meta);
            }
        }
    }

    // Rebuild search index
    {
        let index = state.search_index.lock().expect("search index mutex");
        if let Some(ref search_index) = *index {
            let ignored_dirs = {
                let settings = state.settings.read().expect("settings read lock");
                get_effective_ignored_dirs(&settings)
            };
            let _ = search_index.rebuild_index(&folder_root, &ignored_dirs);
        }
    }
    state.semantic.invalidate();

    Ok(())
}

#[tauri::command]
fn get_settings(state: State<AppState>) -> Settings {
    state.settings.read().expect("settings read lock").clone()
}

#[tauri::command]
fn update_settings(
    new_settings: Settings,
    app: AppHandle,
    state: State<AppState>,
) -> Result<(), String> {
    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config.notes_folder.clone().ok_or("Notes folder not set")?
    };

    {
        let mut settings = state.settings.write().expect("settings write lock");
        *settings = new_settings;
    }

    let settings = state.settings.read().expect("settings read lock");
    save_settings(&folder, &settings).map_err(|e| e.to_string())?;
    let _ = app.emit(
        "theme-updated",
        ThemeUpdateEvent {
            theme: settings.theme.clone(),
            custom_colors_light: settings.custom_colors_light.clone(),
            custom_colors_dark: settings.custom_colors_dark.clone(),
        },
    );

    Ok(())
}

#[tauri::command]
fn update_git_enabled(
    enabled: Option<bool>,
    expected_folder: String,
    state: State<AppState>,
) -> Result<(), String> {
    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        let folder = app_config.notes_folder.clone().ok_or("Notes folder not set")?;

        if folder != expected_folder {
            return Err("Notes folder changed".to_string());
        }

        folder
    };

    {
        let mut settings = state.settings.write().expect("settings write lock");
        settings.git_enabled = enabled;
    }

    let settings = state.settings.read().expect("settings read lock");
    save_settings(&folder, &settings).map_err(|e| e.to_string())?;

    Ok(())
}

#[tauri::command]
async fn write_file(path: String, contents: Vec<u8>) -> Result<(), String> {
    fs::write(&path, contents)
        .await
        .map_err(|_| "Failed to write file".to_string())
}

#[tauri::command]
fn preview_note_name(template: String) -> Result<String, String> {
    let expanded = expand_note_name_template(&template);
    let sanitized = sanitize_filename(&expanded);

    // Show first note name (with counter as 1 if present)
    let preview = if template.contains("{counter}") {
        sanitized.replace("{counter}", "1")
    } else {
        sanitized
    };

    Ok(preview)
}

// Preview mode: file content returned by read_file_direct / save_file_direct
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FileContent {
    pub path: String,
    pub content: String,
    pub title: String,
    pub modified: i64,
}

/// Validate a file path for preview mode direct file operations.
/// Ensures the path is a markdown file and resolves symlinks.
fn validate_preview_path(path: &str, allow_missing: bool) -> Result<PathBuf, String> {
    let file_path = PathBuf::from(path);

    // Must have a markdown extension
    match file_path.extension().and_then(|e| e.to_str()) {
        Some(ext) if ext.eq_ignore_ascii_case("md") || ext.eq_ignore_ascii_case("markdown") => {}
        _ => return Err("Only .md and .markdown files are allowed".to_string()),
    }

    // Resolve symlinks to get the real path
    let canonical = match file_path.canonicalize() {
        Ok(path) => path,
        Err(error) if allow_missing && error.kind() == std::io::ErrorKind::NotFound => {
            let parent = file_path.parent().ok_or("File has no parent folder")?
                .canonicalize().map_err(|e| format!("Cannot resolve parent folder: {e}"))?;
            parent.join(file_path.file_name().ok_or("File has no name")?)
        }
        Err(error) => return Err(format!("Cannot resolve file path: {error}")),
    };

    Ok(canonical)
}

#[tauri::command]
async fn read_file_direct(path: String) -> Result<FileContent, String> {
    let canonical = validate_preview_path(&path, false)?;

    if !canonical.is_file() {
        return Err(format!("Not a file: {}", path));
    }

    let content = fs::read_to_string(&canonical)
        .await
        .map_err(|_| "Failed to read file".to_string())?;
    let metadata = fs::metadata(&canonical)
        .await
        .map_err(|_| "Failed to read metadata".to_string())?;

    let modified = metadata
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);

    let title = extract_title(&content);

    Ok(FileContent {
        path,
        content,
        title,
        modified,
    })
}

#[tauri::command]
async fn save_file_direct(
    path: String,
    content: String,
    expected_hash: Option<String>,
) -> Result<SaveResult<FileContent>, String> {
    let canonical = validate_preview_path(&path, true)?;
    if let Some(conflict) = checked_write(&canonical, &canonical, &content, expected_hash.as_deref()).await? {
        return Ok(SaveResult::Conflict { disk_content: conflict.content, disk_modified: conflict.modified });
    }

    let metadata = fs::metadata(&canonical)
        .await
        .map_err(|_| "Failed to read metadata".to_string())?;
    let modified = metadata
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);

    let title = extract_title(&content);

    Ok(SaveResult::Saved { note: FileContent {
        path,
        content,
        title,
        modified,
    } })
}

#[tauri::command]
async fn import_file_to_folder(
    app: AppHandle,
    path: String,
    state: State<'_, AppState>,
) -> Result<NoteMetadata, String> {
    let source = validate_preview_path(&path, false)?;
    if !source.is_file() {
        return Err(format!("Not a file: {}", path));
    }

    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config
            .notes_folder
            .clone()
            .ok_or("Notes folder not set")?
    };
    let folder_path = PathBuf::from(&folder);

    // Read the source file content
    let content = fs::read_to_string(&source)
        .await
        .map_err(|_| "Failed to read source file".to_string())?;

    // Derive the note ID from the title (H1 heading), falling back to filename
    let extracted_title = extract_title(&content);
    let base_name = if extracted_title.trim().is_empty() {
        source
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("Untitled")
            .to_string()
    } else {
        extracted_title.trim().to_string()
    };
    let base_id = sanitize_filename(&base_name);

    // Atomically create the file and write content via the handle
    let mut final_id = base_id.clone();
    let mut counter = 1;
    loop {
        let candidate = abs_path_from_id(&folder_path, &final_id)?;
        match fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
            .await
        {
            Ok(mut file) => {
                if file.write_all(content.as_bytes()).await.is_err() {
                    // Clean up the empty file on write failure
                    let _ = fs::remove_file(&candidate).await;
                    return Err("Failed to write file".to_string());
                }
                break;
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                final_id = format!("{}-{}", base_id, counter);
                counter += 1;
            }
            Err(_) => return Err("Failed to create file".to_string()),
        }
    };

    let modified = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);

    // Update search index
    {
        let index = state.search_index.lock().expect("search index mutex");
        if let Some(ref search_index) = *index {
            let _ = search_index.index_note(&final_id, &extracted_title, &content, modified);
        }
    }
    state.semantic.invalidate();

    let preview = content
        .lines()
        .skip(1)
        .filter(|l| !l.trim().is_empty())
        .take(3)
        .collect::<Vec<_>>()
        .join(" ");

    let metadata = NoteMetadata {
        id: final_id,
        title: extracted_title,
        preview,
        modified,
    };

    // Update notes cache so fallback search sees the imported note immediately
    {
        let mut cache = state.notes_cache.write().expect("cache write lock");
        cache.insert(metadata.id.clone(), metadata.clone());
    }

    // Tell the main window to select the imported note and focus it
    let _ = app.emit_to("main", "select-note", &metadata.id);
    if let Some(main_window) = app.get_webview_window("main") {
        let _ = main_window.set_focus();
    }

    Ok(metadata)
}

/// The most notes one search returns.
const SEARCH_RESULT_LIMIT: usize = 20;
/// Reciprocal rank fusion's damping: ranks deep in either list count for little.
const FUSION_RANK_OFFSET: f32 = 60.0;

/// Notes matching `query` by their words and by meaning, as one list.
#[tauri::command]
async fn search_notes(app: AppHandle, query: String, state: State<'_, AppState>) -> Result<Vec<SearchResult>, String> {
    let trimmed_query = query.trim().to_string();
    if trimmed_query.is_empty() {
        return Ok(vec![]);
    }
    let keyword = keyword_search(&trimmed_query, &state).await?;
    let request = semantic::SemanticSearchRequest {
        query: trimmed_query,
        limit: Some(SEARCH_RESULT_LIMIT),
        scope: Some(semantic::Scope::Notes),
        ..Default::default()
    };
    // Meaning only adds to what the words find; a failed semantic search leaves those.
    let passages = semantic::search(&app, request).await.unwrap_or_default();
    Ok(fuse_search_results(keyword, passages))
}

/// Keyword and semantic matches fused by reciprocal rank, so a note both find
/// ranks first. A semantic match shows the passage it matched as the preview.
fn fuse_search_results(keyword: Vec<SearchResult>, passages: Vec<semantic::SemanticMatch>) -> Vec<SearchResult> {
    let weight = |rank: usize| 1.0 / (FUSION_RANK_OFFSET + rank as f32 + 1.0);
    let mut fused: Vec<SearchResult> = keyword
        .into_iter()
        .enumerate()
        .map(|(rank, result)| SearchResult { score: weight(rank), ..result })
        .collect();
    let mut seen = HashSet::new();
    for passage in passages {
        if !seen.insert(passage.doc_id.clone()) {
            continue;
        }
        let score = weight(seen.len() - 1);
        match fused.iter_mut().find(|result| result.id == passage.doc_id) {
            Some(result) => {
                result.score += score;
                if !passage.snippet.is_empty() {
                    result.preview = passage.snippet;
                }
            }
            None => fused.push(SearchResult {
                id: passage.doc_id,
                title: passage.title,
                preview: passage.snippet,
                modified: passage.modified,
                score,
            }),
        }
    }
    fused.sort_by(|a, b| b.score.total_cmp(&a.score));
    fused.truncate(SEARCH_RESULT_LIMIT);
    fused
}

/// Tantivy's matches, or a substring scan when it has none.
async fn keyword_search(trimmed_query: &str, state: &State<'_, AppState>) -> Result<Vec<SearchResult>, String> {
    // Check if search index is available and use it (scoped to drop lock before await)
    let indexed_result = {
        let index = state.search_index.lock().expect("search index mutex");
        (*index).as_ref().map(|search_index| {
            search_index.search(trimmed_query, SEARCH_RESULT_LIMIT).map_err(|e| e.to_string())
        })
    };

    match indexed_result {
        Some(Ok(results)) if !results.is_empty() => Ok(results),
        Some(Ok(_)) => {
            // Tantivy can miss partial/fuzzy matches; fall back to substring search.
            fallback_search(trimmed_query, state).await
        }
        Some(Err(e)) => {
            eprintln!("Tantivy search error, falling back to substring search: {}", e);
            fallback_search(trimmed_query, state).await
        }
        None => {
            // Fallback to simple search if index not available
            fallback_search(trimmed_query, state).await
        }
    }
}

// Fallback search when Tantivy index isn't available - searches title and full content
async fn fallback_search(query: &str, state: &State<'_, AppState>) -> Result<Vec<SearchResult>, String> {
    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config.notes_folder.clone()
    };

    let folder = match folder {
        Some(f) => f,
        None => return Ok(vec![]),
    };

    // Collect cache data upfront to avoid holding lock during async operations
    let cache_data: Vec<(String, String, String, i64)> = {
        let cache = state.notes_cache.read().expect("cache read lock");
        cache
            .values()
            .map(|note| {
                (
                    note.id.clone(),
                    note.title.clone(),
                    note.preview.clone(),
                    note.modified,
                )
            })
            .collect()
    };

    let folder_path = PathBuf::from(&folder);
    let query_lower = query.to_lowercase();
    let mut results: Vec<SearchResult> = Vec::new();

    for (id, title, preview, modified) in cache_data {
        let title_lower = title.to_lowercase();

        let mut score = 0.0f32;
        if title_lower.contains(&query_lower) {
            score += 50.0;
        }

        // Read file content asynchronously and search in it
        let file_path = match abs_path_from_id(&folder_path, &id) {
            Ok(p) => p,
            Err(_) => continue,
        };
        if let Ok(content) = tokio::fs::read_to_string(&file_path).await {
            let content_lower = content.to_lowercase();
            if content_lower.contains(&query_lower) {
                // Higher score if in title, lower if only in content
                if score == 0.0 {
                    score += 10.0;
                } else {
                    score += 5.0;
                }
            }
        }

        if score > 0.0 {
            results.push(SearchResult {
                id,
                title,
                preview,
                modified,
                score,
            });
        }
    }

    results.sort_by(|a, b| b.score.partial_cmp(&a.score).unwrap_or(std::cmp::Ordering::Equal));
    results.truncate(20);

    Ok(results)
}

// File watcher event payload
#[derive(Clone, Serialize)]
struct FileChangeEvent {
    kind: String,
    path: String,
    changed_ids: Vec<String>,
}

fn setup_file_watcher(
    app: AppHandle,
    notes_folder: &str,
    debounce_map: Arc<Mutex<HashMap<PathBuf, Instant>>>,
) -> Result<FileWatcherState, String> {
    let folder_path = PathBuf::from(notes_folder);
    // FSEvents reports resolved paths (e.g. /private/tmp for /tmp) while inotify keeps
    // the watched spelling, so match events against both or symlinked notes folders
    // never see external changes.
    let given_root = folder_path.clone();
    let notes_root = folder_path.canonicalize().unwrap_or_else(|_| folder_path.clone());
    let app_handle = app.clone();

    let watcher = RecommendedWatcher::new(
        move |res: Result<notify::Event, notify::Error>| {
            if let Ok(event) = res {
                for path in event.paths.iter() {
                    // Read current ignored patterns from settings
                    let ignored_dirs = if let Some(state) = app_handle.try_state::<AppState>() {
                        let settings = state.settings.read().expect("settings read lock");
                        get_effective_ignored_dirs(&settings)
                    } else {
                        DEFAULT_IGNORED_DIRS.iter().map(|s| s.to_string()).collect()
                    };

                    let note_id = match id_from_abs_path(&notes_root, path, &ignored_dirs)
                        .or_else(|| id_from_abs_path(&given_root, path, &ignored_dirs))
                    {
                        Some(id) => id,
                        None => continue,
                    };

                    // Debounce with cleanup
                    {
                        let mut map = debounce_map.lock().expect("debounce map mutex");
                        let now = Instant::now();

                        if map.len() > 100 {
                            map.retain(|_, last| now.duration_since(*last) < Duration::from_secs(5));
                        }

                        if let Some(last) = map.get(path) {
                            if now.duration_since(*last) < Duration::from_millis(500) {
                                continue;
                            }
                        }
                        map.insert(path.clone(), now);
                    }

                    let kind = match event.kind {
                        notify::EventKind::Create(_) => "created",
                        notify::EventKind::Modify(_) => "modified",
                        notify::EventKind::Remove(_) => "deleted",
                        // Some backends emit Any for renames or unclassified changes
                        notify::EventKind::Any => "modified",
                        _ => continue,
                    };

                    // Update search index for external file changes
                    if let Some(state) = app_handle.try_state::<AppState>() {
                        state.semantic.invalidate();
                        let index = state.search_index.lock().expect("search index mutex");
                        if let Some(ref search_index) = *index {
                            match kind {
                                "created" | "modified" => {
                                    match std::fs::read_to_string(path) {
                                        Ok(content) => {
                                            let title = extract_title(&content);
                                            let modified = std::fs::metadata(path)
                                                .ok()
                                                .and_then(|m| m.modified().ok())
                                                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                                                .map(|d| d.as_secs() as i64)
                                                .unwrap_or(0);
                                            let _ = search_index.index_note(&note_id, &title, &content, modified);
                                        }
                                        Err(_) => {
                                            // File gone between event and read — treat as deletion
                                            if !path.exists() {
                                                let _ = search_index.delete_note(&note_id);
                                            }
                                        }
                                    }
                                }
                                "deleted" => {
                                    let _ = search_index.delete_note(&note_id);
                                }
                                _ => {}
                            }
                        }
                    }

                    // Determine the actual kind for the frontend event
                    // (a "modified" event on a non-existent file is really a delete)
                    let effective_kind = if kind == "modified" && !path.exists() {
                        "deleted"
                    } else {
                        kind
                    };

                    let _ = app_handle.emit(
                        "file-change",
                        FileChangeEvent {
                            kind: effective_kind.to_string(),
                            path: path.to_string_lossy().into_owned(),
                            changed_ids: vec![note_id.clone()],
                        },
                    );
                }
            }
        },
        Config::default(),
    )
    .map_err(|e| e.to_string())?;

    let mut watcher = watcher;

    // Watch the notes folder recursively for .md files in subfolders
    watcher
        .watch(&folder_path, RecursiveMode::Recursive)
        .map_err(|e| e.to_string())?;

    Ok(FileWatcherState { watcher })
}

#[tauri::command]
fn start_file_watcher(app: AppHandle, state: State<AppState>) -> Result<(), String> {
    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config
            .notes_folder
            .clone()
            .ok_or("Notes folder not set")?
    };

    // Clean up debounce map before starting
    cleanup_debounce_map(&state.debounce_map);

    let watcher_state = setup_file_watcher(
        app,
        &folder,
        Arc::clone(&state.debounce_map),
    )?;

    let mut file_watcher = state.file_watcher.lock().expect("file watcher mutex");
    *file_watcher = Some(watcher_state);

    Ok(())
}

#[tauri::command]
fn copy_to_clipboard(app: AppHandle, text: String) -> Result<(), String> {
    app.clipboard().write_text(text).map_err(|e| e.to_string())
}

#[tauri::command]
async fn save_clipboard_image(
    base64_data: String,
    state: State<'_, AppState>,
) -> Result<String, String> {
    // Guard against empty clipboard payload
    if base64_data.trim().is_empty() {
        return Err("Clipboard data is empty".to_string());
    }

    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config
            .notes_folder
            .clone()
            .ok_or("Notes folder not set")?
    };

    // Decode base64
    let image_data = base64::engine::general_purpose::STANDARD
        .decode(&base64_data)
        .map_err(|_| "Failed to decode base64 image data".to_string())?;

    // Guard against zero-byte files
    if image_data.is_empty() {
        return Err("Decoded image data is empty".to_string());
    }

    // Create assets folder path
    let assets_dir = PathBuf::from(&folder).join("assets");
    fs::create_dir_all(&assets_dir)
        .await
        .map_err(|e| e.to_string())?;

    // Generate unique filename with timestamp
    let timestamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);

    let mut target_name = format!("screenshot-{}.png", timestamp);
    let mut counter = 1;
    let mut target_path = assets_dir.join(&target_name);

    while target_path.exists() {
        target_name = format!("screenshot-{}-{}.png", timestamp, counter);
        target_path = assets_dir.join(&target_name);
        counter += 1;
    }

    // Write the file
    fs::write(&target_path, &image_data)
        .await
        .map_err(|_| "Failed to write image".to_string())?;

    // Return relative path
    Ok(format!("assets/{}", target_name))
}

#[tauri::command]
async fn copy_image_to_assets(
    source_path: String,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config
            .notes_folder
            .clone()
            .ok_or("Notes folder not set")?
    };

    let source = PathBuf::from(&source_path);
    if !source.exists() {
        return Err("Source image file does not exist".to_string());
    }

    // Get file extension
    let extension = source
        .extension()
        .and_then(|e| e.to_str())
        .ok_or("Invalid file extension")?;

    const ALLOWED_IMAGE_EXTENSIONS: &[&str] = &[
        "jpg", "jpeg", "png", "gif", "webp", "svg", "bmp", "tiff", "tif", "ico", "avif",
    ];
    let ext_lower = extension.to_lowercase();
    if !ALLOWED_IMAGE_EXTENSIONS.contains(&ext_lower.as_str()) {
        return Err("Only image files can be copied to assets".to_string());
    }

    // Get original filename (without extension)
    let original_name = source
        .file_stem()
        .and_then(|n| n.to_str())
        .unwrap_or("image");

    // Sanitize the filename
    let sanitized_name = sanitize_filename(original_name);

    // Create assets folder path
    let assets_dir = PathBuf::from(&folder).join("assets");
    fs::create_dir_all(&assets_dir)
        .await
        .map_err(|e| e.to_string())?;

    // Generate unique filename
    let mut target_name = format!("{}.{}", sanitized_name, extension);
    let mut counter = 1;
    let mut target_path = assets_dir.join(&target_name);

    while target_path.exists() {
        target_name = format!("{}-{}.{}", sanitized_name, counter, extension);
        target_path = assets_dir.join(&target_name);
        counter += 1;
    }

    // Copy the file
    fs::copy(&source, &target_path)
        .await
        .map_err(|_| "Failed to copy image".to_string())?;

    // Return both relative path and filename for frontend to construct the URL
    Ok(format!("assets/{}", target_name))
}

#[tauri::command]
fn rebuild_search_index(state: State<AppState>) -> Result<(), String> {
    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config
            .notes_folder
            .clone()
            .ok_or("Notes folder not set")?
    };

    let ignored_dirs = {
        let settings = state.settings.read().expect("settings read lock");
        get_effective_ignored_dirs(&settings)
    };

    state.semantic.invalidate();
    let index = state.search_index.lock().expect("search index mutex");
    match index.as_ref() {
        Some(search_index) => search_index
            .rebuild_index(&PathBuf::from(&folder), &ignored_dirs)
            .map_err(|e| e.to_string()),
        None => Err("Search index not initialized".to_string()),
    }
}

#[tauri::command]
fn get_default_ignored_patterns() -> Vec<String> {
    DEFAULT_IGNORED_DIRS.iter().map(|s| s.to_string()).collect()
}

// UI helper commands - wrap Tauri plugins for consistent invoke-based API

#[tauri::command]
async fn open_folder_dialog(
    app: AppHandle,
    default_path: Option<String>,
) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;

    // Run blocking dialog on a separate thread to avoid blocking the async runtime
    let result = tauri::async_runtime::spawn_blocking(move || {
        let mut builder = app.dialog().file().set_can_create_directories(true);

        if let Some(path) = default_path {
            builder = builder.set_directory(path);
        }

        builder.blocking_pick_folder()
    })
    .await
    .map_err(|e| format!("Dialog task failed: {}", e))?;

    Ok(result.map(|p| p.to_string()))
}

#[tauri::command]
async fn open_in_file_manager(path: String) -> Result<(), String> {
    let path_buf = PathBuf::from(&path);
    if !path_buf.exists() || !path_buf.is_dir() {
        return Err("Path does not exist or is not a directory".to_string());
    }

    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&path)
            .spawn()
            .map_err(|e| e.to_string())?;
    }

    #[cfg(target_os = "windows")]
    {
        let windows_path = path.replace("/", "\\");
        std::process::Command::new("explorer")
            .arg(&windows_path)
            .spawn()
            .map_err(|e| e.to_string())?;
    }

    #[cfg(target_os = "linux")]
    {
        std::process::Command::new("xdg-open")
            .arg(&path)
            .spawn()
            .map_err(|e| e.to_string())?;
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    {
        return Err("Unsupported platform".to_string());
    }

    Ok(())
}

#[tauri::command]
async fn open_url_safe(url: String) -> Result<(), String> {
    // Validate URL scheme - only allow http, https, mailto
    let parsed = url::Url::parse(&url).map_err(|e| format!("Invalid URL: {}", e))?;

    match parsed.scheme() {
        "http" | "https" | "mailto" => {}
        scheme => {
            return Err(format!(
                "URL scheme '{}' is not allowed. Only http, https, and mailto are permitted.",
                scheme
            ))
        }
    }

    // Use system opener
    open::that(&url).map_err(|e| format!("Failed to open URL: {}", e))
}

// Git commands - run blocking git operations off the main thread

#[tauri::command]
async fn git_is_available() -> bool {
    tauri::async_runtime::spawn_blocking(git::is_available)
        .await
        .unwrap_or(false)
}

#[tauri::command]
async fn git_get_status(state: State<'_, AppState>) -> Result<git::GitStatus, String> {
    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config.notes_folder.clone()
    };

    match folder {
        Some(path) => {
            tauri::async_runtime::spawn_blocking(move || {
                git::get_status(&PathBuf::from(path))
            })
            .await
            .map_err(|e| e.to_string())
        }
        None => Ok(git::GitStatus::default()),
    }
}

#[tauri::command]
async fn git_init_repo(state: State<'_, AppState>) -> Result<(), String> {
    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config.notes_folder.clone().ok_or("Notes folder not set")?
    };

    tauri::async_runtime::spawn_blocking(move || {
        git::git_init(&PathBuf::from(folder))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn git_commit(message: String, state: State<'_, AppState>) -> Result<git::GitResult, String> {
    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config.notes_folder.clone()
    };

    match folder {
        Some(path) => {
            tauri::async_runtime::spawn_blocking(move || {
                git::commit_all(&PathBuf::from(path), &message)
            })
            .await
            .map_err(|e| e.to_string())
        }
        None => Ok(git::GitResult {
            success: false,
            message: None,
            error: Some("Notes folder not set".to_string()),
        }),
    }
}

#[tauri::command]
async fn git_push(state: State<'_, AppState>) -> Result<git::GitResult, String> {
    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config.notes_folder.clone()
    };

    match folder {
        Some(path) => {
            tauri::async_runtime::spawn_blocking(move || {
                git::push(&PathBuf::from(path))
            })
            .await
            .map_err(|e| e.to_string())
        }
        None => Ok(git::GitResult {
            success: false,
            message: None,
            error: Some("Notes folder not set".to_string()),
        }),
    }
}

#[tauri::command]
async fn git_fetch(state: State<'_, AppState>) -> Result<git::GitResult, String> {
    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config.notes_folder.clone()
    };

    match folder {
        Some(path) => {
            tauri::async_runtime::spawn_blocking(move || {
                git::fetch(&PathBuf::from(path))
            })
            .await
            .map_err(|e| e.to_string())
        }
        None => Ok(git::GitResult {
            success: false,
            message: None,
            error: Some("Notes folder not set".to_string()),
        }),
    }
}

#[tauri::command]
async fn git_pull(state: State<'_, AppState>) -> Result<git::GitResult, String> {
    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config.notes_folder.clone()
    };

    match folder {
        Some(path) => {
            tauri::async_runtime::spawn_blocking(move || {
                git::pull(&PathBuf::from(path))
            })
            .await
            .map_err(|e| e.to_string())
        }
        None => Ok(git::GitResult {
            success: false,
            message: None,
            error: Some("Notes folder not set".to_string()),
        }),
    }
}

#[tauri::command]
async fn git_add_remote(url: String, state: State<'_, AppState>) -> Result<git::GitResult, String> {
    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config.notes_folder.clone()
    };

    match folder {
        Some(path) => {
            tauri::async_runtime::spawn_blocking(move || {
                git::add_remote(&PathBuf::from(path), &url)
            })
            .await
            .map_err(|e| e.to_string())
        }
        None => Ok(git::GitResult {
            success: false,
            message: None,
            error: Some("Notes folder not set".to_string()),
        }),
    }
}

#[tauri::command]
async fn git_set_remote_url(url: String, state: State<'_, AppState>) -> Result<git::GitResult, String> {
    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config.notes_folder.clone()
    };

    match folder {
        Some(path) => {
            tauri::async_runtime::spawn_blocking(move || {
                git::set_remote_url(&PathBuf::from(path), &url)
            })
            .await
            .map_err(|e| e.to_string())
        }
        None => Ok(git::GitResult {
            success: false,
            message: None,
            error: Some("Notes folder not set".to_string()),
        }),
    }
}

#[tauri::command]
async fn git_remove_remote(state: State<'_, AppState>) -> Result<git::GitResult, String> {
    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config.notes_folder.clone()
    };

    match folder {
        Some(path) => {
            tauri::async_runtime::spawn_blocking(move || {
                git::remove_remote(&PathBuf::from(path))
            })
            .await
            .map_err(|e| e.to_string())
        }
        None => Ok(git::GitResult {
            success: false,
            message: None,
            error: Some("Notes folder not set".to_string()),
        }),
    }
}

#[tauri::command]
async fn git_push_with_upstream(state: State<'_, AppState>) -> Result<git::GitResult, String> {
    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config.notes_folder.clone()
    };

    match folder {
        Some(path) => {
            tauri::async_runtime::spawn_blocking(move || {
                // Get current branch first
                let status = git::get_status(&PathBuf::from(&path));
                match status.current_branch {
                    Some(branch) => {
                        if !branch
                            .chars()
                            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '-' | '_' | '.'))
                        {
                            return git::GitResult {
                                success: false,
                                message: None,
                                error: Some("Invalid branch name".to_string()),
                            };
                        }
                        git::push_with_upstream(&PathBuf::from(&path), &branch)
                    }
                    None => git::GitResult {
                        success: false,
                        message: None,
                        error: Some("No current branch found".to_string()),
                    },
                }
            })
            .await
            .map_err(|e| e.to_string())
        }
        None => Ok(git::GitResult {
            success: false,
            message: None,
            error: Some("Notes folder not set".to_string()),
        }),
    }
}


/// Marker comment embedded in CLI wrapper scripts installed by Scratch.
/// Used to identify and validate our own wrapper before modifying or removing it.
#[cfg(target_os = "macos")]
const SCRATCH_CLI_MARKER: &str = "# SCRATCH_CLI_WRAPPER";

/// Returns the path where the CLI script should be installed (macOS only).
/// Checks PATH for Homebrew bin first, then falls back to architecture detection.
/// Apple Silicon: /opt/homebrew/bin/scratch
/// Intel: /usr/local/bin/scratch
#[cfg(target_os = "macos")]
fn cli_target_path() -> PathBuf {
    // Check if the user's PATH contains /opt/homebrew/bin (Homebrew on Apple Silicon)
    if let Ok(path_var) = std::env::var("PATH") {
        if path_var.split(':').any(|p| p == "/opt/homebrew/bin") {
            return PathBuf::from("/opt/homebrew/bin/scratch");
        }
    }
    // Fall back to architecture detection
    if std::env::consts::ARCH == "aarch64" {
        return PathBuf::from("/opt/homebrew/bin/scratch");
    }
    PathBuf::from("/usr/local/bin/scratch")
}

#[tauri::command]
fn get_cli_status() -> Result<CliStatus, String> {
    #[cfg(not(target_os = "macos"))]
    return Ok(CliStatus { supported: false, installed: false, path: None });

    #[cfg(target_os = "macos")]
    {
        let target = cli_target_path();
        if !target.exists() && target.symlink_metadata().is_err() {
            return Ok(CliStatus { supported: true, installed: false, path: None });
        }
        // Verify this is our wrapper (has marker) and points to the current binary
        let content = std::fs::read_to_string(&target).unwrap_or_default();
        if !content.contains(SCRATCH_CLI_MARKER) {
            // Foreign binary at this path — don't claim it as ours
            return Ok(CliStatus { supported: true, installed: false, path: None });
        }
        let current_exe = std::env::current_exe()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default();
        if !current_exe.is_empty() && !content.contains(&current_exe) {
            // Our wrapper but points to a moved/deleted binary — needs reinstall
            return Ok(CliStatus { supported: true, installed: false, path: None });
        }
        Ok(CliStatus {
            supported: true,
            installed: true,
            path: Some(target.to_string_lossy().into_owned()),
        })
    }
}

#[tauri::command]
fn install_cli() -> Result<String, String> {
    #[cfg(not(target_os = "macos"))]
    return Err("CLI install is only supported on macOS".to_string());

    #[cfg(target_os = "macos")]
    {
        use std::os::unix::fs::PermissionsExt;

        let target = cli_target_path();

        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create directory {}: {}", parent.display(), e))?;
        }

        if target.exists() || target.symlink_metadata().is_ok() {
            // Only remove if it's our wrapper (contains marker)
            let content = std::fs::read_to_string(&target).unwrap_or_default();
            if !content.contains(SCRATCH_CLI_MARKER) {
                return Err(format!(
                    "A different 'scratch' command already exists at {}. Remove it manually to install the Scratch CLI.",
                    target.display()
                ));
            }
            std::fs::remove_file(&target)
                .map_err(|e| format!("Failed to remove existing file: {}", e))?;
        }

        let exe_path = std::env::current_exe()
            .map_err(|e| format!("Cannot find exe path: {}", e))?;

        // Shell-escape the exe path using single quotes to prevent
        // interpretation of $, `, ", and other metacharacters.
        let exe_str = exe_path.to_string_lossy();
        let escaped_exe = format!("'{}'", exe_str.replace('\'', "'\\''"));

        // Write a wrapper script that launches the binary in the background so
        // the terminal is not blocked waiting for the GUI app to exit.
        let script = format!(
            "#!/bin/sh\n{}\nnohup {} \"$@\" >/dev/null 2>&1 &\n",
            SCRATCH_CLI_MARKER,
            escaped_exe
        );
        std::fs::write(&target, script.as_bytes())
            .map_err(|e| format!("Failed to write CLI script: {}", e))?;

        let mut perms = std::fs::metadata(&target)
            .map_err(|e| format!("Failed to read permissions: {}", e))?
            .permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&target, perms)
            .map_err(|e| format!("Failed to set permissions: {}", e))?;

        Ok(target.to_string_lossy().into_owned())
    }
}

#[tauri::command]
fn uninstall_cli() -> Result<(), String> {
    #[cfg(not(target_os = "macos"))]
    return Ok(());

    #[cfg(target_os = "macos")]
    {
        let target = cli_target_path();
        if target.exists() || target.symlink_metadata().is_ok() {
            let content = std::fs::read_to_string(&target).unwrap_or_default();
            if !content.contains(SCRATCH_CLI_MARKER) {
                return Err(format!(
                    "File at {} was not installed by Scratch. Refusing to remove.",
                    target.display()
                ));
            }
            std::fs::remove_file(&target)
                .map_err(|e| format!("Failed to remove CLI script: {}", e))?;
        }
        Ok(())
    }
}


/// Check if a markdown file is inside the configured notes folder.
/// If so, emit a "select-note" event to the main window and focus it, returning true.
/// Returns false on any failure so callers can fall back to create_preview_window.
fn try_select_in_notes_folder(app: &AppHandle, path: &Path) -> bool {
    let state = match app.try_state::<AppState>() {
        Some(s) => s,
        None => return false,
    };

    let notes_folder = state
        .app_config
        .read()
        .expect("app_config read lock")
        .notes_folder
        .clone();

    let folder = match notes_folder {
        Some(f) => f,
        None => return false,
    };

    let folder_path = PathBuf::from(&folder);
    let (canonical_file, canonical_folder) = match (path.canonicalize(), folder_path.canonicalize())
    {
        (Ok(f), Ok(d)) => (f, d),
        _ => return false,
    };

    if !canonical_file.starts_with(&canonical_folder) {
        return false;
    }

    let ignored_dirs = {
        let settings = state.settings.read().expect("settings read lock");
        get_effective_ignored_dirs(&settings)
    };

    let note_id = match id_from_abs_path(&canonical_folder, &canonical_file, &ignored_dirs) {
        Some(id) => id,
        None => return false,
    };

    let _ = app.emit_to("main", "select-note", note_id);
    if let Some(main_window) = app.get_webview_window("main") {
        let _ = main_window.show();
        let _ = main_window.set_focus();
    }
    true
}

/// Check if a file extension is a supported markdown extension.
fn is_markdown_extension(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|s| {
            let lower = s.to_ascii_lowercase();
            lower == "md" || lower == "markdown"
        })
        .unwrap_or(false)
}

// Preview mode: create a window for editing a single file with the agent panel.
// A project file's window also carries its `project:` ID for conversation history.
fn create_preview_window(app: &AppHandle, file_path: &str, project_id: Option<&str>) -> Result<(), String> {
    use std::collections::hash_map::DefaultHasher;
    use std::hash::{Hash, Hasher};

    let canonical_path = Path::new(file_path)
        .canonicalize()
        .ok()
        .map(|p| p.to_string_lossy().into_owned());
    let file_path = canonical_path.as_deref().unwrap_or(file_path);

    let mut hasher = DefaultHasher::new();
    file_path.hash(&mut hasher);
    let label = format!("preview-{:x}", hasher.finish());

    // If window already exists for this file, focus it
    if let Some(window) = app.get_webview_window(&label) {
        let _ = window.unminimize();
        let _ = window.show();
        window.set_focus().map_err(|e| e.to_string())?;
        return Ok(());
    }

    // Extract filename for the window title
    let filename = PathBuf::from(file_path)
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "Preview".to_string());

    let encoded_path = urlencoding::encode(file_path);
    let mut url = format!("index.html?mode=preview&file={}", encoded_path);
    if let Some(id) = project_id {
        url.push_str(&format!("&project={}", urlencoding::encode(id)));
    }

    // Leave room for the agent panel beside the note.
    let builder = WebviewWindowBuilder::new(app, &label, WebviewUrl::App(url.into()))
        .title(format!("{} — ChatGSD", filename))
        .inner_size(1160.0, 720.0)
        .min_inner_size(400.0, 300.0)
        .resizable(true)
        .decorations(true);

    #[cfg(target_os = "macos")]
    let builder = builder
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true);

    let window = builder
        .build()
        .map_err(|e| format!("Failed to create preview window: {}", e))?;

    // Focus the preview window so it appears on top of the main window.
    // Use a short delay because during cold start the main window may steal
    // focus after its WebView finishes loading.
    let win = window.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(500));
        let _ = win.set_focus();
    });

    Ok(())
}

async fn open_resolved_markdown(
    app: &AppHandle,
    canonical: &Path,
    known_project_id: Option<String>,
) -> Result<(), String> {
    if !canonical.is_file() {
        return Err(format!("Not a file: {}", canonical.display()));
    }
    if !is_markdown_extension(canonical) {
        return Err("Only .md and .markdown files can be opened in ChatGSD".to_string());
    }

    if !try_select_in_notes_folder(app, canonical) {
        let project_id = match known_project_id {
            Some(id) => Some(id),
            None => agent::projects::id_for_path(app, canonical).await,
        };
        create_preview_window(app, &canonical.to_string_lossy(), project_id.as_deref())?;
    }
    Ok(())
}

#[tauri::command]
async fn open_file_preview(app: AppHandle, path: String) -> Result<(), String> {
    let canonical = validate_preview_path(&path, false)?;
    open_resolved_markdown(&app, &canonical, None).await
}

fn strip_line_col_suffix(s: &str) -> Option<&str> {
    let (prefix, last) = s.rsplit_once(':')?;
    if last.is_empty() || !last.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    if let Some((earlier, prev)) = prefix.rsplit_once(':') {
        if !prev.is_empty() && prev.bytes().all(|b| b.is_ascii_digit()) && !earlier.is_empty() {
            return Some(earlier);
        }
    }
    (!prefix.is_empty()).then_some(prefix)
}

fn push_unique(list: &mut Vec<String>, value: String) {
    if !value.is_empty() && !list.iter().any(|existing| existing == &value) {
        list.push(value);
    }
}

fn link_path_candidates(raw: &str) -> Vec<String> {
    let mut out = Vec::new();
    let stripped = raw
        .split('#')
        .next()
        .unwrap_or(raw)
        .split('?')
        .next()
        .unwrap_or(raw)
        .trim();

    let mut bases = Vec::new();
    push_unique(&mut bases, stripped.to_string());
    if let Some(without_line) = strip_line_col_suffix(stripped) {
        push_unique(&mut bases, without_line.to_string());
    }
    push_unique(&mut bases, raw.trim().to_string());

    for base in bases {
        push_unique(&mut out, base.clone());
        if let Ok(decoded) = urlencoding::decode(&base) {
            push_unique(&mut out, decoded.into_owned());
        }
    }
    out
}

fn resolve_existing_markdown(candidate: &Path) -> Option<PathBuf> {
    if is_markdown_extension(candidate) {
        if let Ok(canonical) = candidate.canonicalize() {
            if canonical.is_file() && is_markdown_extension(&canonical) {
                return Some(canonical);
            }
        }
        return None;
    }
    if candidate.extension().is_none() {
        for ext in [".md", ".markdown"] {
            let mut os = candidate.as_os_str().to_os_string();
            os.push(ext);
            let with_ext = PathBuf::from(os);
            if let Ok(canonical) = with_ext.canonicalize() {
                if canonical.is_file() && is_markdown_extension(&canonical) {
                    return Some(canonical);
                }
            }
        }
    }
    None
}

fn is_existing_non_markdown_file(candidate: &Path) -> bool {
    candidate.extension().is_some()
        && !is_markdown_extension(candidate)
        && candidate.canonicalize().is_ok_and(|path| path.is_file())
}

fn is_windows_drive_path(s: &str) -> bool {
    let bytes = s.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'/' || bytes[2] == b'\\')
}

fn has_disallowed_url_scheme(s: &str) -> bool {
    if is_windows_drive_path(s) {
        return false;
    }
    let prefix = s
        .split('#')
        .next()
        .unwrap_or(s)
        .split('?')
        .next()
        .unwrap_or(s);
    let prefix = strip_line_col_suffix(prefix).unwrap_or(prefix);
    let Some(colon) = prefix.find(':') else {
        return false;
    };
    let before = &prefix[..colon];
    if before.is_empty() || before.contains('/') || before.contains('\\') {
        return false;
    }
    let mut chars = before.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    first.is_ascii_alphabetic()
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'))
}

fn path_ends_with_components(path: &Path, suffix: &Path, ignore_case: bool) -> bool {
    let path_parts: Vec<&str> = path
        .components()
        .filter_map(|c| match c {
            std::path::Component::Normal(s) => s.to_str(),
            _ => None,
        })
        .collect();
    let suffix_parts: Vec<&str> = suffix
        .components()
        .filter_map(|c| match c {
            std::path::Component::Normal(s) => s.to_str(),
            _ => None,
        })
        .collect();
    if suffix_parts.is_empty() || suffix_parts.len() > path_parts.len() {
        return false;
    }
    let tail = &path_parts[path_parts.len() - suffix_parts.len()..];
    tail.iter().zip(suffix_parts.iter()).all(|(a, b)| {
        if ignore_case {
            a.to_lowercase() == b.to_lowercase()
        } else {
            a == b
        }
    })
}

fn find_markdown_by_suffix(
    root: &Path,
    suffix: &Path,
    ignored_dirs: &[String],
    skip_hidden_dirs: bool,
) -> Option<PathBuf> {
    let mut exact: Option<(PathBuf, std::time::SystemTime)> = None;
    let mut insensitive: Option<(PathBuf, std::time::SystemTime)> = None;

    for entry in walkdir::WalkDir::new(root)
        .max_depth(12)
        .into_iter()
        .filter_entry(|entry| {
            let hidden = skip_hidden_dirs
                && entry.depth() > 0
                && entry.file_type().is_dir()
                && entry.file_name().to_str().is_some_and(|n| n.starts_with('.'));
            !hidden && is_visible_notes_entry(entry, ignored_dirs)
        })
        .flatten()
    {
        if !entry.file_type().is_file() || !is_markdown_extension(entry.path()) {
            continue;
        }
        let Ok(rel) = entry.path().strip_prefix(root) else {
            continue;
        };
        let modified = entry
            .metadata()
            .ok()
            .and_then(|m| m.modified().ok())
            .unwrap_or(std::time::UNIX_EPOCH);

        if path_ends_with_components(rel, suffix, false) {
            if exact.as_ref().is_none_or(|(_, best)| modified > *best) {
                exact = Some((entry.into_path(), modified));
            }
        } else if exact.is_none()
            && path_ends_with_components(rel, suffix, true)
            && insensitive.as_ref().is_none_or(|(_, best)| modified > *best)
        {
            insensitive = Some((entry.into_path(), modified));
        }
    }

    exact
        .or(insensitive)
        .and_then(|(path, _)| path.canonicalize().ok())
        .filter(|path| path.is_file() && is_markdown_extension(path))
}

fn is_clean_relative_path(path: &Path) -> bool {
    let mut has_normal = false;
    for component in path.components() {
        match component {
            std::path::Component::Normal(_) => has_normal = true,
            std::path::Component::CurDir => {}
            _ => return false,
        }
    }
    has_normal
}

fn resolve_markdown_link_in_roots(
    href: &str,
    base_path: Option<&Path>,
    notes_folder: Option<&Path>,
    project_roots: &[PathBuf],
    home_dir: Option<&Path>,
    ignored_dirs: &[String],
) -> Result<PathBuf, String> {
    let trimmed = href.trim();
    if trimmed.is_empty() {
        return Err("Empty link".to_string());
    }

    // Handle file:// URLs directly.
    if trimmed.len() >= 5 && trimmed[..5].eq_ignore_ascii_case("file:") {
        let parsed = url::Url::parse(trimmed).map_err(|_| format!("Invalid file link: {}", trimmed))?;
        let file_path = parsed
            .to_file_path()
            .map_err(|_| format!("Invalid file link: {}", trimmed))?;
        let raw_path = file_path.to_string_lossy().into_owned();
        let mut saw_non_markdown = false;
        for candidate_str in link_path_candidates(&raw_path) {
            let candidate = PathBuf::from(&candidate_str);
            if let Some(found) = resolve_existing_markdown(&candidate) {
                return Ok(found);
            }
            if is_existing_non_markdown_file(&candidate) {
                saw_non_markdown = true;
            }
        }
        if saw_non_markdown {
            return Err("Only .md and .markdown files can be opened in ChatGSD".to_string());
        }
        return Err(format!("Could not find markdown document: {}", trimmed));
    }

    if has_disallowed_url_scheme(trimmed) {
        return Err("Only markdown document links can be opened in ChatGSD".to_string());
    }

    // Build ordered base directories for relative links.
    let mut base_dirs: Vec<PathBuf> = Vec::new();
    let mut push_dir = |dir: PathBuf| {
        if !base_dirs.iter().any(|existing| existing == &dir) {
            base_dirs.push(dir);
        }
    };
    let canonical_base_file = base_path.and_then(|p| p.canonicalize().ok());
    if let Some(parent) = base_path.and_then(Path::parent) {
        if !parent.as_os_str().is_empty() {
            push_dir(parent.to_path_buf());
        }
    }
    if let Some(folder) = notes_folder {
        push_dir(folder.to_path_buf());
    }
    if let Some(ref base_file) = canonical_base_file {
        for root in project_roots {
            if base_file.starts_with(root) {
                push_dir(root.clone());
            }
        }
    }
    for root in project_roots {
        push_dir(root.clone());
    }

    let candidates = link_path_candidates(trimmed);
    let mut saw_non_markdown = false;
    let mut relative_candidates: Vec<PathBuf> = Vec::new();

    for candidate_str in &candidates {
        let expanded = if let Some(rest) = candidate_str.strip_prefix("~/") {
            match home_dir {
                Some(home) => home.join(rest),
                None => continue,
            }
        } else {
            #[cfg(windows)]
            let normalized = candidate_str
                .strip_prefix('/')
                .filter(|rest| is_windows_drive_path(rest))
                .unwrap_or(candidate_str);
            #[cfg(not(windows))]
            let normalized = candidate_str.as_str();
            PathBuf::from(normalized)
        };

        if expanded.is_absolute() {
            if let Some(found) = resolve_existing_markdown(&expanded) {
                return Ok(found);
            }
            if is_existing_non_markdown_file(&expanded) {
                saw_non_markdown = true;
            }
        } else {
            for dir in &base_dirs {
                let joined = dir.join(&expanded);
                if let Some(found) = resolve_existing_markdown(&joined) {
                    return Ok(found);
                }
                if is_existing_non_markdown_file(&joined) {
                    saw_non_markdown = true;
                }
            }
            if is_clean_relative_path(&expanded) {
                relative_candidates.push(expanded);
            }
        }
    }

    if saw_non_markdown {
        return Err("Only .md and .markdown files can be opened in ChatGSD".to_string());
    }

    // Fallback: locate a relative markdown path inside subfolders of the notes
    // folder or linked project folders (for example a bare work-note filename
    // saved inside a date subfolder).
    let mut suffix_paths: Vec<PathBuf> = Vec::new();
    for rel in relative_candidates {
        if is_markdown_extension(&rel) {
            if !suffix_paths.iter().any(|existing| existing == &rel) {
                suffix_paths.push(rel);
            }
        } else if rel.extension().is_none() {
            for ext in [".md", ".markdown"] {
                let mut os = rel.as_os_str().to_os_string();
                os.push(ext);
                let with_ext = PathBuf::from(os);
                if !suffix_paths.iter().any(|existing| existing == &with_ext) {
                    suffix_paths.push(with_ext);
                }
            }
        }
    }

    for suffix in &suffix_paths {
        if let Some(folder) = notes_folder {
            if let Some(found) = find_markdown_by_suffix(folder, suffix, ignored_dirs, false) {
                return Ok(found);
            }
        }
        for root in project_roots {
            if let Some(found) = find_markdown_by_suffix(root, suffix, ignored_dirs, true) {
                return Ok(found);
            }
        }
    }

    Err(format!("Could not find markdown document: {}", trimmed))
}

#[tauri::command]
async fn open_markdown_link(
    app: AppHandle,
    href: String,
    base_path: Option<String>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let trimmed = href.trim();
    if trimmed.is_empty() {
        return Err("Empty link".to_string());
    }

    // Handle `project:<name>/<folder>/<path>` links directly.
    if trimmed.len() >= agent::projects::ID_PREFIX.len()
        && trimmed[..agent::projects::ID_PREFIX.len()]
            .eq_ignore_ascii_case(agent::projects::ID_PREFIX)
    {
        let raw_rest = &trimmed[agent::projects::ID_PREFIX.len()..];
        let mut last_error = "Could not find project document".to_string();
        for candidate in link_path_candidates(raw_rest) {
            let without_ext = candidate
                .strip_suffix(".md")
                .or_else(|| candidate.strip_suffix(".MD"))
                .unwrap_or(&candidate);
            let id = format!("{}{}", agent::projects::ID_PREFIX, without_ext);
            match agent::projects::note_path(&app, &id).await {
                Ok(path) => {
                    return open_resolved_markdown(&app, &path, Some(id)).await;
                }
                Err(error) => last_error = error,
            }
        }
        return Err(last_error);
    }

    let notes_folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config.notes_folder.clone().map(PathBuf::from)
    };
    let ignored_dirs = {
        let settings = state.settings.read().expect("settings read lock");
        get_effective_ignored_dirs(&settings)
    };
    let project_roots = agent::projects::folder_roots(&app).await;
    let home_dir = app
        .path()
        .home_dir()
        .ok()
        .or_else(|| std::env::var_os("HOME").map(PathBuf::from));
    let href_owned = trimmed.to_string();
    let base_owned = base_path.map(PathBuf::from);

    let canonical = tauri::async_runtime::spawn_blocking(move || {
        resolve_markdown_link_in_roots(
            &href_owned,
            base_owned.as_deref(),
            notes_folder.as_deref(),
            &project_roots,
            home_dir.as_deref(),
            &ignored_dirs,
        )
    })
    .await
    .map_err(|error| format!("Failed to resolve document link: {error}"))??;

    open_resolved_markdown(&app, &canonical, None).await
}

fn open_project_file(app: &AppHandle, path: &Path, id: &str) -> Result<(), String> {
    if !try_select_in_notes_folder(app, path) {
        create_preview_window(app, &path.to_string_lossy(), Some(id))?;
    }
    Ok(())
}

// Handle CLI arguments: open .md files in preview mode.
// Returns true if a standalone preview window was created (file outside notes folder).
fn handle_cli_args(app: &AppHandle, args: &[String], cwd: &str) -> bool {
    let mut opened_file = false;
    let mut opened_preview = false;

    for arg in args.iter().skip(1) {
        // Skip flags
        if arg.starts_with('-') {
            continue;
        }

        let path = if PathBuf::from(arg).is_absolute() {
            PathBuf::from(arg)
        } else {
            PathBuf::from(cwd).join(arg)
        };

        if is_markdown_extension(&path) && path.is_file() {
            opened_file = true;
            if !try_select_in_notes_folder(app, &path)
                && create_preview_window(app, &path.to_string_lossy(), None).is_ok()
            {
                opened_preview = true;
            }
        } else if path.is_dir() {
            let canonical = path.canonicalize().unwrap_or(path.clone());
            let state = app.state::<AppState>();
            // Full initialization: directory creation, write-access check,
            // asset-scope update, config/settings persist, and search-index rebuild
            match initialize_notes_folder(app, &canonical, &state) {
                Ok(normalized_path) => {
                    // Emit event for when app is already running (single-instance)
                    let _ = app.emit("set-notes-folder", normalized_path);
                    opened_file = true;
                }
                Err(e) => {
                    eprintln!("Failed to initialize notes folder {:?}: {}", canonical, e);
                }
            }
            if let Some(main_window) = app.get_webview_window("main") {
                let _ = main_window.show();
                let _ = main_window.set_focus();
            }
        }
    }

    // If no files were opened, show and focus the main window
    if !opened_file {
        if let Some(main_window) = app.get_webview_window("main") {
            let _ = main_window.show();
            let _ = main_window.set_focus();
        }
    }

    opened_preview
}

// On macOS, WKWebView reads per-app preferences from NSUserDefaults to decide
// whether to show the spelling underline and apply auto-correct in contenteditable
// regions. These keys default to off for new bundle IDs, which is why a fresh
// Tauri app gets neither the red underline nor auto-replace even when the HTML
// `spellcheck`/`autocorrect` attributes are set. Seed missing WebKit preferences
// before the webview is constructed; existing user-toggled values still win.
#[cfg(target_os = "macos")]
fn enable_webview_spellcheck_defaults() {
    use objc2_foundation::{NSString, NSUserDefaults};

    let keys = [
        "WebContinuousSpellCheckingEnabled",
        "WebGrammarCheckingEnabled",
        "WebAutomaticSpellingCorrectionEnabled",
    ];

    let defaults = NSUserDefaults::standardUserDefaults();
    for key in keys {
        let key = NSString::from_str(key);
        if defaults.objectForKey(&key).is_none() {
            defaults.setBool_forKey(true, &key);
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(target_os = "macos")]
    enable_webview_spellcheck_defaults();

    let app = tauri::Builder::default()
        // Single-instance: forward CLI args from subsequent launches to the running instance
        .plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
            handle_cli_args(app, &args, &cwd);
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .menu(menu::build)
        .on_menu_event(menu::handle_event)
        .setup(|app| {
            // Before anything reads app data: bring over what the app saved as
            // Scratch, under its old bundle ID. A failed copy stops startup:
            // carrying on would create the new data folder, and the copy only
            // runs while that folder doesn't exist, so it would never retry.
            if legacy_data::migrate(&app.path().app_data_dir()?)
                .map_err(|error| format!("Couldn't copy your data from Scratch, so ChatGSD stopped to keep it safe. Open ChatGSD again to retry. ({error})"))?
            {
                eprintln!("Copied app data from Scratch");
            }

            // Load app config on startup (contains notes folder path)
            let mut app_config = load_app_config(app.handle());

            // Normalize legacy/invalid saved paths (e.g. file:// URI from older builds)
            if let Some(saved_path) = app_config.notes_folder.clone() {
                match normalize_notes_folder_path(&saved_path) {
                    Ok(normalized) if normalized.is_dir() => {
                        let normalized_str = normalized.to_string_lossy().into_owned();
                        if normalized_str != saved_path {
                            app_config.notes_folder = Some(normalized_str);
                            let _ = save_app_config(app.handle(), &app_config);
                        }
                    }
                    Ok(normalized) => {
                        // Path is structurally valid but not currently a directory
                        // (e.g., unmounted drive). Preserve the user's preference.
                        eprintln!("Notes folder not found (may be temporarily unavailable): {:?}", normalized);
                    }
                    Err(_) => {
                        app_config.notes_folder = None;
                        let _ = save_app_config(app.handle(), &app_config);
                    }
                }
            }

            // Load per-folder settings if notes folder is set
            let settings = if let Some(ref folder) = app_config.notes_folder {
                load_settings(folder)
            } else {
                Settings::default()
            };

            // Initialize search index if notes folder is set
            let ignored_dirs = get_effective_ignored_dirs(&settings);
            let search_index = if let Some(ref folder) = app_config.notes_folder {
                if let Ok(index_path) = get_search_index_path(app.handle()) {
                    SearchIndex::new(&index_path).ok().inspect(|idx| {
                        let _ = idx.rebuild_index(&PathBuf::from(folder), &ignored_dirs);
                    })
                } else {
                    None
                }
            } else {
                None
            };

            let state = AppState {
                app_config: RwLock::new(app_config),
                settings: RwLock::new(settings),
                notes_cache: RwLock::new(HashMap::new()),
                file_watcher: Mutex::new(None),
                search_index: Mutex::new(search_index),
                semantic: semantic::Semantic::default(),
                debounce_map: Arc::new(Mutex::new(HashMap::new())),
            };
            app.manage(state);
            semantic::warm(app.handle());
            app.manage(agent::AgentState::default());
            app.manage(agent::mcp::McpState::default());
            agent::mcp::start(app.handle());

            // Add notes folder to asset protocol scope so images can be served
            if let Some(ref folder) = app.state::<AppState>().app_config.read().expect("app_config read lock").notes_folder.clone() {
                let _ = app.asset_protocol_scope().allow_directory(folder, true);
            }

            // Handle CLI args on first launch; determine whether to show the main window.
            // When a standalone preview is opened (file outside the notes folder) and the
            // notes folder is already configured, the main window is closed so users only
            // see the preview. When no notes folder is configured yet, the main window is
            // always shown so new users can complete onboarding via the FolderPicker.
            let args: Vec<String> = std::env::args().collect();
            let opened_preview = if args.len() > 1 {
                let cwd = std::env::current_dir()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .into_owned();
                handle_cli_args(app.handle(), &args, &cwd)
            } else {
                false
            };

            if let Some(main_window) = app.get_webview_window("main") {
                let has_notes_folder = app
                    .state::<AppState>()
                    .app_config
                    .read()
                    .expect("app_config read lock")
                    .notes_folder
                    .is_some();

                if opened_preview && has_notes_folder {
                    // Existing user: notes folder is configured and a standalone preview
                    // was opened. Close the hidden main window so only the preview is visible.
                    let _ = main_window.hide();
                } else {
                    // Show the main window when:
                    // - No standalone preview was opened (normal launch), OR
                    // - No notes folder is configured yet (new user needs FolderPicker
                    //   for onboarding, even if a preview is also showing).
                    let _ = main_window.show();
                }
            }

            Ok(())
        })
        .on_window_event(|window, event| {
            // Handle drag-and-drop of .md files onto any window
            if let tauri::WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) = event {
                let app = window.app_handle();
                for path in paths {
                    if is_markdown_extension(path)
                        && path.is_file()
                        && !try_select_in_notes_folder(app, path)
                    {
                        let _ = create_preview_window(app, &path.to_string_lossy(), None);
                    }
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_notes_folder,
            set_notes_folder,
            list_notes,
            read_note,
            save_note,
            delete_note,
            create_note,
            list_folders,
            create_folder,
            delete_folder,
            rename_folder,
            move_note,
            move_folder,
            get_settings,
            update_settings,
            update_git_enabled,
            preview_note_name,
            write_file,
            search_notes,
            semantic::semantic_search,
            semantic::resolve_note_references,
            start_file_watcher,
            rebuild_search_index,
            get_default_ignored_patterns,
            copy_to_clipboard,
            copy_image_to_assets,
            save_clipboard_image,
            open_folder_dialog,
            open_in_file_manager,
            open_url_safe,
            git_is_available,
            git_get_status,
            git_init_repo,
            git_commit,
            git_push,
            git_fetch,
            git_pull,
            git_add_remote,
            git_set_remote_url,
            git_remove_remote,
            git_push_with_upstream,
            agent::agent_status,
            agent::computer_permissions::agent_computer_permissions,
            agent::agent_list_models,
            agent::codex::agent_prepare_reply,
            agent::agent_start_run,
            agent::omlx::agent_local_research_models,
            agent::pi::agent_pi_research_available,
            agent::scope::agent_workspace_profile,
            agent::scope::agent_set_workspace_profile,
            agent::agent_steer_run,
            agent::agent_cancel_run,
            agent::agent_tool_respond,
            agent::subagents::agent_stop_subagent,
            agent::subagents::agent_stop_all_subagents,
            agent::subagents::agent_drain_subagents,
            agent::subagents::agent_cleanup_subagents,
            agent::agent_research_brief_default,
            agent::profile::agent_profile,
            agent::hypotheses::agent_hypotheses,
            agent::capture::agent_capture_source,
            agent::conversations::ideas::agent_ideas,
            agent::profile::agent_set_profile,
            agent::skills::agent_list_skills,
            agent::skills::agent_install_skill,
            agent::skills::agent_remove_skill,
            agent::skills::agent_set_skill_enabled,
            agent::skills::agent_find_skills,
            agent::skills::agent_read_skills,
            agent::skills_sh::agent_browse_skills,
            agent::mcp::mcp_list_servers,
            agent::mcp::mcp_redirect_uri,
            agent::mcp::mcp_add_server,
            agent::mcp::mcp_add_local_server,
            agent::mcp::mcp_load_config,
            agent::mcp::mcp_add_found_server,
            agent::mcp::mcp_reveal_config,
            agent::mcp::mcp_update_server,
            agent::mcp::mcp_remove_server,
            agent::mcp::mcp_set_server_enabled,
            agent::mcp::mcp_connect_server,
            agent::mcp::mcp_authorize_server,
            agent::mcp::mcp_cancel_authorize,
            agent::mcp::mcp_sign_out_server,
            agent::mcp::mcp_set_tool_policy,
            agent::mcp::mcp_set_server_hint,
            agent::mcp::mcp_read,
            agent::projects::projects_list,
            agent::projects::projects_create,
            agent::projects::projects_rename,
            agent::projects::projects_remove,
            agent::projects::projects_add_folder,
            agent::projects::projects_remove_folder,
            agent::projects::projects_folder_contents,
            agent::projects::projects_search,
            agent::projects::projects_read_file,
            agent::projects::projects_open_file,
            agent::projects::projects_create_note,
            agent::projects::projects_add_files,
            agent::conversations::agent_list_conversations,
            agent::conversations::agent_note_memory,
            agent::conversations::agent_forget_memory,
            agent::conversations::agent_observe_wording,
            agent::conversations::agent_record_trace_memory,
            agent::conversations::agent_begin_conversation,
            agent::conversations::agent_return_thought,
            agent::conversations::agent_load_conversation,
            agent::conversations::agent_save_conversation,
            agent::codex::account::chatgpt_sign_in,
            agent::codex::account::chatgpt_cancel_sign_in,
            agent::codex::account::chatgpt_sign_out,
            agent::codex::account::chatgpt_ack_plan_notice,
            agent::codex::decisions::agent_classify_inline,
            agent::codex::decisions::agent_review_writing,
            agent::codex::meeting::agent_read_meeting,
            agent::antigravity::antigravity_status,
            agent::antigravity::antigravity_install,
            agent::antigravity::antigravity_sign_in,
            agent::antigravity::antigravity_sign_in_complete,
            agent::antigravity::antigravity_sign_in_cancel,
            agent::antigravity::antigravity_shutdown,
            agent::engineroom::auth::engineroom_status,
            agent::engineroom::auth::engineroom_sign_in,
            agent::engineroom::auth::engineroom_sign_up_start,
            agent::engineroom::auth::engineroom_sign_up_verify,
            agent::engineroom::auth::engineroom_sign_out,
            agent::lens::lens_label,
            agent::lens::lens_roles,
            agent::lens_feedback::lens_feedback_record,
            agent::lens_feedback::lens_feedback_verdicts,
            agent::lens_feedback::lens_feedback_labels,
            agent::lens_model::lens_model_status,
            agent::lens_model::lens_model_install,
            agent::lens_model::lens_model_remove,
            agent::evidence::evidence_check,
            agent::evidence::install::evidence_model_status,
            agent::evidence::install::evidence_model_install,
            agent::evidence::install::evidence_model_remove,
            read_file_direct,
            save_file_direct,
            import_file_to_folder,
            open_file_preview,
            open_markdown_link,
            install_cli,
            uninstall_cli,
            get_cli_status,
            set_title_bar_theme,
            restart_app,
            speech::speech_voices,
            speech::speech_render,
            speech::speech_stop,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    // Use .run() callback to handle macOS "Open With" file events
    // RunEvent::Opened is macOS-only in Tauri v2
    app.run(|_app_handle, _event| {
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Opened { urls } = _event {
            for url in urls {
                if let Ok(path) = url.to_file_path() {
                    if is_markdown_extension(&path)
                        && path.is_file()
                        && !try_select_in_notes_folder(_app_handle, &path)
                    {
                        let _ = create_preview_window(_app_handle, &path.to_string_lossy(), None);
                    }
                }
            }
        }
    });
}

#[cfg(target_os = "windows")]
mod windows_title_bar {
    use tauri::WebviewWindow;

    #[allow(non_snake_case)]
    mod dwm {
        pub const DWMWA_USE_IMMERSIVE_DARK_MODE: u32 = 20;
        pub const DWMWA_CAPTION_COLOR: u32 = 35;
        pub const DWMWA_BORDER_COLOR: u32 = 34;

        extern "system" {
            pub fn DwmSetWindowAttribute(
                hwnd: isize,
                attr: u32,
                value: *const std::ffi::c_void,
                size: u32,
            ) -> i32;
        }
    }

    pub fn apply_title_bar_theme(window: &WebviewWindow, is_dark: bool, rgb: (u8, u8, u8)) {
        let Ok(hwnd) = window.hwnd() else {
            return;
        };
        let hwnd = hwnd.0 as isize;

        // Windows COLORREF is little-endian 0x00BBGGRR
        let (r, g, b) = rgb;
        let caption_color: u32 =
            ((b as u32) << 16) | ((g as u32) << 8) | (r as u32);

        unsafe {
            let set_attr = |attr: u32, value: *const std::ffi::c_void, size: u32| {
                let _ = dwm::DwmSetWindowAttribute(hwnd, attr, value, size);
            };

            let dark_mode: i32 = if is_dark { 1 } else { 0 };
            set_attr(
                dwm::DWMWA_USE_IMMERSIVE_DARK_MODE,
                &dark_mode as *const _ as *const std::ffi::c_void,
                std::mem::size_of::<i32>() as u32,
            );
            set_attr(
                dwm::DWMWA_CAPTION_COLOR,
                &caption_color as *const _ as *const std::ffi::c_void,
                std::mem::size_of::<u32>() as u32,
            );
            set_attr(
                dwm::DWMWA_BORDER_COLOR,
                &caption_color as *const _ as *const std::ffi::c_void,
                std::mem::size_of::<u32>() as u32,
            );
        }
    }
}

#[tauri::command]
fn set_title_bar_theme(
    app: AppHandle,
    is_dark: bool,
    r: u8,
    g: u8,
    b: u8,
) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        for (label, window) in app.webview_windows() {
            if label == "main" || label.starts_with("preview-") {
                windows_title_bar::apply_title_bar_theme(&window, is_dark, (r, g, b));
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (app, is_dark, r, g, b);
    }
    Ok(())
}

#[tauri::command]
fn restart_app(app: AppHandle) {
    app.request_restart();
}

#[cfg(test)]
mod search_fusion_tests {
    use super::*;

    fn keyword(id: &str, preview: &str) -> SearchResult {
        SearchResult { id: id.into(), title: id.into(), preview: preview.into(), modified: 0, score: 9.0 }
    }

    fn passage(id: &str, snippet: &str) -> semantic::SemanticMatch {
        semantic::SemanticMatch {
            doc_id: id.into(),
            source: semantic::Source::Note,
            project_name: None,
            folder_label: None,
            title: format!("{id} title"),
            section: None,
            start_line: 4,
            end_line: 9,
            snippet: snippet.into(),
            anchor: String::new(),
            modified: 7,
            score: 0.4,
        }
    }

    #[test]
    fn a_note_both_searches_find_ranks_first_and_shows_its_passage() {
        let fused = fuse_search_results(
            vec![keyword("words-only", "first line"), keyword("both", "opening")],
            vec![passage("both", "the passage that matched"), passage("meaning-only", "a paraphrase"), passage("both", "a second passage")],
        );
        let ids: Vec<&str> = fused.iter().map(|result| result.id.as_str()).collect();
        assert_eq!(ids, ["both", "words-only", "meaning-only"]);
        assert_eq!(fused[0].preview, "the passage that matched");
        assert_eq!(fused[1].preview, "first line", "a keyword-only match keeps its preview");
        assert_eq!((fused[2].title.as_str(), fused[2].modified), ("meaning-only title", 7));
    }

    #[test]
    fn fused_results_stop_at_the_limit() {
        let keyword: Vec<SearchResult> = (0..15).map(|n| keyword(&format!("k{n}"), "")).collect();
        let passages: Vec<semantic::SemanticMatch> = (0..15).map(|n| passage(&format!("s{n}"), "")).collect();
        assert_eq!(fuse_search_results(keyword, passages).len(), SEARCH_RESULT_LIMIT);
    }
}

#[cfg(test)]
mod save_tests {
    use super::*;
    use sha2::{Digest, Sha256};

    #[test]
    fn saving_a_hypothesis_keeps_its_record_id_without_pinning_other_notes() {
        let stem = format!("hypothesis-{}", uuid::Uuid::new_v4());
        let id = format!("Hypotheses/{stem}");
        let title = extract_title("# Hypothesis: Demand rises\n\nMy review");
        assert_eq!(note_filename(Some(&id), &title), stem);
        for other in [&stem[..], "Hypotheses/hypothesis-ideas", "Hypotheses/Notes"] {
            assert_eq!(note_filename(Some(other), &title), sanitize_filename(&title));
        }
    }

    #[tokio::test]
    async fn checked_write_preserves_conflicts_and_allows_matching_or_missing_bases() {
        let dir = std::env::temp_dir().join(format!("scratch-save-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).await.unwrap();
        let path = dir.join("note.md");
        fs::write(&path, "base").await.unwrap();
        let hash = format!("{:x}", Sha256::digest(b"base"));
        assert!(checked_write(&path, &path, "ours", Some(&hash)).await.unwrap().is_none());
        assert_eq!(fs::read_to_string(&path).await.unwrap(), "ours");

        fs::write(&path, "outside edit").await.unwrap();
        let conflict = checked_write(&path, &path, "stale edit", Some(&hash)).await.unwrap().unwrap();
        assert_eq!(conflict.content, "outside edit");
        assert_eq!(fs::read_to_string(&path).await.unwrap(), "outside edit");

        fs::remove_file(&path).await.unwrap();
        assert!(checked_write(&path, &path, "restored", Some(&hash)).await.unwrap().is_none());
        assert_eq!(fs::read_to_string(&path).await.unwrap(), "restored");

        let renamed = dir.join("renamed.md");
        assert!(checked_write(&path, &renamed, "rename", Some(&hash)).await.unwrap().is_some());
        assert!(!renamed.exists());
        fs::remove_dir_all(&dir).await.unwrap();
    }

    #[test]
    fn theme_settings_deserializes_legacy_and_mix_and_match_presets() {
        let legacy: ThemeSettings = serde_json::from_str(r#"{"mode":"system"}"#).unwrap();
        assert_eq!(legacy.mode, "system");
        assert_eq!(legacy.light_theme, None);
        assert_eq!(legacy.dark_theme, None);

        let mixed = ThemeSettings {
            mode: "system".to_string(),
            light_theme: Some("alucard".to_string()),
            dark_theme: Some("catppuccin-mocha".to_string()),
            custom_light_colors: None,
            custom_dark_colors: None,
        };
        let json = serde_json::to_string(&mixed).unwrap();
        assert!(json.contains(r#""lightTheme":"alucard""#));
        assert!(json.contains(r#""darkTheme":"catppuccin-mocha""#));
        let round_trip: ThemeSettings = serde_json::from_str(&json).unwrap();
        assert_eq!(round_trip.light_theme.as_deref(), Some("alucard"));
        assert_eq!(round_trip.dark_theme.as_deref(), Some("catppuccin-mocha"));
    }

    #[test]
    fn resolves_markdown_links_from_absolute_file_url_relative_and_subfolders() {
        let root = std::env::temp_dir().join(format!("scratch-links-{}", uuid::Uuid::new_v4()));
        let notes_dir = root.join("notes");
        let work_notes_dir = root.join("Work Notes").join("2026-12-01");
        let repo_docs_dir = root.join("repo").join("docs").join("architecture");
        std::fs::create_dir_all(&notes_dir).unwrap();
        std::fs::create_dir_all(&work_notes_dir).unwrap();
        std::fs::create_dir_all(&repo_docs_dir).unwrap();

        let current_note = notes_dir.join("current.md");
        let sibling_note = notes_dir.join("sibling.md");
        let work_note = work_notes_dir.join("metadata-cdui-integration-plan.md");
        let repo_doc = repo_docs_dir.join("module-federation.md");
        let non_markdown = root.join("repo").join("webpack.common.js");

        std::fs::write(&current_note, "# Current").unwrap();
        std::fs::write(&sibling_note, "# Sibling").unwrap();
        std::fs::write(&work_note, "# Plan").unwrap();
        std::fs::write(&repo_doc, "# Module Federation").unwrap();
        std::fs::write(&non_markdown, "module.exports = {};").unwrap();

        let canonical_work = work_note.canonicalize().unwrap();
        let canonical_sibling = sibling_note.canonicalize().unwrap();
        let canonical_repo_doc = repo_doc.canonicalize().unwrap();
        let project_roots = vec![
            root.join("Work Notes").canonicalize().unwrap(),
            root.join("repo").canonicalize().unwrap(),
        ];
        let ignored: Vec<String> = vec![];

        // 1. file:// URL with percent-encoded space and #fragment
        let file_url = format!(
            "{}#phase-1",
            url::Url::from_file_path(&canonical_work).unwrap()
        );
        assert_eq!(
            resolve_markdown_link_in_roots(
                &file_url,
                Some(&current_note),
                Some(&notes_dir),
                &project_roots,
                Some(&root),
                &ignored,
            )
            .unwrap(),
            canonical_work
        );

        // 2. Absolute path with :line suffix
        let abs_with_line = format!("{}:42", canonical_work.to_string_lossy());
        assert_eq!(
            resolve_markdown_link_in_roots(
                &abs_with_line,
                Some(&current_note),
                Some(&notes_dir),
                &project_roots,
                Some(&root),
                &ignored,
            )
            .unwrap(),
            canonical_work
        );

        // 3. Home-relative ~/ path
        assert_eq!(
            resolve_markdown_link_in_roots(
                "~/Work%20Notes/2026-12-01/metadata-cdui-integration-plan.md",
                Some(&current_note),
                Some(&notes_dir),
                &project_roots,
                Some(&root),
                &ignored,
            )
            .unwrap(),
            canonical_work
        );

        // 4. Sibling relative path (with and without .md)
        assert_eq!(
            resolve_markdown_link_in_roots(
                "./sibling.md",
                Some(&current_note),
                Some(&notes_dir),
                &project_roots,
                Some(&root),
                &ignored,
            )
            .unwrap(),
            canonical_sibling
        );
        assert_eq!(
            resolve_markdown_link_in_roots(
                "./sibling",
                Some(&current_note),
                Some(&notes_dir),
                &project_roots,
                Some(&root),
                &ignored,
            )
            .unwrap(),
            canonical_sibling
        );

        // 5. Bare filename found inside a date subfolder of a linked project
        assert_eq!(
            resolve_markdown_link_in_roots(
                "metadata-cdui-integration-plan.md",
                Some(&current_note),
                Some(&notes_dir),
                &project_roots,
                Some(&root),
                &ignored,
            )
            .unwrap(),
            canonical_work
        );

        // 6. Relative path resolved against a linked project root
        assert_eq!(
            resolve_markdown_link_in_roots(
                "docs/architecture/module-federation.md",
                Some(&current_note),
                Some(&notes_dir),
                &project_roots,
                Some(&root),
                &ignored,
            )
            .unwrap(),
            canonical_repo_doc
        );

        // 7. Rejects non-markdown files and disallowed schemes
        let non_md_err = resolve_markdown_link_in_roots(
            &non_markdown.to_string_lossy(),
            Some(&current_note),
            Some(&notes_dir),
            &project_roots,
            Some(&root),
            &ignored,
        )
        .unwrap_err();
        assert!(non_md_err.contains(".md"), "{non_md_err}");

        assert!(resolve_markdown_link_in_roots(
            "https://example.com/plan.md",
            Some(&current_note),
            Some(&notes_dir),
            &project_roots,
            Some(&root),
            &ignored,
        )
        .is_err());

        std::fs::remove_dir_all(&root).unwrap();
    }
}
