//! The writer's verdicts on the reading lens's role marks, appended to
//! `{APP_DATA}/agent/lens/feedback.jsonl` for the filter's training script
//! (`evals/reading-lens/distil/roles_filter.py`, which reads these field
//! names). The file holds the writer's sentences: it is readable by this user
//! only, never synced, and never sent to the frontend whole. The frontend gets
//! the latest verdict on each line.
use super::lens_filter;
use chrono::{SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use tauri::Manager;

const FILE: &str = "feedback.jsonl";
/// Longer than any line the writer could mean to rate, short enough to keep the file small.
const MAX_SENTENCE_CHARS: usize = 4_000;
/// The lens reads notes of at most 150 sentences, so no rating covers more.
const MAX_MARKED_LINES: usize = 150;
const RUNS: u8 = 3;

static LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// A role the lens's vote can settle on.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ModelRole {
    Main,
    Cornerstone,
    KeyFact,
}

/// A role drawn on a line: the lens's, or one the writer picked.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DrawnRole {
    Main,
    Cornerstone,
    KeyFact,
    Picked,
}

/// What the lens made of a line when the writer rated it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct LensView {
    /// What the lens drew after the filter, `None` when it drew nothing.
    pub role: Option<ModelRole>,
    /// What the three runs settled on.
    pub voted: Option<ModelRole>,
    pub agreeing: u8,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct MarkedLine {
    pub sentence: String,
    pub place: usize,
    pub role: DrawnRole,
}

/// One verdict. `wanted: None` withdraws an earlier one.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Entry {
    /// A thumb on one line.
    Line {
        note: String,
        sentence: String,
        place: usize,
        size: usize,
        listed: bool,
        /// `None` when the lens had no role results for the note.
        lens: Option<LensView>,
        wanted: Option<bool>,
    },
    /// A thumb on everything drawn on the note at that moment.
    Generation {
        note: String,
        size: usize,
        listed: bool,
        marked: Vec<MarkedLine>,
        wanted: Option<bool>,
    },
}

/// An entry as the file keeps it: when, from which build, under which filter weights.
#[derive(Serialize)]
struct Stamped<'a> {
    #[serde(flatten)]
    entry: &'a Entry,
    at: String,
    app: &'a str,
    filter: &'a str,
}

/// Just enough of an entry to know a line's verdict.
#[derive(Deserialize)]
struct Verdict {
    kind: String,
    sentence: String,
    wanted: Option<bool>,
}

fn check_line(sentence: &str, place: usize, size: usize) -> Result<(), String> {
    if sentence.chars().count() > MAX_SENTENCE_CHARS {
        return Err(format!("That line is too long to rate (over {MAX_SENTENCE_CHARS} characters)."));
    }
    if place >= size {
        return Err("That line isn't in the note any more.".to_owned());
    }
    Ok(())
}

impl Entry {
    fn checked(self) -> Result<Self, String> {
        match &self {
            Entry::Line { sentence, place, size, lens, .. } => {
                check_line(sentence, *place, *size)?;
                if lens.as_ref().is_some_and(|lens| lens.agreeing > RUNS) {
                    return Err(format!("At most {RUNS} runs can agree on a line."));
                }
            }
            Entry::Generation { size, marked, .. } => {
                if marked.len() > MAX_MARKED_LINES {
                    return Err(format!("A note's marks can cover at most {MAX_MARKED_LINES} lines."));
                }
                for line in marked {
                    check_line(&line.sentence, line.place, *size)?;
                }
            }
        }
        Ok(self)
    }
}

fn path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?
        .join("agent")
        .join("lens")
        .join(FILE))
}

fn stamped(entry: &Entry, at: chrono::DateTime<Utc>) -> Result<String, String> {
    serde_json::to_string(&Stamped {
        entry,
        at: at.to_rfc3339_opts(SecondsFormat::Secs, true),
        app: env!("CARGO_PKG_VERSION"),
        filter: lens_filter::version(),
    })
    .map_err(|error| error.to_string())
}

/// Appends one line to the file, created readable by this user only.
async fn append(path: &Path, line: &str) -> Result<(), String> {
    let failed = |error: std::io::Error| format!("Couldn't save your rating: {error}");
    let _guard = LOCK.lock().await;
    if let Some(parent) = path.parent() {
        tokio::fs::create_dir_all(parent).await.map_err(failed)?;
    }
    let mut options = tokio::fs::OpenOptions::new();
    options.append(true).create(true);
    #[cfg(unix)]
    options.mode(0o600);
    let mut file = options.open(path).await.map_err(failed)?;
    tokio::io::AsyncWriteExt::write_all(&mut file, format!("{line}\n").as_bytes()).await.map_err(failed)?;
    tokio::io::AsyncWriteExt::flush(&mut file).await.map_err(failed)
}

