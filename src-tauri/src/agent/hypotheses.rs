use super::workspace;
use chrono::{Local, NaiveDate};
use serde::{Deserialize, Serialize};
use std::path::Path;
use tokio::{fs, io::AsyncWriteExt, sync::Mutex};
use uuid::Uuid;

static STORE: Mutex<()> = Mutex::const_new(());

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Hypothesis {
    id: String,
    claim: String,
    created: String,
    source_id: String,
    quote: String,
    confidence: String,
    falsifier: String,
    review_date: String,
    paused: bool,
    #[serde(skip_deserializing)]
    linked: bool,
    evidence: Vec<Evidence>,
}

#[derive(Serialize, Deserialize)]
struct Evidence {
    date: String,
    url: String,
    finding: String,
    stance: Stance,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Stance {
    Supports,
    Contradicts,
    Unresolved,
}

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
enum Action {
    List,
    Track {
        source_id: String,
        quote: String,
        claim: Option<String>,
    },
    Update {
        id: String,
        confidence: String,
        falsifier: String,
        review_date: String,
        paused: bool,
    },
    Relink {
        id: String,
        source_id: String,
        quote: String,
    },
    Evidence {
        id: String,
        #[serde(flatten)]
        entry: Evidence,
    },
}

pub(crate) fn record_id(stem: &str) -> Option<&str> {
    stem.strip_prefix("hypothesis-")
        .filter(|id| Uuid::parse_str(id).is_ok())
}

async fn linked(root: &Path, source_id: &str, quote: &str) -> bool {
    let Ok(path) = workspace::note_path(root, source_id).await else {
        return false;
    };
    let Ok(text) = fs::read_to_string(path).await else {
        return false;
    };
    !quote.trim().is_empty()
        && text
            .find(quote)
            .is_some_and(|first| text.rfind(quote) == Some(first))
}

fn markdown(record: &Hypothesis) -> Result<String, String> {
    let link = record
        .source_id
        .split('/')
        .map(urlencoding::encode)
        .collect::<Vec<_>>()
        .join("/");
    let mut data = serde_json::to_value(record).map_err(|err| err.to_string())?;
    data.as_object_mut().unwrap().remove("linked");
    let json = serde_json::to_string_pretty(&data).map_err(|err| err.to_string())?;
    let mut title = String::new();
    for character in record
        .claim
        .trim()
        .lines()
        .next()
        .unwrap_or_default()
        .chars()
    {
        if "\\[]<>*_`~".contains(character) {
            title.push('\\');
        }
        title.push(character);
    }
    Ok(format!(
        "# Hypothesis: {title}\n\n[Source note](../{link}.md)\n\n```json\n{json}\n```\n"
    ))
}

async fn load(root: &Path, directory: &Path) -> Result<Vec<Hypothesis>, String> {
    match fs::symlink_metadata(directory).await {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(err) => return Err(err.to_string()),
        Ok(meta) if !meta.is_dir() => return Err("Hypotheses must be a local directory".into()),
        _ => {}
    }
    let mut files = fs::read_dir(directory)
        .await
        .map_err(|err| err.to_string())?;
    let mut records = Vec::new();
    while let Some(file) = files.next_entry().await.map_err(|err| err.to_string())? {
        let name = file.file_name();
        let Some(id) = name
            .to_str()
            .and_then(|name| name.strip_suffix(".md"))
            .and_then(record_id)
        else {
            continue;
        };
        if !file
            .file_type()
            .await
            .map_err(|err| err.to_string())?
            .is_file()
        {
            return Err(format!("Not a regular hypothesis file: {name:?}"));
        }
        let text = fs::read_to_string(file.path())
            .await
            .map_err(|err| err.to_string())?;
        let invalid = || format!("Invalid hypothesis record: {name:?}");
        let (_, body) = text.split_once("\n```json\n").ok_or_else(invalid)?;
        let (json, _) = body.split_once("\n```").ok_or_else(invalid)?;
        let mut record: Hypothesis = serde_json::from_str(json).map_err(|_| invalid())?;
        if record.id != id || record.claim.trim().is_empty() {
            return Err(invalid());
        }
        record.linked = linked(root, &record.source_id, &record.quote).await;
        records.push(record);
    }
    records.sort_by(|left, right| {
        right
            .created
            .cmp(&left.created)
            .then(left.id.cmp(&right.id))
    });
    Ok(records)
}

async fn save(
    directory: &Path,
    record: &Hypothesis,
    previous: Option<String>,
) -> Result<(), String> {
    let path = directory.join(format!("hypothesis-{}.md", record.id));
    let mut text = markdown(record)?;
    if let Some(previous) = previous {
        let current = fs::read_to_string(&path)
            .await
            .map_err(|err| err.to_string())?;
        let notes = current
            .strip_prefix(&previous)
            // TipTap removes the final newline when the record ends with a fence.
            .or_else(|| (current == previous.trim_end_matches('\n')).then_some(""))
            .ok_or("Hypothesis changed on disk. Check the note before updating.")?;
        text.push_str(notes);
    } else {
        fs::create_dir_all(directory)
            .await
            .map_err(|err| err.to_string())?;
    }
    let temporary = directory.join(format!(".{}.tmp", Uuid::new_v4()));
    let mut file = fs::File::create_new(&temporary)
        .await
        .map_err(|err| err.to_string())?;
    let result = async {
        file.write_all(text.as_bytes()).await?;
        file.sync_all().await?;
        drop(file);
        fs::rename(&temporary, path).await
    }
    .await;
    if let Err(err) = result {
        let _ = fs::remove_file(temporary).await;
        return Err(err.to_string());
    }
    Ok(())
}

fn validate_date(date: &str) -> Result<(), String> {
    if NaiveDate::parse_from_str(date, "%Y-%m-%d").is_ok_and(|parsed| parsed.to_string() == date) {
        Ok(())
    } else {
        Err("Use a valid date in YYYY-MM-DD format".into())
    }
}

async fn apply(root: &Path, action: Action) -> Result<Vec<Hypothesis>, String> {
    let directory = root.join("Hypotheses");
    let mut records = load(root, &directory).await?;
    let (index, previous) = match &action {
        Action::List => return Ok(records),
        Action::Track {
            source_id,
            quote,
            claim,
        } => {
            if records
                .iter()
                .any(|record| record.source_id == *source_id && record.quote == *quote)
            {
                return Ok(records);
            }
            workspace::note_path(root, source_id).await?;
            let claim = claim.as_ref().unwrap_or(quote);
            if quote.trim().is_empty() || claim.trim().is_empty() {
                return Err("Select a passage to track".into());
            }
            records.insert(
                0,
                Hypothesis {
                    id: Uuid::new_v4().to_string(),
                    claim: claim.clone(),
                    created: Local::now().to_rfc3339(),
                    source_id: source_id.clone(),
                    quote: quote.clone(),
                    confidence: String::new(),
                    falsifier: String::new(),
                    review_date: String::new(),
                    paused: false,
                    linked: linked(root, source_id, quote).await,
                    evidence: Vec::new(),
                },
            );
            (0, None)
        }
        Action::Update { id, .. } | Action::Relink { id, .. } | Action::Evidence { id, .. } => {
            let index = records
                .iter()
                .position(|record| record.id == *id)
                .ok_or("Unknown hypothesis")?;
            (index, Some(markdown(&records[index])?))
        }
    };
    match action {
        Action::Update {
            confidence,
            falsifier,
            review_date,
            paused,
            ..
        } => {
            if !review_date.is_empty() {
                validate_date(&review_date)?;
            }
            let record = &mut records[index];
            record.confidence = confidence;
            record.falsifier = falsifier;
            record.review_date = review_date;
            record.paused = paused;
        }
        Action::Relink {
            source_id, quote, ..
        } => {
            if !linked(root, &source_id, &quote).await {
                return Err("Select a passage that occurs exactly once in the saved note".into());
            }
            if records.iter().enumerate().any(|(other, record)| {
                other != index && record.source_id == source_id && record.quote == quote
            }) {
                return Err("That passage is already tracked".into());
            }
            let record = &mut records[index];
            record.source_id = source_id;
            record.quote = quote;
            record.linked = true;
        }
        Action::Evidence { mut entry, .. } => {
            validate_date(&entry.date)?;
            entry.url = entry.url.trim().to_owned();
            if !url::Url::parse(&entry.url)
                .is_ok_and(|url| matches!(url.scheme(), "http" | "https"))
                || entry.finding.trim().is_empty()
            {
                return Err("Add a web URL and a finding".into());
            }
            let evidence = &mut records[index].evidence;
            let position = evidence.partition_point(|prior| prior.date <= entry.date);
            evidence.insert(position, entry);
        }
        Action::Track { .. } | Action::List => {}
    }
    save(&directory, &records[index], previous).await?;
    Ok(records)
}

#[tauri::command]
pub async fn agent_hypotheses(
    app: tauri::AppHandle,
    folder: String,
    action: serde_json::Value,
) -> Result<Vec<Hypothesis>, String> {
    let action = serde_json::from_value(action).map_err(|err| err.to_string())?;
    let _guard = STORE.lock().await;
    let root = fs::canonicalize(folder)
        .await
        .map_err(|err| err.to_string())?;
    super::check_memory_folder(&app, &root).await?;
    apply(&root, action).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};
    use std::{fs, path::PathBuf};

