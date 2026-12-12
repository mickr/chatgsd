use super::{filter_roles_at, parse_roles_reply, vote_roles, LensRoled};
use crate::agent::codex::classifier;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::LazyLock;

const SYSTEM: &str = include_str!("../../../../evals/reading-lens/autoresearch/main-risk-prompt.txt");
const MAX_INPUT_SENTENCE_UTF16: usize = 8_000;
const MAX_VISIBLE_SENTENCE_UTF16: usize = 2_400;
const MAX_HEADINGS: usize = 1_000;
const SPACE: &str = r"[\t\n\r\x0b\x0c \u{00a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]";
static SPACES: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!("{SPACE}+")).unwrap());
static CITATIONS: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!(r"{SPACE}*\[[0-9]+\]")).unwrap());

#[derive(Debug, Deserialize)]
pub struct Heading {
    pub before: usize,
    pub level: u8,
    pub text: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Reading {
    #[serde(flatten)]
    pub role: LensRoled,
    pub risk_agreeing: u8,
}

fn clip_utf16(text: &str, max_units: usize) -> &str {
    let mut units = 0;
    for (idx, ch) in text.char_indices() {
        let next = units + ch.len_utf16();
        if next > max_units {
            return text[..idx].trim_end();
        }
        units = next;
    }
    text
}

fn visible(sentences: &[String]) -> Result<Vec<String>, String> {
    if sentences.iter().any(|s| s.encode_utf16().count() > MAX_INPUT_SENTENCE_UTF16) {
        return Err(format!(
            "A sentence is too long for main-idea and risk classification (over {MAX_INPUT_SENTENCE_UTF16} characters)."
        ));
    }
    Ok(sentences
        .iter()
        .map(|s| clip_utf16(CITATIONS.replace_all(s, "").trim(), MAX_VISIBLE_SENTENCE_UTF16).to_owned())
        .collect())
}

fn document(sentences: &[String], headings: &[Heading]) -> Result<String, String> {
    if headings.len() > MAX_HEADINGS || headings.iter().any(|h| h.before > sentences.len() || !(1..=6).contains(&h.level) || h.text.len() > 2400)
        || headings.windows(2).any(|pair| pair[0].before > pair[1].before) {
        return Err("The note's heading context is invalid or too large.".into());
    }
    let mut text = String::from("Document:");
    let mut headings = headings.iter().peekable();
    for i in 0..=sentences.len() {
        while let Some(h) = headings.next_if(|h| h.before == i) {
            text.push_str(&format!("\n{} {}", "#".repeat(h.level as usize), SPACES.replace_all(&h.text, " ")));
        }
        if let Some(sentence) = sentences.get(i) {
            text.push_str(&format!("\n{}. {sentence}", i + 1));
        }
    }
    Ok(text)
}

fn parse(reply: &str, sentences: &[String]) -> Option<(Vec<Option<String>>, Vec<bool>)> {
    let value: Value = serde_json::from_str(super::unfenced(reply)).ok()?;
    let roles = parse_roles_reply(reply, sentences.len())?;
    // The indexed parser keeps the first valid entry per sentence. A whole-note
    // vote must account for every row and respect the prompt's selection limits.
    let assigned = roles.iter().flatten();
    if assigned.clone().count() != value.get("roles")?.as_array()?.len()
        || assigned.clone().filter(|role| *role == "main").count() > 1
        || assigned.filter(|role| *role != "supporting").count() > 6
    {
        return None;
    }
    let mut risks = vec![false; sentences.len()];
    let mut seen = vec![false; sentences.len()];
    for row in value.get("risks")?.as_array()? {
        let n = row.get("n")?.as_u64()? as usize;
        if n == 0 || n > sentences.len() || seen[n - 1] { return None; }
        seen[n - 1] = true;
        let mut accepted = true;
        for field in ["harm", "exposure", "open"] {
            if !row.get(field)?.as_bool()? { accepted = false; break; }
        }
        if accepted {
            let evidence = row.get("evidence")?.as_str()?;
            if evidence.trim().is_empty() || !sentences[n - 1].contains(evidence) { return None; }
            risks[n - 1] = true;
        }
    }
    Some((roles, risks))
}

fn settle_at(
    replies: &[String; 3],
    sentences: &[String],
    visible: &[String],
    offset: usize,
    size: usize,
    notes: bool,
) -> Result<Vec<Reading>, String> {
    let parsed: Vec<_> = replies.iter().map(|reply| parse(reply, visible)
        .ok_or_else(|| "The classifier returned unreadable main ideas or risk checks.".to_owned()))
        .collect::<Result<_, _>>()?;
    let roles: Vec<_> = parsed.iter().map(|(roles, _)| roles.clone()).collect();
    // The evaluated filter uses an unnamed reader, including list-shaped documents.
    let mut voted = filter_roles_at(vote_roles(&roles, sentences.len()), sentences, offset, size, notes, "");
    let best = voted.iter().enumerate().filter(|(_, r)| !r.dropped && r.role.as_deref() == Some("main"))
        .max_by(|(a, left), (b, right)| left.agreeing.cmp(&right.agreeing).then_with(|| b.cmp(a)))
        .map(|(i, _)| i);
    for (i, role) in voted.iter_mut().enumerate() {
        if !role.dropped && role.role.as_deref() == Some("main") && Some(i) != best {
            role.role = None;
            role.agreeing = 0;
        }
    }
    Ok(voted.into_iter().enumerate().map(|(i, role)| Reading {
        role,
        risk_agreeing: parsed.iter().filter(|(_, risks)| risks[i]).count() as u8,
    }).collect())
}

#[cfg(test)]
fn settle(replies: &[String; 3], sentences: &[String], visible: &[String], notes: bool) -> Result<Vec<Reading>, String> {
    settle_at(replies, sentences, visible, 0, sentences.len(), notes)
}

pub(super) async fn run(
    app: &tauri::AppHandle,
    sentences: &[String],
    headings: &[Heading],
    notes: bool,
    offset: usize,
    size: usize,
) -> Result<Vec<Reading>, String> {
    let visible = visible(sentences)?;
    let document = document(&visible, headings)?;
    let (a, b, c) = tokio::try_join!(
        classifier::complete(app, SYSTEM.trim(), &document),
        classifier::complete(app, SYSTEM.trim(), &document),
        classifier::complete(app, SYSTEM.trim(), &document),
    )?;
    settle_at(&[a, b, c], sentences, &visible, offset, size, notes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn headings_and_wrapped_sentences_reach_the_classifier_intact() {
        let sentences = visible(&["The service keeps\na second copy of each record. [2]".into()]).unwrap();
        let headings = [Heading { before: 0, level: 2, text: "Chosen\tapproach".into() }, Heading { before: 1, level: 2, text: "Remaining questions".into() }];
        assert_eq!(document(&sentences, &headings).unwrap(), "Document:\n## Chosen approach\n1. The service keeps\na second copy of each record.\n## Remaining questions");
        assert!(document(&sentences, &[Heading { before: 2, level: 1, text: "Outside".into() }]).is_err());
        assert_eq!(visible(&["x".repeat(900)]).unwrap()[0].len(), 900);
        assert_eq!(visible(&["x".repeat(3_000)]).unwrap()[0].len(), MAX_VISIBLE_SENTENCE_UTF16);
        assert!(visible(&["😀".repeat(2_000)]).unwrap()[0].encode_utf16().count() <= MAX_VISIBLE_SENTENCE_UTF16);
        assert!(visible(&["x".repeat(MAX_INPUT_SENTENCE_UTF16 + 1)]).is_err());
    }

    #[test]
    fn invalid_or_duplicate_roles_cannot_cast_a_whole_note_vote() {
        let sentences = vec!["An invented review.".to_owned(); 8];
        let valid = |roles: Vec<(u8, &str)>| {
            let rows = roles
                .into_iter()
                .map(|(n, role)| serde_json::json!({ "n": n, "role": role }))
                .collect::<Vec<_>>();
            parse(
                &serde_json::json!({ "roles": rows, "risks": [] }).to_string(),
                &sentences,
            )
            .is_some()
        };
        assert!(!valid(vec![(1, "cornerstone"), (1, "main")]));
        assert!(!valid(vec![(1, "main"), (2, "main")]));
        assert!(!valid(vec![(2, "unsupported_role")]));
        assert!(!valid(vec![(9, "key_fact")]));
        assert!(!valid((1..=7).map(|n| (n, "key_fact")).collect()));
        assert!(valid(vec![(1, "main"), (2, "supporting"), (3, "key_fact")]));
    }

    #[test]
    fn risk_is_independent_of_main_and_requires_two_grounded_votes() {
        let sentences = vec!["The service loses acknowledged writes during failover.".into()];
        let yes = r#"{"roles":[{"n":1,"role":"main"}],"risks":[{"n":1,"harm":true,"exposure":true,"open":true,"evidence":"loses acknowledged writes"}]}"#.to_owned();
        let no = r#"{"roles":[{"n":1,"role":"main"}],"risks":[{"n":1,"harm":false}]}"#.to_owned();
        let result = settle(&[yes.clone(), yes.clone(), no.clone()], &sentences, &sentences, false).unwrap();
        assert_eq!(result[0].role.role.as_deref(), Some("main"));
        assert_eq!(result[0].risk_agreeing, 2);
        assert!(settle(&[yes.clone(), yes.clone(), "not JSON".into()], &sentences, &sentences, false).is_err());
        assert_eq!(settle(&[yes.clone(), no.clone(), no], &sentences, &sentences, false).unwrap()[0].risk_agreeing, 1);
        assert!(parse(&yes.replace("loses acknowledged writes", "invented evidence"), &sentences).is_none());
        assert!(parse(r#"{"roles":[],"risks":[{"n":1,"harm":false},{"n":1,"harm":false}]}"#, &sentences).is_none());
        assert!(parse(r#"{"roles":[],"risks":[{"n":1,"harm":"true"}]}"#, &sentences).is_none());
    }

    #[test]
    #[ignore = "requires a local READING_LENS_REPLAY receipt export"]
    fn replay_main_risk_receipts() {
        #[derive(Deserialize)]
        struct Case {
            id: String,
            sentences: Vec<String>,
            headings: Vec<Heading>,
            notes: bool,
            document: String,
            replies: [String; 3],
            main: Vec<usize>,
            risks: Vec<bool>,
        }
        let path = std::env::var("READING_LENS_REPLAY").expect("Set READING_LENS_REPLAY to the receipt export.");
        let cases: Vec<Case> = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        assert!(!cases.is_empty());
        for case in cases {
            let visible = visible(&case.sentences).unwrap();
            assert_eq!(document(&visible, &case.headings).unwrap(), case.document, "{}", case.id);
            let reading = settle(&case.replies, &case.sentences, &visible, case.notes).unwrap();
            let main: Vec<_> = reading.iter().enumerate()
                .filter(|(_, r)| !r.role.dropped && r.role.role.as_deref() == Some("main"))
                .map(|(i, _)| i).collect();
            assert_eq!(main, case.main, "{}", case.id);
            assert_eq!(reading.iter().map(|r| r.risk_agreeing >= 2).collect::<Vec<_>>(), case.risks, "{}", case.id);
        }
    }
}
