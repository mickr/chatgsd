use super::{Store, INDEX_LOCK};
use crate::agent::{
    capture::{Source, SourceKind},
    notes_folder, projects, scope, scoped_document_path,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use tauri::AppHandle;

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Action {
    Library,
    Capture {
        source: Source,
    },
    Forget {
        id: String,
    },
    History {
        note_id: String,
    },
    Save {
        note_id: String,
        document_id: Option<String>,
        revision: usize,
        entry: Box<Entry>,
    },
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    research: Option<ResearchAssignment>,
    #[serde(skip_serializing_if = "Option::is_none")]
    parent_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    direction: Option<String>,
    created_at: String,
    intent: String,
    artifact: String,
    idea: String,
    note_hash: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    draft_source: Option<DraftSource>,
    sources: Vec<Source>,
    // Only on disk. Each value indexes an earlier revision in this owner's history.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    source_text_from: BTreeMap<String, usize>,
    report: Value,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum DraftSource {
    Document,
    Selection,
    None,
}

#[derive(Serialize, Deserialize)]
struct ResearchAssignment {
    researcher: String,
    reviewer: String,
    web: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    workers: Vec<ResearchWorker>,
}

#[derive(Serialize, Deserialize)]
struct ResearchWorker {
    model: String,
    task: String,
}

type History = BTreeMap<String, Vec<Entry>>;

fn add_capture(sources: &mut Vec<Source>, source: Source) -> Result<(), String> {
    Source::check_text_size(source.text.len())?;
    if !matches!(
        source.kind,
        SourceKind::Paste | SourceKind::Url | SourceKind::Pdf
    ) || source.text.trim().is_empty()
    {
        return Err("Choose a captured excerpt, public page or PDF.".into());
    }
    sources.retain(|s| s.id != source.id);
    sources.insert(0, source);
    Ok(())
}

fn append(entries: &mut Vec<Entry>, revision: usize, mut entry: Entry) -> Result<(), String> {
    if entries.last().is_some_and(|item| item.id == entry.id) {
        return Ok(());
    }
    if entries.len() != revision {
        return Err("Another window saved a newer design. Reopen Ideas before saving.".into());
    }
    if entry
        .parent_id
        .as_ref()
        .is_some_and(|id| !entries.iter().any(|item| &item.id == id))
    {
        return Err("The earlier draft is unavailable. Reopen Ideas.".into());
    }
    if !entry.source_text_from.is_empty() {
        return Err("Save the source text with the design.".into());
    }
    // Bound the report and metadata separately from the captured bodies.
    let mut bodies = Vec::with_capacity(entry.sources.len());
    let mut ids = BTreeSet::new();
    for source in &mut entry.sources {
        Source::check_text_size(source.text.len())?;
        if source.text.is_empty() || !ids.insert(&source.id) {
            return Err("A source is empty or duplicated. Reopen Ideas.".into());
        }
        bodies.push(std::mem::take(&mut source.text));
    }
    if entry.idea.trim().is_empty()
        || entry.report["markdown"]
            .as_str()
            .is_none_or(|s| s.trim().is_empty())
        || serde_json::to_vec(&entry).map_err(|e| e.to_string())?.len() > 2_000_000
    {
        return Err("The design is empty or too large to save.".into());
    }
    for (source, body) in entry.sources.iter_mut().zip(bodies) {
        // Old truncated captures can share their ID with a complete recapture.
        let original = entries.iter().position(|prior| {
            prior
                .sources
                .iter()
                .any(|s| s.id == source.id && s.text == body)
        });
        if let Some(index) = original {
            entry.source_text_from.insert(source.id.clone(), index);
        } else {
            source.text = body;
        }
    }
    entries.push(entry);
    Ok(())
}

fn restore_sources(entries: &mut [Entry]) -> Result<(), String> {
    for index in 0..entries.len() {
        let (earlier, current) = entries.split_at_mut(index);
        let entry = &mut current[0];
        for (id, revision) in std::mem::take(&mut entry.source_text_from) {
            let original = earlier
                .get(revision)
                .and_then(|row| {
                    row.sources
                        .iter()
                        .find(|s| s.id == id && !s.text.is_empty())
                })
                .ok_or("The saved design references missing source text.")?;
            let source = entry
                .sources
                .iter_mut()
                .find(|s| s.id == id && s.text.is_empty())
                .ok_or("The saved design has an invalid source reference.")?;
            source.text.clone_from(&original.text);
        }
    }
    Ok(())
}

// Workspace notes keep their rename-aware IDs. A project link and a direct
// open of the same file both resolve to its canonical path. A reused project
// label must never attach a different file to the old research.
fn history_id<'a>(root: &Path, note_id: &'a str, path: &'a Path) -> Result<&'a str, String> {
    let external = note_id.starts_with(projects::ID_PREFIX) || Path::new(note_id).is_absolute();
    if !external {
        scope::check_document(root, path)?;
    }
    if !path.is_file() {
        return Err("Save the document before opening Ideas or Research.".into());
    }
    if external {
        path.to_str().ok_or_else(|| "Couldn’t read the document path.".into())
    } else {
        Ok(note_id)
    }
}

#[tauri::command]
pub async fn agent_ideas(
    app: AppHandle,
    scope_token: String,
    action: Action,
) -> Result<Value, String> {
    let root = notes_folder(&app).await?;
    let (owner, profile) = scope::idea_owner(&app, &root, &scope_token)?;
    let mut store = Store::open(&app, &root).await?;
    let check = store.current_partition;
    let check_app = app.clone();
    let check_root = root.clone();
    store.current_partition = Box::new(move || {
        scope::idea_owner(&check_app, &check_root, &scope_token)?;
        check()
    });
    match action {
        Action::Library | Action::Capture { .. } | Action::Forget { .. } => {
            let _lock = INDEX_LOCK.lock().await;
            store.check_scope()?;
            let path = store.dir.join(format!("sources-{owner}.json"));
            let mut sources: Vec<Source> = store.read(&path).await?.unwrap_or_default();
            match action {
                Action::Capture { source } => {
                    add_capture(&mut sources, source)?;
                    store.write(&path, &sources).await?;
                }
                Action::Forget { id } => {
                    sources.retain(|s| s.id != id);
                    store.write(&path, &sources).await?;
                }
                _ => {}
            }
            serde_json::to_value(sources).map_err(|e| e.to_string())
        }
        Action::History { ref note_id } | Action::Save { ref note_id, .. } => {
            // A draft can paraphrase earlier reads even when it no longer cites them.
            let owner = format!("{owner}-{}-{}", profile.projects, profile.mcp);
            let path = scoped_document_path(&app, &root, note_id, &profile).await?;
            let note_id = history_id(&root, note_id, &path)?;
            let _lock = INDEX_LOCK.lock().await;
            store.check_scope()?;
            let mut index = store.index().await?;
            let existing = index.document_for(note_id);
            if let Action::Save {
                ref document_id, ..
            } = action
            {
                if existing.is_none() || document_id.as_deref() != existing {
                    return Err("The note changed. Reopen Ideas before saving.".into());
                }
            }
            let document = match existing {
                Some(id) => id.to_owned(),
                None => {
                    let id = index.ensure_document(note_id);
                    store.write(&store.index_path(), &index).await?;
                    id
                }
            };
            let path = store.session_file(&document, ".ideas")?;
            let mut history: History = store.read(&path).await?.unwrap_or_default();
            if let Action::Save {
                revision, entry, ..
            } = action
            {
                append(history.entry(owner.clone()).or_default(), revision, *entry)?;
                store.write(&path, &history).await?;
            }
            let mut entries = history.remove(&owner).unwrap_or_default();
            restore_sources(&mut entries)?;
            Ok(serde_json::json!({"documentId": document, "entries": entries}))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn history_follows_the_file_across_project_and_direct_opens() {
        let base = std::env::temp_dir().join(format!("chatgsd-ideas-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&base).unwrap();
        let base = base.canonicalize().unwrap();
        let root = base.join("notes");
        let first = base.join("one/README.md");
        let second = base.join("two/README.md");
        for file in [&root.join("README.md"), &first, &second] {
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, "# Draft").unwrap();
        }
        let project = "project:Handbook/docs/README";
        let mut index = super::super::Index::default();
        let note = history_id(&root, "README", &root.join("README.md")).unwrap().to_owned();
        assert_eq!(note, "README");
        let original = index.ensure_document(&note);
        let linked = index.ensure_document(history_id(&root, project, &first).unwrap());
        let direct = history_id(&root, first.to_str().unwrap(), &first).unwrap();
        assert_ne!(original, linked);
        assert_eq!(index.document_for(direct), Some(linked.as_str()));
        // The project name can change or the same label can point to a new folder.
        assert_eq!(history_id(&root, "project:New/docs/README", &first).unwrap(), direct);
        assert_ne!(index.ensure_document(history_id(&root, project, &second).unwrap()), linked);
        assert!(history_id(&root, "README", &first).is_err());
        assert!(history_id(&root, "missing", &root.join("missing.md")).is_err());
        std::fs::remove_dir_all(base).unwrap();
    }

    fn entry(id: &str) -> Entry {
        Entry {
            id: id.into(),
            parent_id: None,
            direction: None,
            created_at: "2026-12-12".into(),
            intent: "develop".into(),
            research: None,
            artifact: "design".into(),
            idea: "A testable idea".into(),
            note_hash: "source".into(),
            draft_source: None,
            report: serde_json::json!({"markdown":"A draft"}),
            sources: vec![],
            source_text_from: BTreeMap::new(),
        }
    }

    #[test]
    fn research_history_roundtrips_single_and_swarm_assignments() {
        let mut saved = serde_json::json!({
            "researcher": "omlx:writer", "reviewer": "omlx:critic", "web": false
        });
        let single: ResearchAssignment = serde_json::from_value(saved.clone()).unwrap();
        assert!(single.workers.is_empty());
        assert_eq!(serde_json::to_value(single).unwrap(), saved);

        saved["workers"] = serde_json::json!([
            {"model":"pi-omlx:reader", "task":"Find primary sources"},
            {"model":"omlx:reader", "task":"Look for counterexamples"}
        ]);
        let mut run = entry("swarm");
        run.research = Some(serde_json::from_value(saved.clone()).unwrap());
        run.report["workers"] = serde_json::json!([{"searches":1}, {"failed":true}]);
        let mut history = Vec::new();
        append(&mut history, 0, run).unwrap();
        let restored: Vec<Entry> =
            serde_json::from_slice(&serde_json::to_vec(&history).unwrap()).unwrap();
        assert_eq!(serde_json::to_value(&restored[0].research).unwrap(), saved);
        assert_eq!(restored[0].report["workers"][0]["searches"], 1);
        assert_eq!(restored[0].report["workers"][1]["failed"], true);
    }

    #[test]
    fn large_recaptures_preserve_old_excerpts_and_only_store_the_full_body_once_per_history() {
        let mut source = Source {
            id: "stable".into(),
            kind: SourceKind::Paste,
            title: "Imported".into(),
            text: "A truncated excerpt".into(),
            origin: None,
            captured_at: "2026-12-12".into(),
            truncated: true,
            start_line: None,
            end_line: None,
        };
        let mut legacy = entry("legacy");
        legacy.sources.push(source.clone());
        let mut entries = vec![legacy];
        let mut shelf = vec![source.clone()];
        source.truncated = false;
        source.text.push_str(&" page".repeat(400_000));
        source.text.push_str(" 📝 final correction");
        add_capture(&mut shelf, source).unwrap();
        assert_eq!(shelf.len(), 1);
        for revision in 1..=3 {
            let name = format!("revision {revision}");
            let mut next = entry(&name);
            next.sources = shelf.clone();
            next.sources[0].title = name;
            append(&mut entries, revision, next).unwrap();
        }
        let saved = serde_json::to_string(&entries).unwrap();
        assert_eq!(saved.matches("final correction").count(), 1);
        let mut reopened: Vec<Entry> = serde_json::from_str(&saved).unwrap();
        restore_sources(&mut reopened).unwrap();
        assert!(reopened[0].sources[0].truncated);
        assert_eq!(reopened[0].sources[0].text, "A truncated excerpt");
        for row in &reopened[1..] {
            assert!(row.source_text_from.is_empty());
            assert_eq!(row.sources[0].text, shelf[0].text);
            assert_eq!(row.sources[0].title, row.id);
            assert!(!row.sources[0].truncated);
        }
    }

    #[test]
    fn only_the_store_can_link_source_bodies_and_missing_references_fail_closed() {
        let mut injected = entry("untrusted");
        injected.source_text_from.insert("other".into(), 0);
        assert!(append(&mut Vec::new(), 0, injected).is_err());
        let mut broken = entry("missing");
        broken.source_text_from.insert("missing".into(), 0);
        assert!(restore_sources(&mut [broken]).is_err());
        let mut oversized = entry("oversized");
        oversized.report["markdown"] = Value::String("a".repeat(2_000_001));
        assert!(append(&mut Vec::new(), 0, oversized).is_err());
    }

    #[test]
    fn retrying_a_save_preserves_history_and_a_concurrent_revision_cannot_clobber_it() {
        let mut entries = Vec::new();
        append(&mut entries, 0, entry("first")).unwrap();
        append(&mut entries, 0, entry("first")).unwrap();
        assert!(append(&mut entries, 0, entry("stale")).is_err());
        let mut orphan = entry("orphan");
        orphan.parent_id = Some("unavailable".into());
        assert!(append(&mut entries, 1, orphan).is_err());
        append(&mut entries, 1, entry("revised")).unwrap();
        assert_eq!(
            entries.iter().map(|item| &item.id).collect::<Vec<_>>(),
            ["first", "revised"]
        );
    }
}
