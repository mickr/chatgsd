//! Finding a referenced passage again in its file as it is now. A reference
//! carries the lines it pointed at and their opening text; when lines above
//! it were added or removed, the text finds where the passage went.

use super::chunk::{headings, SECTION_SEPARATOR};
use regex::Regex;
use std::sync::LazyLock;

/// What a reference pointed at when it was made.
pub struct Wanted<'a> {
    pub start_line: usize,
    pub end_line: usize,
    pub anchor: Option<&'a str>,
    pub section: Option<&'a str>,
}

#[derive(Debug, PartialEq)]
pub struct Located {
    pub start_line: usize,
    pub end_line: usize,
    pub total_lines: usize,
    /// The passage is no longer at the lines the reference names.
    pub relocated: bool,
}

/// Where `wanted` is in `content` now.
pub fn locate(content: &str, wanted: &Wanted) -> Located {
    let lines: Vec<&str> = content.lines().collect();
    let total = lines.len();
    let first = wanted.start_line.max(1);
    let span = wanted.end_line.max(first) - first;
    let anchor: Vec<&str> = wanted.anchor.unwrap_or("").lines().map(str::trim).filter(|line| !line.is_empty()).collect();
    let start = if anchor.is_empty() {
        None
    } else {
        Anchor::new(&lines, &anchor).find(first)
    }
    .or_else(|| wanted.section.and_then(|section| under_heading(&lines, content, section, &anchor, first, span)))
    .unwrap_or(first);
    let start = start.clamp(1, total.max(1));
    let end = (start + span).min(total.max(1));
    Located { start_line: start, end_line: end, total_lines: total, relocated: start != wanted.start_line || end != wanted.end_line }
}

/// The anchor's lines matched against the file's non-blank lines.
struct Anchor<'a> {
    lines: &'a [&'a str],
    /// 1-based numbers of the file's non-blank lines.
    filled: Vec<usize>,
    anchor: &'a [&'a str],
}

fn collapsed(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

impl<'a> Anchor<'a> {
    fn new(lines: &'a [&'a str], anchor: &'a [&'a str]) -> Self {
        let filled = (1..=lines.len()).filter(|number| !lines[number - 1].trim().is_empty()).collect();
        Self { lines, filled, anchor }
    }

    /// Whether the anchor starts at the `at`-th non-blank line. A long last
    /// anchor line was cut when it was taken, so it may match the line's start.
    fn matches(&self, at: usize, loose: bool) -> bool {
        self.anchor.iter().enumerate().all(|(k, want)| {
            let Some(number) = self.filled.get(at + k) else { return false };
            let (got, want) = if loose {
                (collapsed(self.lines[number - 1]), collapsed(want))
            } else {
                (self.lines[number - 1].trim().to_owned(), (*want).to_owned())
            };
            got == want || (k + 1 == self.anchor.len() && want.chars().count() >= 24 && got.starts_with(&want))
        })
    }

    /// The anchor's line: at `first` if it is still there, otherwise the nearest
    /// exact match, otherwise the nearest match ignoring spacing.
    fn find(&self, first: usize) -> Option<usize> {
        if let Some(at) = self.filled.iter().position(|number| *number == first) {
            if self.matches(at, false) {
                return Some(first);
            }
        }
        [false, true].into_iter().find_map(|loose| {
            (0..self.filled.len())
                .filter(|at| self.matches(*at, loose))
                .map(|at| self.filled[at])
                .min_by_key(|number| number.abs_diff(first))
        })
    }
}

fn words(text: &str) -> Vec<String> {
    text.split(|c: char| !c.is_alphanumeric()).filter(|word| word.len() > 1).map(str::to_lowercase).collect()
}

/// The best window of the passage's length under the heading the section ends
/// with: the one sharing the most words with the anchor, or the heading itself.
fn under_heading(lines: &[&str], content: &str, section: &str, anchor: &[&str], first: usize, span: usize) -> Option<usize> {
    let name = section.rsplit(SECTION_SEPARATOR).next()?.trim();
    let all = headings(content);
    let wanted: Vec<String> = words(&anchor.join(" "));
    all.iter()
        .enumerate()
        .filter(|(_, (_, _, text))| text.eq_ignore_ascii_case(name))
        .flat_map(|(index, &(line, level, _))| {
            let end = all[index + 1..].iter().find(|(_, other, _)| *other <= level).map_or(lines.len(), |(next, _, _)| next - 1);
            (line..=end.max(line)).map(move |start| (line, start, end))
        })
        .map(|(heading, start, end)| {
            let window = &lines[start - 1..(start + span).min(end).max(start)];
            let text = words(&window.join(" "));
            let shared = wanted.iter().filter(|word| text.contains(word)).count();
            (shared, std::cmp::Reverse(start.abs_diff(first)), std::cmp::Reverse(start - heading), start)
        })
        .max()
        .map(|(.., start)| start)
}

