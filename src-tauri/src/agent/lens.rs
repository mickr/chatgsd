//! Meaning-layer sentence labelling and whole-note structural roles for the reading lens.
//! Runs three passes concurrently through the Engine Room gateway's default fast
//! model and returns the per-sentence consensus vote.

use super::engineroom::{self, auth, client::{self, Turn}};
use super::lens_filter;
use super::lens_model::{self, NUM_CLASSES};
use super::profile;
use regex::Regex;
use serde::Serialize;
use serde_json::Value;
use std::borrow::Cow;
use std::sync::LazyLock;

const MAX_SENTENCES: usize = 12;
const MAX_ROLE_SENTENCES: usize = 150;
const MAX_MAIN_SENTENCES: usize = 2;
const MAX_SENTENCE_CHARS: usize = 600;
const CONTEXT_SENTENCES: usize = 4;

/// The prompts live in files so `evals/reading-lens` scores exactly what the app sends.
const SYSTEM: &str = include_str!("lens_prompts/labels.txt");

// Research vocabulary: separates what a source reports from what the report concludes.
const RESEARCH_SYSTEM: &str = include_str!("lens_prompts/research.txt");

const GENERAL_LABELS: [&str; 8] = [
    "claim",
    "support",
    "assumption",
    "hedge",
    "commitment",
    "recommendation",
    "question",
    "padding",
];

const RESEARCH_LABELS: [&str; 8] = [
    "reported",
    "concluded",
    "assumption",
    "hedge",
    "commitment",
    "recommendation",
    "question",
    "padding",
];

const ROLES_SYSTEM: &str = include_str!("lens_prompts/roles.txt");
/// Asked of a note that is mostly list lines: notes from a meeting, carried by what came out of it for their writer.
const ROLES_NOTES_SYSTEM: &str = include_str!("lens_prompts/roles_notes.txt");
const READER_SLOT: &str = "{reader}";

const PROMPT_ROLES: [&str; 4] = ["main", "cornerstone", "key_fact", "supporting"];

static CITATION_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\s*\[\d+\]").expect("valid citation regex"));

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Vocabulary {
    General,
    Research,
}

impl Vocabulary {
    fn parse(raw: &str) -> Result<Self, String> {
        match raw {
            "general" => Ok(Self::General),
            "research" => Ok(Self::Research),
            other => Err(format!("Unknown reading lens vocabulary: {other:?}.")),
        }
    }

