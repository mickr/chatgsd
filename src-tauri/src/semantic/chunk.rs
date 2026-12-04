//! Markdown cut into passages: runs of prose, lists, tables or code under one
//! heading, each with the exact 1-based lines it spans in the file.

use regex::Regex;
use std::sync::LazyLock;

/// A passage grows until its body would pass either limit; a heading starts a new one.
const MAX_LINES: usize = 16;
const MAX_CHARS: usize = 900;
const SNIPPET_CHARS: usize = 200;
/// The lines that find a passage again after its file changes.
const ANCHOR_LINES: usize = 3;
const ANCHOR_CHARS: usize = 240;
pub const SECTION_SEPARATOR: &str = " › ";

/// One passage of a markdown file.
#[derive(Debug, Clone, PartialEq)]
pub struct Chunk {
    /// The headings it sits under, outermost first, joined by ` › `.
    pub section: Option<String>,
    /// 1-based and inclusive, counted in the file as saved, frontmatter included.
    pub start_line: usize,
    pub end_line: usize,
    /// A plain-text preview of its body.
    pub snippet: String,
    /// Its first non-empty lines, verbatim, joined by newlines.
    pub anchor: String,
    /// Its lines, for embedding.
    pub text: String,
}

/// A line's place in the markdown structure.
#[derive(Debug, PartialEq)]
enum Line<'a> {
    Blank,
    Heading { level: usize, text: &'a str },
    /// Prose, a list item, a table row, or anything inside a code fence.
    Body,
}

/// Walks the lines of a file, following frontmatter, code fences and the heading trail.
struct Scanner {
    fence: Option<(char, usize)>,
    in_frontmatter: bool,
    /// (level, text) of the headings above the current line.
    trail: Vec<(usize, String)>,
}

impl Scanner {
    fn new(first_line: Option<&str>) -> Self {
        Self {
            fence: None,
            in_frontmatter: first_line.is_some_and(|line| line.trim_end() == "---"),
            trail: Vec::new(),
        }
    }

    /// Classifies line `number` (1-based), updating the trail when it is a heading.
    /// Frontmatter lines come back as `None`.
    fn next<'a>(&mut self, number: usize, line: &'a str) -> Option<Line<'a>> {
        if self.in_frontmatter {
            if number > 1 && matches!(line.trim_end(), "---" | "...") {
                self.in_frontmatter = false;
            }
            return None;
        }
        let trimmed = line.trim();
        if let Some((mark, length)) = self.fence {
            if fence_marker(trimmed).is_some_and(|(m, l)| m == mark && l >= length && trimmed.trim_start_matches(mark).trim().is_empty()) {
                self.fence = None;
            }
            return Some(Line::Body);
        }
        if trimmed.is_empty() {
            return Some(Line::Blank);
        }
        if let Some(marker) = fence_marker(trimmed) {
            self.fence = Some(marker);
            return Some(Line::Body);
        }
        if let Some((level, text)) = heading(line) {
            while self.trail.last().is_some_and(|(above, _)| *above >= level) {
                self.trail.pop();
            }
            self.trail.push((level, text.to_owned()));
            return Some(Line::Heading { level, text });
        }
        Some(Line::Body)
    }

    /// The trail as a breadcrumb, leaving out a top-level heading that only repeats the title.
    fn section(&self, title: &str) -> Option<String> {
        let skip = self
            .trail
            .first()
            .is_some_and(|(level, text)| *level == 1 && text.trim().eq_ignore_ascii_case(title.trim()));
        let names: Vec<&str> = self
            .trail
            .iter()
            .skip(usize::from(skip))
            .map(|(_, text)| text.as_str())
            .filter(|text| !text.is_empty())
            .collect();
        (!names.is_empty()).then(|| names.join(SECTION_SEPARATOR))
    }
}

/// ```` ``` ```` or `~~~` (three or more) opening a line.
fn fence_marker(trimmed: &str) -> Option<(char, usize)> {
    let mark = trimmed.chars().next().filter(|c| *c == '`' || *c == '~')?;
    let length = trimmed.chars().take_while(|c| *c == mark).count();
    (length >= 3).then_some((mark, length))
}