/// `start..=end` as numbered lines (`12: text`), the gutter every read in the app uses.
pub fn numbered(content: &str, start: usize, end: usize) -> String {
    content
        .lines()
        .enumerate()
        .skip(start.saturating_sub(1))
        .take((end + 1).saturating_sub(start.max(1)))
        .map(|(index, line)| format!("{}: {line}", index + 1))
        .collect::<Vec<_>>()
        .join("\n")
}

static TOKEN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^@\[([^\]\n]+)#L(\d+)(?:-L?(\d+))?\]$").expect("valid reference token pattern"));

/// `@[Label#L12-19]` (or `#L12`) as its label and line range.
pub fn parse_token(token: &str) -> Option<(&str, usize, usize)> {
    let caps = TOKEN.captures(token.trim())?;
    let start: usize = caps.get(2)?.as_str().parse().ok()?;
    let end = caps.get(3).and_then(|m| m.as_str().parse().ok()).unwrap_or(start);
    Some((caps.get(1)?.as_str().trim(), start, end.max(start)))
}

#[cfg(test)]
mod tests {
    use super::*;

    const DOC: &str = "# Guide\n\n## Install\n\nRun the installer.\nRestart the app.\n\n## Sign-in\n\nUse your company account.\nAsk IT for a token.\n";

    fn wanted<'a>(start: usize, end: usize, anchor: &'a str, section: Option<&'a str>) -> Wanted<'a> {
        Wanted { start_line: start, end_line: end, anchor: Some(anchor), section }
    }

    #[test]
    fn a_passage_still_in_place_keeps_its_lines() {
        let found = locate(DOC, &wanted(8, 11, "## Sign-in\nUse your company account.", None));
        assert_eq!(found, Located { start_line: 8, end_line: 11, total_lines: 11, relocated: false });
    }

    #[test]
    fn lines_added_above_move_the_passage_down() {
        let edited = DOC.replace("Restart the app.\n", "Restart the app.\nCheck the version.\n\nThen log out.\n");
        let found = locate(&edited, &wanted(8, 11, "## Sign-in\nUse your company account.", None));
        assert_eq!(found, Located { start_line: 11, end_line: 14, total_lines: 14, relocated: true });
        assert_eq!(numbered(&edited, found.start_line, found.end_line), "11: ## Sign-in\n12: \n13: Use your company account.\n14: Ask IT for a token.");
    }

    #[test]
    fn lines_removed_above_move_it_up_and_spacing_changes_still_match() {
        let edited = DOC.replace("Run the installer.\nRestart the app.\n\n", "").replace("Use your company account.", "Use  your company   account.");
        let found = locate(&edited, &wanted(8, 11, "## Sign-in\nUse your company account.", None));
        assert_eq!((found.start_line, found.end_line, found.relocated), (5, 8, true));
    }

    #[test]
    fn a_rewritten_passage_is_found_under_its_heading() {
        let edited = DOC.replace("## Install\n\nRun the installer.\nRestart the app.\n\n", "").replace("Use your company account.", "Sign in with the company account.");
        let found = locate(&edited, &wanted(8, 9, "Use your company account.\nAsk IT for a token.", Some("Guide › Sign-in")));
        assert_eq!(numbered(&edited, found.start_line, found.end_line), "5: Sign in with the company account.\n6: Ask IT for a token.");
        assert!(found.relocated);
    }

    #[test]
    fn a_reference_past_the_end_is_clamped() {
        let found = locate("one\ntwo\nthree", &Wanted { start_line: 9, end_line: 12, anchor: None, section: None });
        assert_eq!(found, Located { start_line: 3, end_line: 3, total_lines: 3, relocated: true });
        assert_eq!(locate("", &Wanted { start_line: 1, end_line: 1, anchor: None, section: None }).total_lines, 0);
    }

    #[test]
    fn tokens_parse_with_one_line_or_a_range() {
        assert_eq!(parse_token("@[Handbook › Sign-in#L12-19]"), Some(("Handbook › Sign-in", 12, 19)));
        assert_eq!(parse_token("@[Docs/Setup#L12-L19]"), Some(("Docs/Setup", 12, 19)));
        assert_eq!(parse_token(" @[Plan#L4] "), Some(("Plan", 4, 4)));
        assert_eq!(parse_token("@[Plan]"), None);
        assert_eq!(parse_token("@Plan#L4"), None);
    }
}