async fn record_in(path: &Path, entry: Entry, at: chrono::DateTime<Utc>) -> Result<(), String> {
    let entry = entry.checked()?;
    append(path, &stamped(&entry, at)?).await
}

/// The latest verdict on each line, by its exact text, across every note: a
/// later withdrawal removes it, and a line that can't be read is skipped.
async fn verdicts_in(path: &Path) -> Result<HashMap<String, bool>, String> {
    let text = {
        let _guard = LOCK.lock().await;
        match tokio::fs::read_to_string(path).await {
            Ok(text) => text,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(HashMap::new()),
            Err(error) => return Err(format!("Couldn't read your ratings: {error}")),
        }
    };
    let mut verdicts = HashMap::new();
    for verdict in text.lines().filter_map(|line| serde_json::from_str::<Verdict>(line).ok()) {
        if verdict.kind != "line" {
            continue;
        }
        match verdict.wanted {
            Some(wanted) => verdicts.insert(verdict.sentence, wanted),
            None => verdicts.remove(&verdict.sentence),
        };
    }
    Ok(verdicts)
}

#[tauri::command]
pub async fn lens_feedback_record(app: tauri::AppHandle, entry: Entry) -> Result<(), String> {
    record_in(&path(&app)?, entry, Utc::now()).await
}