/// An ATX heading: up to three spaces, one to six `#`, then a space or the line's end.
fn heading(line: &str) -> Option<(usize, &str)> {
    let indent = line.len() - line.trim_start_matches(' ').len();
    if indent > 3 {
        return None;
    }
    let rest = &line[indent..];
    let level = rest.chars().take_while(|c| *c == '#').count();
    if !(1..=6).contains(&level) {
        return None;
    }
    let after = &rest[level..];
    if !after.is_empty() && !after.starts_with([' ', '\t']) {
        return None;
    }
    // A closing run of `#` counts only after a space: `## C#` keeps its `#`.
    let text = after.trim();
    let text = match text.trim_end_matches('#') {
        "" => "",
        open if open.ends_with([' ', '\t']) => open.trim_end(),
        _ => text,
    };
    Some((level, text))
}

/// Every heading outside frontmatter and code: (line, level, text).
pub fn headings(content: &str) -> Vec<(usize, usize, String)> {
    let mut scanner = Scanner::new(content.lines().next());
    content
        .lines()
        .enumerate()
        .filter_map(|(index, line)| match scanner.next(index + 1, line) {
            Some(Line::Heading { level, text }) => Some((index + 1, level, text.to_owned())),
            _ => None,
        })
        .collect()
}

/// The headings above `line` (1-based) in `content`, as a breadcrumb.
pub fn section_at(content: &str, title: &str, line: usize) -> Option<String> {
    let mut lines = content.lines();
    let mut scanner = Scanner::new(content.lines().next());
    for number in 1..=line {
        let Some(text) = lines.next() else { break };
        scanner.next(number, text);
    }
    scanner.section(title)
}

/// A passage being built.
struct Group {
    start: usize,
    end: usize,
    section: Option<String>,
    /// Holds only headings so far, so the next heading or body joins it.
    headings_only: bool,
    body_lines: usize,
    body_chars: usize,
    /// Line numbers of its non-blank body lines, for the snippet.
    body: Vec<usize>,
    /// Line numbers of its heading lines, for a snippet when there is no body.
    headings: Vec<usize>,
}

impl Group {
    fn new(start: usize, section: Option<String>) -> Self {
        Self { start, end: start, section, headings_only: true, body_lines: 0, body_chars: 0, body: Vec::new(), headings: Vec::new() }
    }

    fn has_room(&self, block: &Block) -> bool {
        self.headings_only || (self.body_lines + block.lines.len() <= MAX_LINES && self.body_chars + block.chars <= MAX_CHARS)
    }
}

/// Consecutive body lines: a paragraph, a list, a table, or a whole code fence.
struct Block {
    /// 1-based line numbers.
    lines: Vec<usize>,
    chars: usize,
    section: Option<String>,
}

impl Block {
    /// Pieces that each fit in a passage on their own.
    fn pieces(self, text: &[&str]) -> Vec<Block> {
        let mut pieces = Vec::new();
        let mut piece = Block { lines: Vec::new(), chars: 0, section: self.section.clone() };
        for number in self.lines {
            let chars = text[number - 1].chars().count();
            if !piece.lines.is_empty() && (piece.lines.len() == MAX_LINES || piece.chars + chars > MAX_CHARS) {
                let section = piece.section.clone();
                pieces.push(std::mem::replace(&mut piece, Block { lines: Vec::new(), chars: 0, section }));
            }
            piece.lines.push(number);
            piece.chars += chars;
        }
        pieces.push(piece);
        pieces
    }
}

enum Part {
    Heading { line: usize, section: Option<String> },
    Body(Block),
}

/// The file's headings and body blocks in order, without frontmatter or blank lines.
fn parts(lines: &[&str], title: &str) -> Vec<Part> {
    let mut scanner = Scanner::new(lines.first().copied());
    let mut parts = Vec::new();
    let mut block: Option<Block> = None;
    for (index, line) in lines.iter().enumerate() {
        let number = index + 1;
        match scanner.next(number, line) {
            None | Some(Line::Blank) => parts.extend(block.take().map(Part::Body)),
            Some(Line::Heading { .. }) => {
                parts.extend(block.take().map(Part::Body));
                parts.push(Part::Heading { line: number, section: scanner.section(title) });
            }
            Some(Line::Body) => {
                let block = block.get_or_insert_with(|| Block { lines: Vec::new(), chars: 0, section: scanner.section(title) });
                block.lines.push(number);
                block.chars += line.chars().count();
            }
        }
    }
    parts.extend(block.map(Part::Body));
    parts
}