    struct Notes(PathBuf);

    impl Notes {
        fn new(text: &str) -> Self {
            let root = std::env::temp_dir().join(format!("hypotheses-{}", Uuid::new_v4()));
            fs::create_dir(&root).unwrap();
            fs::write(root.join("Draft #1.md"), text).unwrap();
            Self(root.canonicalize().unwrap())
        }

        async fn run(&self, action: Value) -> Result<Value, String> {
            let action = serde_json::from_value(action).map_err(|err| err.to_string())?;
            Ok(json!(apply(&self.0, action).await?))
        }

        async fn track(&self, quote: &str) -> Value {
            self.run(json!({"kind":"track","sourceId":"Draft #1","quote":quote}))
                .await
                .unwrap()
        }
    }

    impl Drop for Notes {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.0).unwrap();
        }
    }

    #[tokio::test]
    async fn markdown_preserves_original_claim_and_appended_notes_across_pause_and_resume() {
        let claim = "[Growth] rises.\n```json\n\"even here\"\n```";
        let notes = Notes::new(claim);
        let records = notes.track(claim).await;
        assert_eq!(records, notes.track(claim).await);
        assert_eq!(records[0]["linked"], true);
        let id = &records[0]["id"];
        let path = notes
            .0
            .join(format!("Hypotheses/hypothesis-{}.md", id.as_str().unwrap()));
        let saved = fs::read_to_string(&path).unwrap();
        assert!(saved.contains("[Source note](../Draft%20%231.md)"));
        fs::write(&path, saved.trim_end_matches('\n')).unwrap();
        notes.run(json!({"kind":"update","id":id,"confidence":"low","falsifier":"","reviewDate":"","paused":false})).await.unwrap();
        fs::write(&path, fs::read_to_string(&path).unwrap() + "\nMy review\n").unwrap();
        for paused in [true, false] {
            notes.run(json!({"kind":"update","id":id,"confidence":"70%","falsifier":"Flat sales","reviewDate":"2027-01-01","paused":paused})).await.unwrap();
            let reloaded = notes.run(json!({"kind":"list"})).await.unwrap();
            assert_eq!(reloaded[0]["paused"], paused);
            assert_eq!(reloaded[0]["claim"], claim);
            assert_eq!(reloaded[0]["confidence"], "70%");
            assert_eq!(reloaded[0]["reviewDate"], "2027-01-01");
            assert!(fs::read_to_string(&path)
                .unwrap()
                .ends_with("\nMy review\n"));
        }
        let modified = format!("Edited {}", fs::read_to_string(&path).unwrap());
        fs::write(&path, &modified).unwrap();
        assert!(notes.run(json!({"kind":"update","id":id,"confidence":"","falsifier":"","reviewDate":"","paused":true})).await.is_err());
        assert_eq!(fs::read_to_string(path).unwrap(), modified);
    }

    #[tokio::test]
    async fn formatted_passages_use_saved_markdown_for_linking_and_plain_text_for_the_claim() {
        let quote = "Buyers **will** pay.\n\nDemand rises.";
        let claim = "Buyers will pay.\nDemand rises.";
        let notes = Notes::new(quote);
        let track = json!({"kind":"track","sourceId":"Draft #1","quote":quote,"claim":claim});
        let records = notes.run(track.clone()).await.unwrap();
        assert_eq!(records[0]["linked"], true);
        assert_eq!(records[0]["claim"], claim);
        assert_eq!(records, notes.run(track).await.unwrap());
        fs::write(notes.0.join("Draft #1.md"), "Sales *will* rise.").unwrap();
        let after = notes.run(json!({"kind":"relink","id":records[0]["id"],"sourceId":"Draft #1","quote":"Sales *will* rise."})).await.unwrap();
        assert_eq!(after[0]["linked"], true);
        assert_eq!(after[0]["claim"], claim);
    }

    #[tokio::test]
    async fn relinking_requires_a_unique_saved_quote_and_preserves_identity() {
        let notes = Notes::new("Original");
        let initial = notes.track("Original").await;
        let source = notes.0.join("Draft #1.md");
        let list = json!({"kind":"list"});
        for text in ["Revised", "Original Original", "Original"] {
            fs::write(&source, text).unwrap();
            assert_eq!(
                notes.run(list.clone()).await.unwrap()[0]["linked"],
                text == "Original"
            );
        }
        let renamed = notes.0.join("New.md");
        fs::rename(source, &renamed).unwrap();
        assert_eq!(notes.run(list.clone()).await.unwrap()[0]["linked"], false);
        let relink =
            json!({"kind":"relink","id":initial[0]["id"],"sourceId":"New","quote":"Revised"});
        fs::write(&renamed, "Revised Revised").unwrap();
        assert!(notes.run(relink.clone()).await.is_err());
        fs::write(renamed, "Revised").unwrap();
        notes.run(relink).await.unwrap();
        let after = notes.run(list).await.unwrap();
        for key in ["id", "claim", "created"] {
            assert_eq!(after[0][key], initial[0][key]);
        }
        assert_eq!(after[0]["sourceId"], "New");
        assert_eq!(after[0]["quote"], "Revised");
        assert_eq!(after[0]["linked"], true);
    }

    #[tokio::test]
    async fn offline_evidence_keeps_repeat_sources_and_stable_date_order() {
        let notes = Notes::new("Claim");
        let records = notes.track("Claim").await;
        let entry = |date: &str, stance: &str| json!({"kind":"evidence","id":records[0]["id"],"url":" https://offline.invalid/ ","date":date,"finding":stance,"stance":stance});
        for (date, stance) in [
            ("2026-02-02", "supports"),
            ("2026-02-01", "contradicts"),
            ("2026-02-02", "unresolved"),
        ] {
            notes.run(entry(date, stance)).await.unwrap();
        }
        assert!(notes.run(entry("2026-02-30", "supports")).await.is_err());
        assert!(notes.run(entry("2026-02-03", "unknown")).await.is_err());
        let mut invalid = entry("2026-02-03", "supports");
        invalid["url"] = json!("file:///tmp/example");
        assert!(notes.run(invalid).await.is_err());
        let records = notes.run(json!({"kind":"list"})).await.unwrap();
        let evidence = records[0]["evidence"].as_array().unwrap();
        assert_eq!(evidence.len(), 3);
        assert!(evidence
            .iter()
            .all(|item| item["url"] == "https://offline.invalid/"));
        assert_eq!(evidence[0]["stance"], "contradicts");
        assert_eq!(evidence[1]["stance"], "supports");
        assert_eq!(evidence[2]["stance"], "unresolved");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn refuses_symlinks_outside_the_workspace() {
        use std::os::unix::fs::symlink;
        let notes = Notes::new("Claim");
        let other = Notes::new("Other");
        symlink(other.0.join("Draft #1.md"), notes.0.join("External.md")).unwrap();
        assert!(notes
            .run(json!({"kind":"track","sourceId":"External","quote":"Other"}))
            .await
            .is_err());
        symlink(&other.0, notes.0.join("Hypotheses")).unwrap();
        assert!(notes
            .run(json!({"kind":"track","sourceId":"Draft #1","quote":"Claim"}))
            .await
            .is_err());
        assert_eq!(fs::read_dir(&other.0).unwrap().count(), 1);
    }
}