    fn allowed_labels(self) -> &'static [&'static str] {
        match self {
            Self::General => &GENERAL_LABELS,
            Self::Research => &RESEARCH_LABELS,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Labeller {
    Vote,
    Assisted,
    Local,
}

impl Labeller {
    fn parse(raw: Option<&str>) -> Result<Self, String> {
        match raw {
            None | Some("assisted") => Ok(Self::Assisted),
            Some("vote") => Ok(Self::Vote),
            Some("local") => Ok(Self::Local),
            Some(other) => Err(format!("Unknown reading lens labeller: {other:?}.")),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SettledBy {
    Vote,
    Model,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LensLabelled {
    pub label: Option<String>,
    /// How many of the three runs gave `label` (or 3 / 1 in local mode, 0 otherwise).
    pub agreeing: u8,
    pub settled_by: SettledBy,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LensRoled {
    pub role: Option<String>,
    /// How many of the three runs gave `role` (2 or 3 when assigned, 0 otherwise).
    pub agreeing: u8,
    /// The filter turned the line down: `role` is what the vote settled, but it isn't drawn.
    pub dropped: bool,
}

fn system_prompt(vocabulary: Vocabulary) -> &'static str {
    match vocabulary {
        Vocabulary::General => SYSTEM,
        Vocabulary::Research => RESEARCH_SYSTEM,
    }
}

fn prepare_sentence(sentence: &str) -> String {
    let uncited = CITATION_RE.replace_all(sentence, "");
    uncited.trim().chars().take(MAX_SENTENCE_CHARS).collect()
}

fn numbered_sentences(sentences: &[String]) -> String {
    sentences
        .iter()
        .enumerate()
        .map(|(i, sentence)| format!("{}. {}", i + 1, prepare_sentence(sentence)))
        .collect::<Vec<_>>()
        .join("\n")
}

fn user_message(sentences: &[String], context: &[String]) -> String {
    let tail_start = context.len().saturating_sub(CONTEXT_SENTENCES);
    let context_joined: String = context[tail_start..]
        .iter()
        .map(|s| prepare_sentence(s))
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let numbered = numbered_sentences(sentences);
    if context_joined.is_empty() {
        format!("Label these sentences:\n{numbered}")
    } else {
        format!("Text just before, for context only:\n{context_joined}\n\nLabel these sentences:\n{numbered}")
    }
}

/// The roles prompt for a note. `reader` is the writer's name from their profile, empty when they gave none.
fn roles_system(notes: bool, reader: &str) -> Cow<'static, str> {
    if !notes {
        return Cow::Borrowed(ROLES_SYSTEM);
    }
    let reader = if reader.is_empty() {
        "The reader wrote the document.".to_owned()
    } else {
        format!("The reader is {reader}, who wrote the document. A sentence that names them means the reader.")
    };
    Cow::Owned(ROLES_NOTES_SYSTEM.replace(READER_SLOT, &reader))
}

fn roles_user_message(sentences: &[String]) -> String {
    format!("Document:\n{}", numbered_sentences(sentences))
}

/// Strips a single outer Markdown fence if present.
fn unfenced(text: &str) -> &str {
    let text = text.trim();
    let Some(body) = text.strip_prefix("```").and_then(|rest| rest.strip_suffix("```")) else {
        return text;
    };
    match body.find('\n') {
        Some(newline) => body[newline + 1..].trim(),
        None => text,
    }
}

/// Extracts a JSON object from raw, fenced, or chatter-wrapped model output.
fn extract_json_object(text: &str) -> Option<&str> {
    let body = unfenced(text);
    if body.starts_with('{') && body.ends_with('}') {
        return Some(body);
    }
    if let Some(fence_start) = text.find("```") {
        let after = &text[fence_start + 3..];
        if let Some(newline) = after.find('\n') {
            let content = &after[newline + 1..];
            if let Some(fence_end) = content.find("```") {
                let inner = content[..fence_end].trim();
                if inner.starts_with('{') && inner.ends_with('}') {
                    return Some(inner);
                }
            }
        }
    }
    let start = text.find('{')?;
    let end = text.rfind('}')?;
    (end > start).then_some(text[start..=end].trim())
}

/// Parses one model reply containing an array of `{"n", <value_key>}` rows.
/// Returns `None` when the reply is unreadable or echoes a schema instead of values.
fn parse_indexed_reply(
    reply: &str,
    count: usize,
    array_key: &str,
    value_key: &str,
    allowed: &[&str],
) -> Option<Vec<Option<String>>> {
    let candidate = extract_json_object(reply)?;
    let value: Value = serde_json::from_str(candidate).ok()?;
    let rows = value.get(array_key)?.as_array()?;

    let mut entries: Vec<Option<String>> = vec![None; count];
    let mut saw_numeric_index = false;
    for row in rows {
        let Some(n) = row.get("n").and_then(Value::as_u64) else {
            continue;
        };
        saw_numeric_index = true;
        if n == 0 || (n as usize) > count {
            continue;
        }
        let Some(item) = row.get(value_key).and_then(Value::as_str) else {
            continue;
        };
        if !allowed.contains(&item) {
            continue;
        }
        let index = (n as usize) - 1;
        if entries[index].is_none() {
            entries[index] = Some(item.to_owned());
        }
    }

    // A non-empty array with no numeric `n` at all (e.g. a schema echoed back
    // like `{"labels":[{"n":"number","label":"string"}]}`) counts as unreadable.
    if !rows.is_empty() && !saw_numeric_index {
        return None;
    }
    Some(entries)
}

fn parse_reply(reply: &str, count: usize, vocabulary: Vocabulary) -> Option<Vec<Option<String>>> {
    parse_indexed_reply(reply, count, "labels", "label", vocabulary.allowed_labels())
}

fn parse_roles_reply(reply: &str, count: usize) -> Option<Vec<Option<String>>> {
    parse_indexed_reply(reply, count, "roles", "role", &PROMPT_ROLES)
}

/// The labels most sentences carry, in the order a split vote falls back
/// through (`reported` and `concluded` are the research vocabulary's `support`
/// and `claim`). A lone run giving one of these outweighs the runs that gave
/// nothing: on real notes the passes miss an ordinary sentence far more often
/// than they invent one. The rarer labels still need two runs behind them.
const ORDINARY_LABELS: [&str; 6] = [
    "recommendation",
    "support",
    "reported",
    "claim",
    "concluded",
    "commitment",
];
const SHARED_LABEL_RUNS: usize = 2;

/// One sentence's label from what each run gave it: the label two runs share,
/// else the first ordinary label any run gave, else none. The count is how
/// many runs gave the label that won.
fn settle_label<'a>(given: &[&'a str]) -> Option<(&'a str, u8)> {
    let runs_giving = |label: &str| given.iter().filter(|run| **run == label).count();
    let shared = given
        .iter()
        .copied()
        .find(|label| runs_giving(label) >= SHARED_LABEL_RUNS);
    let lone_ordinary = || {
        ORDINARY_LABELS
            .iter()
            .copied()
            .find(|label| runs_giving(label) > 0)
    };
    let label = shared.or_else(lone_ordinary)?;
    Some((label, runs_giving(label) as u8))
}

fn vote_sentence(answers: &[Option<&str>]) -> LensLabelled {
    let given: Vec<&str> = answers.iter().filter_map(|answer| *answer).collect();
    match settle_label(&given) {
        Some((label, agreeing)) => LensLabelled {
            label: Some(label.to_owned()),
            agreeing,
            settled_by: SettledBy::Vote,
        },
        None => LensLabelled {
            label: None,
            agreeing: 0,
            settled_by: SettledBy::Vote,
        },
    }
}

fn vote(runs: &[Vec<Option<String>>], count: usize) -> Vec<LensLabelled> {
    (0..count)
        .map(|i| {
            let answers: Vec<Option<&str>> = runs
                .iter()
                .map(|run| run.get(i).and_then(Option::as_deref))
                .collect();
            vote_sentence(&answers)
        })
        .collect()
}

fn is_unanimous(answers: &[Option<&str>]) -> bool {
    match answers.first() {
        Some(first) => answers.iter().all(|answer| answer == first),
        None => true,
    }
}

/// Settles one sentence in `"assisted"` mode from the readable runs' answers,
/// the local model's class probabilities, and the installed `labels.json` order.
/// Unanimous answers (including all nothing) stay as `settle_label` returns them;
/// any split is settled by picking, among the labels at least one run gave, the
/// one the model gives the highest probability.
fn settle_assisted(
    answers: &[Option<&str>],
    probs: &[f32; NUM_CLASSES],
    label_order: &[String],
) -> LensLabelled {
    if is_unanimous(answers) {
        return vote_sentence(answers);
    }

    let mut candidates: Vec<&str> = Vec::new();
    for label in answers.iter().flatten() {
        if !candidates.contains(label) {
            candidates.push(*label);
        }
    }

    let Some(&winner) = candidates.iter().max_by(|&&a, &&b| {
        let prob_for = |label: &str| {
            label_order
                .iter()
                .position(|name| name == label)
                .and_then(|idx| probs.get(idx).copied())
                .filter(|p| p.is_finite())
                .unwrap_or(f32::NEG_INFINITY)
        };
        let count_for = |label: &str| answers.iter().filter(|entry| **entry == Some(label)).count();
        prob_for(a)
            .total_cmp(&prob_for(b))
            .then_with(|| count_for(a).cmp(&count_for(b)))
    }) else {
        return vote_sentence(answers);
    };

    let agreeing = answers.iter().filter(|entry| **entry == Some(winner)).count() as u8;
    LensLabelled {
        label: Some(winner.to_owned()),
        agreeing,
        settled_by: SettledBy::Model,
    }
}

struct ModelProbs<'a> {
    probabilities: &'a [Option<[f32; NUM_CLASSES]>],
    labels: &'a [String],
}

/// Applies the assisted settle rule across a batch, falling back to `vote` for
/// the research vocabulary or when no local model probabilities are available.
fn vote_assisted(
    runs: &[Vec<Option<String>>],
    count: usize,
    vocabulary: Vocabulary,
    model_output: Option<ModelProbs<'_>>,
) -> Vec<LensLabelled> {
    let Some(output) = model_output.filter(|_| vocabulary == Vocabulary::General) else {
        return vote(runs, count);
    };
    if output.probabilities.len() != count {
        return vote(runs, count);
    }
    (0..count)
        .map(|i| {
            let answers: Vec<Option<&str>> = runs
                .iter()
                .map(|run| run.get(i).and_then(Option::as_deref))
                .collect();
            match &output.probabilities[i] {
                Some(row) => settle_assisted(&answers, row, output.labels),
                None => vote_sentence(&answers),
            }
        })
        .collect()
}

/// Converts local-model probabilities for one sentence into a `LensLabelled`
/// using the thresholds from `labels.json`.
fn settle_local(
    probs: &[f32; NUM_CLASSES],
    label_order: &[String],
    solid_at: f32,
    dotted_at: f32,
) -> LensLabelled {
    let limit = probs.len().min(label_order.len());
    let mut best: Option<(usize, f32)> = None;
    for (idx, &prob) in probs.iter().enumerate().take(limit) {
        if !prob.is_finite() {
            continue;
        }
        if best.is_none_or(|(_, best_prob)| prob > best_prob) {
            best = Some((idx, prob));
        }
    }

    let Some((best_idx, best_prob)) = best else {
        return LensLabelled {
            label: None,
            agreeing: 0,
            settled_by: SettledBy::Model,
        };
    };

    let top_label = label_order[best_idx].as_str();
    if top_label == "-" || best_prob < dotted_at {
        return LensLabelled {
            label: None,
            agreeing: 0,
            settled_by: SettledBy::Model,
        };
    }

    let agreeing = if best_prob >= solid_at { 3 } else { 1 };
    LensLabelled {
        label: Some(top_label.to_owned()),
        agreeing,
        settled_by: SettledBy::Model,
    }
}

/// The roles the note draws, in the order a split vote falls back through.
const DRAWN_ROLES: [&str; 3] = ["main", "cornerstone", "key_fact"];
const MIN_ROLE_RUNS: u8 = 2;

/// One sentence's role from the runs that gave it a drawn role (`votes` follows
/// `DRAWN_ROLES`). Two runs that both mark a sentence agree it matters even when
/// they name it differently, so it keeps a role: the one two runs share, else
/// the weaker reading (`cornerstone` if a run said `main`, otherwise `key_fact`).
fn settle_role(votes: [u8; 3]) -> Option<(&'static str, u8)> {
    let marked: u8 = votes.iter().sum();
    if marked < MIN_ROLE_RUNS {
        return None;
    }
    let shared = DRAWN_ROLES
        .iter()
        .zip(votes)
        .find(|(_, count)| *count >= MIN_ROLE_RUNS)
        .map(|(role, _)| *role);
    let role = shared.unwrap_or(if votes[0] > 0 { "cornerstone" } else { "key_fact" });
    Some((role, marked))
}

/// Votes whole-note roles across three runs. A sentence keeps a role when at
/// least two runs gave it one of `DRAWN_ROLES` (see `settle_role`); `agreeing`
/// counts those runs. `supporting` and unknown roles never count, and at most
/// two sentences keep `main` (highest agreement, earliest on ties).
fn vote_roles(runs: &[Vec<Option<String>>], count: usize) -> Vec<LensRoled> {
    let mut results: Vec<LensRoled> = (0..count)
        .map(|i| {
            let mut votes = [0u8; 3];
            for run in runs {
                let role = run.get(i).and_then(Option::as_deref);
                if let Some(at) = role.and_then(|role| DRAWN_ROLES.iter().position(|r| *r == role)) {
                    votes[at] += 1;
                }
            }
            match settle_role(votes) {
                Some((role, agreeing)) => LensRoled {
                    role: Some(role.to_owned()),
                    agreeing,
                    dropped: false,
                },
                None => LensRoled {
                    role: None,
                    agreeing: 0,
                    dropped: false,
                },
            }
        })
        .collect();

    let mut mains: Vec<(usize, u8)> = results
        .iter()
        .enumerate()
        .filter_map(|(i, item)| {
            (item.role.as_deref() == Some("main")).then_some((i, item.agreeing))
        })
        .collect();
    if mains.len() > MAX_MAIN_SENTENCES {
        mains.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        for &(index, _) in &mains[MAX_MAIN_SENTENCES..] {
            results[index] = LensRoled {
                role: None,
                agreeing: 0,
                dropped: false,
            };
        }
    }

    results
}

/// On notes from a meeting, marks each line the vote gave a role that the
/// filter turns down. Prose notes are never filtered.
fn filter_roles(mut roled: Vec<LensRoled>, sentences: &[String], notes: bool, reader: &str) -> Vec<LensRoled> {
    if !notes {
        return roled;
    }
    let size = sentences.len();
    for (place, (line, sentence)) in roled.iter_mut().zip(sentences).enumerate() {
        line.dropped = line.role.is_some() && !lens_filter::keeps(sentence, place, size, reader);
    }
    roled
}

enum PassOutcome {
    Parsed(Vec<Option<String>>),
    Unreadable,
    GatewayError(String),
}

async fn run_pass<F>(
    app: &tauri::AppHandle,
    credentials: &auth::Credentials,
    system: &str,
    turns: &[Turn],
    parse: F,
) -> PassOutcome
where
    F: Fn(&str) -> Option<Vec<Option<String>>>,
{
    for attempt in 0..2 {
        // `DEFAULT_MODEL_ID` omits the model slug so the gateway uses its default fast model.
        let reply = match client::complete_with(
            app,
            credentials,
            Some(engineroom::DEFAULT_MODEL_ID),
            system,
            turns,
        )
        .await
        {
            Ok(reply) => reply,
            Err(error) => return PassOutcome::GatewayError(error.message),
        };
        if let Some(entries) = parse(&reply) {
            return PassOutcome::Parsed(entries);
        }
        if attempt == 1 {
            return PassOutcome::Unreadable;
        }
    }
    PassOutcome::Unreadable
}

fn collect_parsed_passes(
    passes: [PassOutcome; 3],
    unreadable_error: &str,
) -> Result<Vec<Vec<Option<String>>>, String> {
    let mut first_error: Option<String> = None;
    let mut runs: Vec<Vec<Option<String>>> = Vec::with_capacity(3);

    for pass in passes {
        match pass {
            PassOutcome::Parsed(entries) => {
                runs.push(entries);
            }
            PassOutcome::Unreadable => {}
            PassOutcome::GatewayError(message) => {
                if first_error.is_none() {
                    first_error = Some(message);
                }
            }
        }
    }

    if runs.is_empty() {
        return Err(first_error.unwrap_or_else(|| unreadable_error.to_owned()));
    }

    Ok(runs)
}

fn settle_passes<T, F>(
    passes: [PassOutcome; 3],
    count: usize,
    unreadable_error: &str,
    vote_fn: F,
) -> Result<Vec<T>, String>
where
    F: FnOnce(&[Vec<Option<String>>], usize) -> Vec<T>,
{
    let runs = collect_parsed_passes(passes, unreadable_error)?;
    Ok(vote_fn(&runs, count))
}

async fn run_three_raw_passes<P>(
    app: &tauri::AppHandle,
    system: &str,
    user: String,
    parse: P,
) -> Result<[PassOutcome; 3], String>
where
    P: Fn(&str) -> Option<Vec<Option<String>>>,
{
    let credentials = auth::credentials(app)
        .await
        .map_err(|error| error.message)?;
    let turns = [Turn::user(user)];

    let (p1, p2, p3) = tokio::join!(
        run_pass(app, &credentials, system, &turns, &parse),
        run_pass(app, &credentials, system, &turns, &parse),
        run_pass(app, &credentials, system, &turns, &parse),
    );

    Ok([p1, p2, p3])
}

async fn run_three_passes<T, P, V>(
    app: &tauri::AppHandle,
    system: &str,
    user: String,
    count: usize,
    unreadable_error: &str,
    parse: P,
    vote_fn: V,
) -> Result<Vec<T>, String>
where
    P: Fn(&str) -> Option<Vec<Option<String>>>,
    V: FnOnce(&[Vec<Option<String>>], usize) -> Vec<T>,
{
    let passes = run_three_raw_passes(app, system, user, parse).await?;
    settle_passes(passes, count, unreadable_error, vote_fn)
}

fn validate_request(
    sentences: &[String],
    vocabulary: &str,
    labeller: Option<&str>,
) -> Result<(Vocabulary, Labeller), String> {
    let vocabulary = Vocabulary::parse(vocabulary)?;
    let labeller = Labeller::parse(labeller)?;
    if sentences.len() > MAX_SENTENCES {
        return Err(format!(
            "Too many sentences for one labelling call (got {}, max {MAX_SENTENCES}).",
            sentences.len()
        ));
    }
    Ok((vocabulary, labeller))
}

fn validate_roles_request(sentences: &[String]) -> Result<(), String> {
    if sentences.len() > MAX_ROLE_SENTENCES {
        return Err(format!(
            "Too many sentences for whole-note roles (got {}, max {MAX_ROLE_SENTENCES}).",
            sentences.len()
        ));
    }
    Ok(())
}

#[tauri::command]
pub async fn lens_label(
    app: tauri::AppHandle,
    sentences: Vec<String>,
    context: Vec<String>,
    vocabulary: String,
    labeller: Option<String>,
) -> Result<Vec<LensLabelled>, String> {
    let (vocabulary, labeller) = validate_request(&sentences, &vocabulary, labeller.as_deref())?;
    if sentences.is_empty() {
        return Ok(Vec::new());
    }

    if labeller == Labeller::Local {
        if vocabulary == Vocabulary::Research {
            return Err(
                "The local reading lens model only supports general notes. Sign in to Engine Room to label research notes."
                    .into(),
            );
        }
        if !lens_model::status(&app).installed {
            return Err(
                "The local reading lens model isn't installed. Install it in Settings -> Tools."
                    .into(),
            );
        }
        let classification = lens_model::classify(&app, sentences).await?;
        return Ok(classification
            .probabilities
            .iter()
            .map(|probs| {
                settle_local(
                    probs,
                    &classification.labels,
                    classification.solid_at,
                    classification.dotted_at,
                )
            })
            .collect());
    }

    let system = system_prompt(vocabulary);
    let user = user_message(&sentences, &context);
    let count = sentences.len();

    let passes =
        run_three_raw_passes(&app, system, user, |reply| parse_reply(reply, count, vocabulary))
            .await?;
    let runs = collect_parsed_passes(passes, "The labelling model didn't return readable labels.")?;

    if labeller == Labeller::Vote
        || vocabulary != Vocabulary::General
        || !lens_model::status(&app).installed
    {
        return Ok(vote_assisted(&runs, count, vocabulary, None));
    }

    let split_indices: Vec<usize> = (0..count)
        .filter(|&i| {
            let answers: Vec<Option<&str>> = runs
                .iter()
                .map(|run| run.get(i).and_then(Option::as_deref))
                .collect();
            !is_unanimous(&answers)
        })
        .collect();
    if split_indices.is_empty() {
        return Ok(vote_assisted(&runs, count, vocabulary, None));
    }

    let split_sentences: Vec<String> = split_indices
        .iter()
        .map(|&i| sentences[i].clone())
        .collect();
    let Ok(classification) = lens_model::classify(&app, split_sentences).await else {
        return Ok(vote_assisted(&runs, count, vocabulary, None));
    };
    if classification.probabilities.len() != split_indices.len() {
        return Ok(vote_assisted(&runs, count, vocabulary, None));
    }

    let mut per_sentence = vec![None; count];
    for (&sentence_idx, &probs) in split_indices.iter().zip(&classification.probabilities) {
        per_sentence[sentence_idx] = Some(probs);
    }
    Ok(vote_assisted(
        &runs,
        count,
        vocabulary,
        Some(ModelProbs {
            probabilities: &per_sentence,
            labels: &classification.labels,
        }),
    ))
}

#[tauri::command]
pub async fn lens_roles(
    app: tauri::AppHandle,
    sentences: Vec<String>,
    notes: bool,
) -> Result<Vec<LensRoled>, String> {
    validate_roles_request(&sentences)?;
    if sentences.is_empty() {
        return Ok(Vec::new());
    }

    let user = roles_user_message(&sentences);
    let count = sentences.len();
    let reader = if notes { profile::name(&app).await } else { String::new() };

    let roled = run_three_passes(
        &app,
        &roles_system(notes, &reader),
        user,
        count,
        "The labelling model didn't return readable roles.",
        |reply| parse_roles_reply(reply, count),
        vote_roles,
    )
    .await?;
    Ok(filter_roles(roled, &sentences, notes, &reader))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_clean_and_fenced_json_and_drops_unknown_or_out_of_range_rows() {
        let clean = r#"{"labels":[{"n":1,"label":"support","sure":true},{"n":3,"label":"padding","sure":false}]}"#;
        assert_eq!(
            parse_reply(clean, 3, Vocabulary::General),
            Some(vec![Some("support".into()), None, Some("padding".into())])
        );

        let fenced = "Here are the labels:\n```json\n{\"labels\":[{\"n\":1,\"label\":\"reported\",\"sure\":true},{\"n\":2,\"label\":\"concluded\",\"sure\":false}]}\n```";
        assert_eq!(
            parse_reply(fenced, 2, Vocabulary::Research),
            Some(vec![Some("reported".into()), Some("concluded".into())])
        );

        let with_invalid = r#"{"labels":[{"n":0,"label":"claim","sure":true},{"n":1,"label":"claim","sure":true},{"n":1,"label":"hedge","sure":true},{"n":2,"label":"bogus","sure":true},{"n":9,"label":"support","sure":true}]}"#;
        assert_eq!(
            parse_reply(with_invalid, 3, Vocabulary::General),
            Some(vec![Some("claim".into()), None, None])
        );

        assert_eq!(
            parse_reply(r#"{"labels":[]}"#, 2, Vocabulary::General),
            Some(vec![None, None])
        );
    }

    #[test]
    fn rejects_echoed_schemas_and_prose_without_labels() {
        let json_schema = r#"{"type":"object","properties":{"labels":{"type":"array"}}}"#;
        assert_eq!(parse_reply(json_schema, 2, Vocabulary::General), None);

        let example_schema = r#"{"labels":[{"n":"number","label":"string","sure":"boolean"}]}"#;
        assert_eq!(parse_reply(example_schema, 2, Vocabulary::General), None);

        assert_eq!(parse_reply("Sentence 1 is a claim.", 2, Vocabulary::General), None);
    }

    #[test]
    fn a_label_two_runs_share_wins_and_a_lone_ordinary_label_beats_silence() {
        let label = |name: &str| Some(name.to_owned());
        let runs = vec![
            vec![label("claim"), label("support"), label("hedge"), label("claim"), label("hedge"), label("hedge")],
            vec![label("claim"), label("support"), label("claim"), None, None, label("hedge")],
            vec![label("claim"), label("claim"), label("padding"), None, None, label("support")],
        ];
        let kept = |name: &str, agreeing| LensLabelled {
            label: label(name),
            agreeing,
            settled_by: SettledBy::Vote,
        };
        assert_eq!(
            vote(&runs, 6),
            vec![
                kept("claim", 3),
                kept("support", 2),
                kept("claim", 1),
                kept("claim", 1),
                LensLabelled {
                    label: None,
                    agreeing: 0,
                    settled_by: SettledBy::Vote,
                },
                kept("hedge", 2),
            ]
        );
    }

    #[test]
    fn a_three_way_split_falls_back_through_the_ordinary_labels_in_order() {
        assert_eq!(settle_label(&["commitment", "claim", "support"]), Some(("support", 1)));
        assert_eq!(settle_label(&["claim", "recommendation", "padding"]), Some(("recommendation", 1)));
        assert_eq!(settle_label(&["concluded", "reported", "hedge"]), Some(("reported", 1)));
        assert_eq!(settle_label(&["hedge", "padding", "assumption"]), None);
        assert_eq!(settle_label(&["question"]), None);
        assert_eq!(settle_label(&[]), None);
    }

    #[test]
    fn settle_passes_tolerates_one_failure_and_propagates_gateway_error_when_all_fail() {
        let ok = vec![Some("claim".into()), Some("support".into())];
        let partial = settle_passes(
            [
                PassOutcome::Parsed(ok.clone()),
                PassOutcome::Parsed(ok),
                PassOutcome::GatewayError("Rate limit exceeded.".into()),
            ],
            2,
            "Unreadable.",
            vote,
        )
        .unwrap();
        assert_eq!(
            partial,
            vec![
                LensLabelled { label: Some("claim".into()), agreeing: 2, settled_by: SettledBy::Vote },
                LensLabelled { label: Some("support".into()), agreeing: 2, settled_by: SettledBy::Vote },
            ]
        );

        let failed = settle_passes(
            [
                PassOutcome::GatewayError("Slow down (429).".into()),
                PassOutcome::Unreadable,
                PassOutcome::GatewayError("Slow down (429).".into()),
            ],
            2,
            "Unreadable.",
            vote,
        );
        assert_eq!(failed.unwrap_err(), "Slow down (429).");
    }

    #[test]
    fn research_prompt_swaps_claim_and_support_for_reported_and_concluded() {
        let general = system_prompt(Vocabulary::General);
        let research = system_prompt(Vocabulary::Research);
        assert!(general.contains("- claim:") && general.contains("- support:"));
        assert!(!research.contains("- claim:") && !research.contains("- support:"));
        assert!(research.contains("- reported:") && research.contains("- concluded:"));
        assert!(research.contains(r#"{"n":1,"label":"reported","sure":true}"#));
        assert!(research.contains("the first states what a source says"));
        // None of the lifted prototype examples remain.
        assert!(!research.contains("145,905"));
        assert!(!research.contains("Kanban plugin"));
        assert!(!research.contains("pretty much perfect"));
    }

    #[test]
    fn user_message_clips_sentences_strips_citations_and_keeps_last_four_context_sentences() {
        let long = "a".repeat(700);
        let context: Vec<String> = (1..=6).map(|i| format!("Ctx {i}. [1]")).collect();
        let message = user_message(&["First sentence. [2]".to_owned(), long], &context);
        assert!(message.starts_with("Text just before, for context only:\nCtx 3. Ctx 4. Ctx 5. Ctx 6.\n\nLabel these sentences:\n"));
        assert!(message.contains("1. First sentence.\n"));
        assert!(message.contains(&format!("2. {}", "a".repeat(MAX_SENTENCE_CHARS))));
        assert!(!message.contains(&"a".repeat(MAX_SENTENCE_CHARS + 1)));
    }

    #[test]
    fn rejects_over_twelve_sentences_and_unknown_vocabularies() {
        let thirteen: Vec<String> = (0..13).map(|i| format!("Sentence number {i} here.")).collect();
        assert!(validate_request(&thirteen, "general", None).is_err());
        assert_eq!(
            validate_request(&thirteen[..12], "general", None).unwrap(),
            (Vocabulary::General, Labeller::Assisted)
        );
        assert_eq!(
            validate_request(&thirteen[..2], "research", Some("vote")).unwrap(),
            (Vocabulary::Research, Labeller::Vote)
        );
        assert_eq!(
            validate_request(&thirteen[..2], "general", Some("local")).unwrap(),
            (Vocabulary::General, Labeller::Local)
        );
        assert!(validate_request(&thirteen[..2], "unknown", None).is_err());
        assert!(validate_request(&thirteen[..2], "general", Some("bogus")).is_err());
    }

    fn test_label_order() -> Vec<String> {
        [
            "support",
            "recommendation",
            "claim",
            "commitment",
            "assumption",
            "hedge",
            "question",
            "padding",
            "-",
        ]
        .iter()
        .map(|name| (*name).to_owned())
        .collect()
    }

    fn probs_with(entries: &[(&str, f32)]) -> [f32; NUM_CLASSES] {
        let order = test_label_order();
        let mut probs = [0.0f32; NUM_CLASSES];
        for &(name, value) in entries {
            let idx = order.iter().position(|item| item == name).unwrap();
            probs[idx] = value;
        }
        probs
    }

    #[test]
    fn assisted_settle_keeps_unanimous_and_uses_model_only_on_splits() {
        let order = test_label_order();

        // Unanimous label is kept with 3 agreeing, even if model prefers another class.
        let unanimous = settle_assisted(
            &[Some("claim"), Some("claim"), Some("claim")],
            &probs_with(&[("support", 0.99), ("claim", 0.01)]),
            &order,
        );
        assert_eq!(
            unanimous,
            LensLabelled {
                label: Some("claim".into()),
                agreeing: 3,
                settled_by: SettledBy::Vote,
            }
        );

        // Unanimous nothing stays nothing even when the model is confident.
        let unanimous_none = settle_assisted(
            &[None, None, None],
            &probs_with(&[("support", 0.98)]),
            &order,
        );
        assert_eq!(
            unanimous_none,
            LensLabelled {
                label: None,
                agreeing: 0,
                settled_by: SettledBy::Vote,
            }
        );

        // 2-1 split overturned by the model: agreeing stays 1 (runs giving the winner).
        let overturned = settle_assisted(
            &[Some("claim"), Some("claim"), Some("support")],
            &probs_with(&[("support", 0.72), ("claim", 0.25), ("recommendation", 0.99)]),
            &order,
        );
        assert_eq!(
            overturned,
            LensLabelled {
                label: Some("support".into()),
                agreeing: 1,
                settled_by: SettledBy::Model,
            }
        );

        // 2-1 split confirmed by the model: agreeing stays 2, settled by model.
        let confirmed = settle_assisted(
            &[Some("claim"), Some("claim"), Some("support")],
            &probs_with(&[("claim", 0.65), ("support", 0.30)]),
            &order,
        );
        assert_eq!(
            confirmed,
            LensLabelled {
                label: Some("claim".into()),
                agreeing: 2,
                settled_by: SettledBy::Model,
            }
        );

        // Lone rare label with two nothings: model's rule returns the rare label (never "-").
        let lone_rare = settle_assisted(
            &[Some("assumption"), None, None],
            &probs_with(&[("-", 0.95), ("assumption", 0.02), ("claim", 0.03)]),
            &order,
        );
        assert_eq!(
            lone_rare,
            LensLabelled {
                label: Some("assumption".into()),
                agreeing: 1,
                settled_by: SettledBy::Model,
            }
        );

        // Fewer than three readable runs: two identical keeps; two different uses the model.
        assert_eq!(
            settle_assisted(
                &[Some("claim"), Some("claim")],
                &probs_with(&[("support", 0.99)]),
                &order,
            ),
            LensLabelled {
                label: Some("claim".into()),
                agreeing: 2,
                settled_by: SettledBy::Vote,
            }
        );
        assert_eq!(
            settle_assisted(
                &[Some("claim"), Some("support")],
                &probs_with(&[("support", 0.8), ("claim", 0.2)]),
                &order,
            ),
            LensLabelled {
                label: Some("support".into()),
                agreeing: 1,
                settled_by: SettledBy::Model,
            }
        );
    }

    #[test]
    fn assisted_falls_back_to_vote_for_research_and_missing_model() {
        let order = test_label_order();
        let runs = vec![
            vec![Some("assumption".into())],
            vec![None],
            vec![None],
        ];
        let probs = vec![Some(probs_with(&[("assumption", 0.95)]))];

        // General + model returns the lone rare label.
        assert_eq!(
            vote_assisted(
                &runs,
                1,
                Vocabulary::General,
                Some(ModelProbs {
                    probabilities: &probs,
                    labels: &order,
                }),
            ),
            vec![LensLabelled {
                label: Some("assumption".into()),
                agreeing: 1,
                settled_by: SettledBy::Model,
            }]
        );

        // Research vocabulary ignores the model and falls back to settle_label (drops lone rare).
        assert_eq!(
            vote_assisted(
                &runs,
                1,
                Vocabulary::Research,
                Some(ModelProbs {
                    probabilities: &probs,
                    labels: &order,
                }),
            ),
            vec![LensLabelled {
                label: None,
                agreeing: 0,
                settled_by: SettledBy::Vote,
            }]
        );

        // Missing model falls back to settle_label.
        assert_eq!(
            vote_assisted(&runs, 1, Vocabulary::General, None),
            vec![LensLabelled {
                label: None,
                agreeing: 0,
                settled_by: SettledBy::Vote,
            }]
        );
    }

    #[test]
    fn local_mode_applies_solid_and_dotted_thresholds_and_treats_dash_as_none() {
        let order = test_label_order();
        let solid_at = 0.9;
        let dotted_at = 0.5;

        assert_eq!(
            settle_local(&probs_with(&[("claim", 0.9)]), &order, solid_at, dotted_at),
            LensLabelled {
                label: Some("claim".into()),
                agreeing: 3,
                settled_by: SettledBy::Model,
            }
        );
        assert_eq!(
            settle_local(&probs_with(&[("claim", 0.95)]), &order, solid_at, dotted_at),
            LensLabelled {
                label: Some("claim".into()),
                agreeing: 3,
                settled_by: SettledBy::Model,
            }
        );
        assert_eq!(
            settle_local(&probs_with(&[("claim", 0.899)]), &order, solid_at, dotted_at),
            LensLabelled {
                label: Some("claim".into()),
                agreeing: 1,
                settled_by: SettledBy::Model,
            }
        );
        assert_eq!(
            settle_local(&probs_with(&[("support", 0.5)]), &order, solid_at, dotted_at),
            LensLabelled {
                label: Some("support".into()),
                agreeing: 1,
                settled_by: SettledBy::Model,
            }
        );
        assert_eq!(
            settle_local(&probs_with(&[("support", 0.499)]), &order, solid_at, dotted_at),
            LensLabelled {
                label: None,
                agreeing: 0,
                settled_by: SettledBy::Model,
            }
        );
        assert_eq!(
            settle_local(&probs_with(&[("-", 0.99), ("claim", 0.01)]), &order, solid_at, dotted_at),
            LensLabelled {
                label: None,
                agreeing: 0,
                settled_by: SettledBy::Model,
            }
        );

        let serialized = serde_json::to_value(&LensLabelled {
            label: Some("claim".into()),
            agreeing: 1,
            settled_by: SettledBy::Model,
        })
        .unwrap();
        assert_eq!(serialized["settledBy"], "model");
    }

    #[test]
    fn roles_parse_ignores_unknown_and_out_of_range_and_rejects_schema_or_prose() {
        let clean = r#"{"roles":[{"n":0,"role":"main"},{"n":1,"role":"main"},{"n":2,"role":"bogus"},{"n":3,"role":"key_fact"},{"n":4,"role":"supporting"},{"n":99,"role":"cornerstone"}]}"#;
        assert_eq!(
            parse_roles_reply(clean, 4),
            Some(vec![
                Some("main".into()),
                None,
                Some("key_fact".into()),
                Some("supporting".into()),
            ])
        );

        let schema_echo = r#"{"roles":[{"n":"number","role":"string"}]}"#;
        assert_eq!(parse_roles_reply(schema_echo, 4), None);

        let json_schema = r#"{"type":"object","properties":{"roles":{"type":"array"}}}"#;
        assert_eq!(parse_roles_reply(json_schema, 4), None);

        assert_eq!(parse_roles_reply("Sentence 1 is the main point.", 4), None);
        assert_eq!(parse_roles_reply(r#"{"roles":[]}"#, 2), Some(vec![None, None]));
    }

    #[test]
    fn roles_vote_keeps_a_sentence_two_runs_marked_and_drops_supporting() {
        let run = |roles: [Option<&str>; 7]| roles.map(|role| role.map(str::to_owned)).to_vec();
        let runs = vec![
            run([Some("main"), Some("cornerstone"), Some("key_fact"), Some("key_fact"), Some("supporting"), Some("main"), Some("key_fact")]),
            run([Some("main"), Some("cornerstone"), Some("key_fact"), Some("cornerstone"), Some("supporting"), Some("key_fact"), None]),
            run([None, Some("supporting"), Some("key_fact"), None, Some("supporting"), None, Some("supporting")]),
        ];
        let kept = |role: &str, agreeing| LensRoled { role: Some(role.into()), agreeing, dropped: false };
        let none = LensRoled { role: None, agreeing: 0, dropped: false };
        assert_eq!(
            vote_roles(&runs, 7),
            vec![
                kept("main", 2),
                kept("cornerstone", 2),
                kept("key_fact", 3),
                // Two runs marked it under different names: it matters, as the weaker reading.
                kept("key_fact", 2),
                none.clone(),
                // One run's main is not a main point; the sentence still carries the note.
                kept("cornerstone", 2),
                // One run alone is not agreement.
                none,
            ]
        );
    }

    #[test]
    fn roles_vote_caps_main_at_two_keeping_highest_agreement_then_earliest() {
        // Indices 0 (2), 1 (2), 2 (3), 3 (2) -> keep 2 (agreeing 3) and 0 (agreeing 2, earliest).
        let runs = vec![
            vec![
                Some("main".into()),
                Some("main".into()),
                Some("main".into()),
                Some("main".into()),
            ],
            vec![
                Some("main".into()),
                Some("main".into()),
                Some("main".into()),
                Some("main".into()),
            ],
            vec![None, None, Some("main".into()), None],
        ];
        assert_eq!(
            vote_roles(&runs, 4),
            vec![
                LensRoled { role: Some("main".into()), agreeing: 2, dropped: false },
                LensRoled { role: None, agreeing: 0, dropped: false },
                LensRoled { role: Some("main".into()), agreeing: 3, dropped: false },
                LensRoled { role: None, agreeing: 0, dropped: false },
            ]
        );
    }

    #[test]
    fn roles_settle_tolerates_one_failure_and_propagates_error_when_all_fail() {
        let pass = vec![
            Some("main".into()),
            Some("cornerstone".into()),
            Some("key_fact".into()),
        ];
        let partial = settle_passes(
            [
                PassOutcome::Parsed(pass.clone()),
                PassOutcome::Parsed(pass),
                PassOutcome::GatewayError("Temporary 503.".into()),
            ],
            3,
            "Unreadable roles.",
            vote_roles,
        )
        .unwrap();
        // Two runs that agree are enough for every role.
        assert_eq!(
            partial,
            vec![
                LensRoled { role: Some("main".into()), agreeing: 2, dropped: false },
                LensRoled { role: Some("cornerstone".into()), agreeing: 2, dropped: false },
                LensRoled { role: Some("key_fact".into()), agreeing: 2, dropped: false },
            ]
        );

        let failed = settle_passes(
            [
                PassOutcome::GatewayError("Engine Room is busy (429).".into()),
                PassOutcome::Unreadable,
                PassOutcome::GatewayError("Engine Room is busy (429).".into()),
            ],
            3,
            "Unreadable roles.",
            vote_roles,
        );
        assert_eq!(failed.unwrap_err(), "Engine Room is busy (429).");
    }

    #[test]
    fn roles_prompt_follows_the_note_shape_and_names_the_reader_only_in_notes() {
        assert_eq!(roles_system(false, "Ana Ruiz"), ROLES_SYSTEM);

        let named = roles_system(true, "Ana Ruiz");
        assert!(named.contains("The reader is Ana Ruiz, who wrote the document."));
        assert!(!named.contains(READER_SLOT));

        let unnamed = roles_system(true, "");
        assert!(unnamed.contains("The reader wrote the document."));
        assert!(!unnamed.contains(READER_SLOT));
        assert!(!unnamed.contains("The reader is"));
    }

    #[test]
    fn the_filter_drops_unwanted_lines_of_notes_only_where_the_vote_gave_a_role() {
        #[derive(serde::Deserialize)]
        struct Case {
            sentence: String,
            reader: String,
            probability: f64,
        }
        #[derive(serde::Deserialize)]
        struct Weights {
            keep_at: f64,
            parity: Vec<Case>,
        }
        // The script's own lines and numbers, as one note read by the writer they name.
        let weights: Weights = serde_json::from_str(include_str!("lens_filter.json")).unwrap();
        let reader = "Sam Okafor";
        let named: Vec<usize> = (0..weights.parity.len()).filter(|&place| weights.parity[place].reader == reader).collect();
        let kept = *named.iter().find(|&&place| weights.parity[place].probability >= weights.keep_at).unwrap();
        let turned_down = *named.iter().find(|&&place| weights.parity[place].probability < weights.keep_at).unwrap();
        let unmarked = *named.iter().rfind(|&&place| weights.parity[place].probability < weights.keep_at).unwrap();
        assert_ne!(turned_down, unmarked);

        let sentences: Vec<String> = weights.parity.iter().map(|case| case.sentence.clone()).collect();
        let voted: Vec<LensRoled> = (0..sentences.len())
            .map(|place| LensRoled {
                role: (place != unmarked).then(|| "key_fact".to_owned()),
                agreeing: if place == unmarked { 0 } else { 2 },
                dropped: false,
            })
            .collect();

        let notes = filter_roles(voted.clone(), &sentences, true, reader);
        assert!(!notes[kept].dropped, "{:?} is kept", sentences[kept]);
        assert!(notes[turned_down].dropped, "{:?} is dropped", sentences[turned_down]);
        assert_eq!(notes[turned_down].role.as_deref(), Some("key_fact"), "the vote's role stays beside the drop");
        assert_eq!(notes[turned_down].agreeing, 2);
        assert!(!notes[unmarked].dropped, "a line with no role is never dropped");

        assert_eq!(filter_roles(voted.clone(), &sentences, false, reader), voted, "prose is never filtered");
    }

    #[test]
    fn roles_rejects_over_150_sentences_and_formats_user_message() {
        let too_many: Vec<String> = (0..151).map(|i| format!("Sentence number {i} here.")).collect();
        assert!(validate_roles_request(&too_many).is_err());
        assert!(validate_roles_request(&too_many[..150]).is_ok());

        let long = "b".repeat(700);
        let msg = roles_user_message(&["Thesis sentence. [1][2]".to_owned(), long]);
        assert!(msg.starts_with("Document:\n1. Thesis sentence.\n2. "));
        assert!(msg.contains(&"b".repeat(MAX_SENTENCE_CHARS)));
        assert!(!msg.contains(&"b".repeat(MAX_SENTENCE_CHARS + 1)));
    }
}