/// The file's passages in order. `title` keeps a top-level heading that repeats it out of breadcrumbs.
pub fn chunk_markdown(content: &str, title: &str) -> Vec<Chunk> {
    let lines: Vec<&str> = content.lines().collect();
    let mut groups: Vec<Group> = Vec::new();
    let mut current: Option<Group> = None;
    for part in parts(&lines, title) {
        match part {
            Part::Heading { line, section } => {
                match current.as_mut() {
                    Some(group) if group.headings_only => {
                        group.end = line;
                        group.section = section;
                    }
                    _ => {
                        groups.extend(current.take());
                        current = Some(Group::new(line, section));
                    }
                }
                current.as_mut().expect("a group holds the heading").headings.push(line);
            }
            Part::Body(block) => {
                for piece in block.pieces(&lines) {
                    if !current.as_ref().is_some_and(|group| group.has_room(&piece)) {
                        groups.extend(current.take());
                        current = Some(Group::new(piece.lines[0], piece.section.clone()));
                    }
                    let group = current.as_mut().expect("a group takes the piece");
                    group.headings_only = false;
                    group.end = *piece.lines.last().expect("a piece has lines");
                    group.body_lines += piece.lines.len();
                    group.body_chars += piece.chars;
                    group.body.extend(piece.lines.iter().copied().filter(|number| !lines[number - 1].trim().is_empty()));
                }
            }
        }
    }
    groups.extend(current);
    groups.into_iter().map(|group| finish(&lines, group)).collect()
}

fn finish(lines: &[&str], group: Group) -> Chunk {
    let span = &lines[group.start - 1..group.end];
    let source = if group.body.is_empty() { &group.headings } else { &group.body };
    let mut snippet = String::new();
    for number in source {
        let plain = plain_line(lines[number - 1]);
        if plain.is_empty() {
            continue;
        }
        if !snippet.is_empty() {
            snippet.push(' ');
        }
        snippet.push_str(&plain);
        if snippet.chars().count() >= SNIPPET_CHARS {
            break;
        }
    }
    Chunk {
        section: group.section,
        start_line: group.start,
        end_line: group.end,
        snippet: clip(&snippet, SNIPPET_CHARS),
        anchor: anchor(span),
        text: span.join("\n"),
    }
}

/// Up to three non-empty lines from the top, verbatim, within the character budget.
/// A first line longer than the budget is cut, and matching treats it as a prefix.
fn anchor(span: &[&str]) -> String {
    let mut taken: Vec<String> = Vec::new();
    let mut used = 0;
    for line in span.iter().map(|line| line.trim()).filter(|line| !line.is_empty()).take(ANCHOR_LINES) {
        let length = line.chars().count();
        if taken.is_empty() && length > ANCHOR_CHARS {
            taken.push(line.chars().take(ANCHOR_CHARS).collect());
            break;
        }
        if used + length > ANCHOR_CHARS {
            break;
        }
        used += length;
        taken.push(line.to_owned());
    }
    taken.join("\n")
}

static LINK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"!?\[([^\]]*)\]\([^)]*\)").expect("valid link pattern"));
static WIKILINK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\[\[([^\]|]+)(?:\|([^\]]+))?\]\]").expect("valid wikilink pattern"));
static MARKER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:#{1,6}\s+|>\s*|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)+").expect("valid marker pattern"));