#[tauri::command]
pub async fn lens_feedback_verdicts(app: tauri::AppHandle) -> Result<HashMap<String, bool>, String> {
    verdicts_in(&path(&app)?).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;
    use serde_json::{json, Value};

    struct Folder(PathBuf);
    impl Folder {
        fn new() -> Self {
            Self(std::env::temp_dir().join(format!("chatgsd-lens-feedback-{}", uuid::Uuid::new_v4())))
        }
        fn file(&self) -> PathBuf {
            self.0.join("agent").join("lens").join(FILE)
        }
    }
    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn at() -> chrono::DateTime<Utc> {
        Utc.with_ymd_and_hms(2026, 12, 6, 9, 30, 0).unwrap()
    }

    fn line(sentence: &str, wanted: Option<bool>) -> Entry {
        Entry::Line {
            note: "notes/kickoff.md".into(),
            sentence: sentence.into(),
            place: 2,
            size: 9,
            listed: true,
            lens: Some(LensView { role: None, voted: Some(ModelRole::KeyFact), agreeing: 2 }),
            wanted,
        }
    }

    fn written(folder: &Folder) -> Vec<Value> {
        std::fs::read_to_string(folder.file())
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect()
    }

    #[tokio::test]
    async fn a_line_is_kept_as_written_and_stamped_privately() {
        let folder = Folder::new();
        record_in(&folder.file(), line("Sam to send the quote.", Some(true)), at()).await.unwrap();

        assert_eq!(
            written(&folder),
            [json!({
                "kind": "line",
                "note": "notes/kickoff.md",
                "sentence": "Sam to send the quote.",
                "place": 2,
                "size": 9,
                "listed": true,
                "lens": { "role": null, "voted": "key_fact", "agreeing": 2 },
                "wanted": true,
                "at": "2026-12-06T09:30:00Z",
                "app": env!("CARGO_PKG_VERSION"),
                "filter": lens_filter::version(),
            })]
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(folder.file()).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
    }

    #[tokio::test]
    async fn a_generation_keeps_every_marked_line_and_no_lens_is_null() {
        let folder = Folder::new();
        let generation = Entry::Generation {
            note: "notes/kickoff.md".into(),
            size: 9,
            listed: false,
            marked: vec![
                MarkedLine { sentence: "Decision: ship it.".into(), place: 0, role: DrawnRole::Main },
                MarkedLine { sentence: "Book the room.".into(), place: 4, role: DrawnRole::Picked },
            ],
            wanted: None,
        };
        record_in(&folder.file(), generation, at()).await.unwrap();
        let unread = Entry::Line {
            note: "notes/kickoff.md".into(),
            sentence: "Book the room.".into(),
            place: 4,
            size: 9,
            listed: false,
            lens: None,
            wanted: Some(false),
        };
        record_in(&folder.file(), unread, at()).await.unwrap();

        let entries = written(&folder);
        assert_eq!(entries[0]["kind"], "generation");
        assert_eq!(
            entries[0]["marked"],
            json!([
                { "sentence": "Decision: ship it.", "place": 0, "role": "main" },
                { "sentence": "Book the room.", "place": 4, "role": "picked" },
            ])
        );
        assert_eq!(entries[0]["wanted"], Value::Null);
        assert_eq!(entries[1]["lens"], Value::Null);
        assert!(entries.iter().all(|entry| entry["at"] == "2026-12-06T09:30:00Z" && entry["filter"] == lens_filter::version()));
    }

    #[tokio::test]
    async fn the_latest_verdict_wins_a_withdrawal_removes_it_and_a_broken_line_is_skipped() {
        let folder = Folder::new();
        let file = folder.file();
        assert!(verdicts_in(&file).await.unwrap().is_empty(), "no file is no verdicts");

        record_in(&file, line("Kept.", Some(false)), at()).await.unwrap();
        record_in(&file, line("Kept.", Some(true)), at()).await.unwrap();
        record_in(&file, line("Withdrawn.", Some(true)), at()).await.unwrap();
        record_in(&file, line("Withdrawn.", None), at()).await.unwrap();
        std::fs::OpenOptions::new()
            .append(true)
            .open(&file)
            .and_then(|mut handle| std::io::Write::write_all(&mut handle, b"{\"kind\":\"line\",\"sentence\":\"Cut o\n"))
            .unwrap();
        record_in(&file, line("Turned down.", Some(false)), at()).await.unwrap();
        // A thumb on a note's marks is not a verdict on any one line.
        let generation = Entry::Generation {
            note: "notes/kickoff.md".into(),
            size: 9,
            listed: true,
            marked: vec![MarkedLine { sentence: "Turned down.".into(), place: 2, role: DrawnRole::KeyFact }],
            wanted: Some(true),
        };
        record_in(&file, generation, at()).await.unwrap();

        assert_eq!(
            verdicts_in(&file).await.unwrap(),
            HashMap::from([("Kept.".to_owned(), true), ("Turned down.".to_owned(), false)])
        );
    }

    #[tokio::test]
    async fn out_of_bounds_ratings_are_refused_and_nothing_is_written() {
        let folder = Folder::new();
        let file = folder.file();
        let long = "a".repeat(MAX_SENTENCE_CHARS + 1);
        assert!(record_in(&file, line(&long, Some(true)), at()).await.is_err());
        assert!(record_in(&file, line(&"é".repeat(MAX_SENTENCE_CHARS), Some(true)), at()).await.is_ok());

        let mut too_sure = line("Sure.", Some(true));
        if let Entry::Line { lens: Some(lens), .. } = &mut too_sure {
            lens.agreeing = RUNS + 1;
        }
        assert!(record_in(&file, too_sure, at()).await.is_err());

        let mut gone = line("Gone.", Some(true));
        if let Entry::Line { place, size, .. } = &mut gone {
            *place = *size;
        }
        assert!(record_in(&file, gone, at()).await.is_err());

        let marked = (0..=MAX_MARKED_LINES)
            .map(|place| MarkedLine { sentence: format!("Line {place}."), place, role: DrawnRole::KeyFact })
            .collect();
        let crowded = Entry::Generation { note: "n".into(), size: MAX_MARKED_LINES + 1, listed: true, marked, wanted: Some(true) };
        assert!(record_in(&file, crowded, at()).await.is_err());

        assert_eq!(written(&folder).len(), 1, "only the rating within bounds was saved");
    }

    #[test]
    fn the_frontends_entries_parse_and_unknown_roles_are_refused() {
        let line: Entry = serde_json::from_value(json!({
            "kind": "line", "note": "n", "sentence": "s", "place": 0, "size": 1, "listed": false,
            "lens": { "role": "main", "voted": "main", "agreeing": 3 }, "wanted": null,
        }))
        .unwrap();
        assert!(matches!(line, Entry::Line { wanted: None, lens: Some(LensView { role: Some(ModelRole::Main), .. }), .. }));
        assert!(serde_json::from_value::<Entry>(json!({
            "kind": "line", "note": "n", "sentence": "s", "place": 0, "size": 1, "listed": false,
            "lens": { "role": "picked", "voted": null, "agreeing": 0 }, "wanted": true,
        }))
        .is_err(), "the lens never draws a pick");
    }
}