/// A markdown line as a reader sees it: no list or quote markers, emphasis, or link targets.
pub fn plain_line(line: &str) -> String {
    let text = MARKER.replace(line.trim(), "");
    let text = WIKILINK.replace_all(&text, |caps: &regex::Captures| caps.get(2).or(caps.get(1)).map_or("", |m| m.as_str()).to_owned());
    let text = LINK.replace_all(&text, "$1");
    let text: String = text.chars().filter(|c| !matches!(c, '*' | '`' | '|')).collect();
    let text = text.replace("__", "");
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub fn clip(text: &str, chars: usize) -> String {
    if text.chars().count() <= chars {
        return text.to_owned();
    }
    let cut: String = text.chars().take(chars.saturating_sub(1)).collect();
    format!("{}…", cut.trim_end())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spans(chunks: &[Chunk]) -> Vec<(usize, usize, Option<&str>)> {
        chunks.iter().map(|chunk| (chunk.start_line, chunk.end_line, chunk.section.as_deref())).collect()
    }

    #[test]
    fn passages_keep_exact_lines_and_heading_breadcrumbs() {
        let doc = "# Handbook\n\nWelcome to the team.\n\n## Sign-in\n\nUse the company account.\nAsk IT for access.\n\n### Two-factor\n\nScan the code.\n\n## Releases\n\nShip on Fridays.\n";
        let chunks = chunk_markdown(doc, "Handbook");
        assert_eq!(
            spans(&chunks),
            [
                (1, 3, None),
                (5, 8, Some("Sign-in")),
                (10, 12, Some("Sign-in › Two-factor")),
                (14, 16, Some("Releases")),
            ]
        );
        let lines: Vec<&str> = doc.lines().collect();
        for chunk in &chunks {
            assert_eq!(chunk.text, lines[chunk.start_line - 1..chunk.end_line].join("\n"));
        }
        assert_eq!(chunks[1].snippet, "Use the company account. Ask IT for access.");
        assert_eq!(chunks[1].anchor, "## Sign-in\nUse the company account.\nAsk IT for access.");
    }

    #[test]
    fn a_title_heading_stays_in_breadcrumbs_when_it_is_not_the_title() {
        let chunks = chunk_markdown("# Overview\n\nText.\n\n## Detail\n\nMore.", "Project plan");
        assert_eq!(spans(&chunks), [(1, 3, Some("Overview")), (5, 7, Some("Overview › Detail"))]);
    }

    #[test]
    fn hashes_inside_code_fences_and_frontmatter_are_not_headings() {
        let doc = "---\ntitle: Build\ntags: [ops]\n---\n# Build\n\n## Script\n\n```bash\n# not a heading\nmake release\n\n# still code\n```\n\n~~~\n## nor this\n~~~\n\nAfter the code.";
        let chunks = chunk_markdown(doc, "Build");
        assert_eq!(spans(&chunks), [(5, 20, Some("Script"))]);
        assert!(chunks[0].text.contains("# not a heading"));
        assert_eq!(section_at(doc, "Build", 13), Some("Script".into()), "the trail ignores code");
        assert_eq!(section_at(doc, "Build", 2), None, "frontmatter sits above every heading");
    }

    #[test]
    fn long_runs_split_at_the_line_limit_and_keep_their_section() {
        let body: Vec<String> = (1..=40).map(|n| format!("- item {n}")).collect();
        let doc = format!("## List\n{}", body.join("\n"));
        let chunks = chunk_markdown(&doc, "Note");
        assert_eq!(spans(&chunks), [(1, 17, Some("List")), (18, 33, Some("List")), (34, 41, Some("List"))]);
    }

    #[test]
    fn a_heading_with_nothing_under_it_joins_the_next_heading() {
        let chunks = chunk_markdown("# Plan\n\n## Goals\n\nGrow.", "Plan");
        assert_eq!(spans(&chunks), [(1, 5, Some("Goals"))]);
        assert_eq!(chunks[0].snippet, "Grow.");
    }

    #[test]
    fn snippets_read_as_plain_text_and_anchors_stay_verbatim() {
        let doc = "- [x] Read **the** [guide](https://example.com) and [[Setup|setup notes]]\n> `code` quote";
        let chunk = &chunk_markdown(doc, "T")[0];
        assert_eq!(chunk.snippet, "Read the guide and setup notes code quote");
        assert_eq!(chunk.anchor, "- [x] Read **the** [guide](https://example.com) and [[Setup|setup notes]]\n> `code` quote");
        let long = "word ".repeat(100);
        assert_eq!(chunk_markdown(&long, "T")[0].anchor.chars().count(), ANCHOR_CHARS);
    }

    #[test]
    fn headings_need_a_space_and_at_most_six_marks() {
        assert_eq!(heading("## Title ##"), Some((2, "Title")));
        assert_eq!(heading("#hashtag"), None);
        assert_eq!(heading("####### seven"), None);
        assert_eq!(heading("    # indented code"), None);
        assert_eq!(heading("#"), Some((1, "")));
    }
}
