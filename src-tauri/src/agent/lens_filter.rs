//! The filter that drops role marks the writer is unlikely to want on notes
//! from a meeting. It is a logistic regression over eight things code can see
//! in a line, trained on the writer's verdicts by
//! `evals/reading-lens/distil/roles_filter.py`, which exports
//! `lens_filter.json`. That script computes the same eight features (`seen`),
//! and the file carries lines with the script's numbers for them, so the tests
//! here fail when the two drift apart.
use regex::Regex;
use serde::Deserialize;
use std::sync::LazyLock;

/// The features in the weights file's order: the contract with the script's `FEATURES`.
const FEATURES: [&str; 8] = [
    "place",
    "words",
    "names_reader",
    "others_task",
    "ends_on_name",
    "label",
    "figure",
    "question",
];

// The script runs Python's `re`, whose `\w` is letters, numbers and `_`, and
// whose `\s` also takes the ASCII separators U+001C to U+001F. Rust's `\w` also
// takes combining marks, so these classes are spelled out to match Python's.
static OTHERS_TASK: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:^|[^\p{L}\p{N}_])[A-Z][a-z]+ (?:to|will|is going to|owns)(?:[^\p{L}\p{N}_]|$)")
        .expect("valid others_task pattern")
});
static ENDS_ON_NAME: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\([^)]*[A-Z][a-z]+[^)]*\)[\s\x1C-\x1F]*$").expect("valid ends_on_name pattern")
});
static LABEL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Z][\p{L}\p{N}_ ]{2,25}:").expect("valid label pattern"));
static FIGURE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\d").expect("valid figure pattern"));
static WORD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[\p{L}\p{N}_]$").expect("valid word pattern"));

#[derive(Deserialize)]
struct Feature {
    name: String,
    mean: f64,
    scale: f64,
    weight: f64,
}

#[derive(Deserialize)]
struct Weights {
    version: String,
    keep_at: f64,
    intercept: f64,
    features: [Feature; FEATURES.len()],
}

static WEIGHTS: LazyLock<Weights> = LazyLock::new(|| {
    let weights: Weights =
        serde_json::from_str(include_str!("lens_filter.json")).expect("lens_filter.json holds the filter's weights");
    let names = weights.features.each_ref().map(|feature| feature.name.as_str());
    assert_eq!(names, FEATURES, "lens_filter.json must list the features in lens_filter.rs's order");
    weights
});

/// Python's `str.isspace`, which `split()` and `rstrip()` follow.
fn is_space(character: char) -> bool {
    character.is_whitespace() || ('\u{1C}'..='\u{1F}').contains(&character)
}

/// Python's `\w` for text.
fn is_word(character: char) -> bool {
    WORD.is_match(character.encode_utf8(&mut [0; 4]))
}

fn first_name(reader: &str) -> &str {
    reader.split(is_space).find(|part| !part.is_empty()).unwrap_or("")
}

/// Whether `name` occurs in `sentence` as `\b<name>\b` does in Python, trying every start.
fn names(sentence: &str, name: &str) -> bool {
    let (Some(first), Some(last)) = (name.chars().next(), name.chars().last()) else {
        return false;
    };
    sentence.char_indices().any(|(start, _)| {
        if !sentence[start..].starts_with(name) {
            return false;
        }
        let before = sentence[..start].chars().next_back().is_some_and(is_word);
        let after = sentence[start + name.len()..].chars().next().is_some_and(is_word);
        before != is_word(first) && is_word(last) != after
    })
}

fn flag(value: bool) -> f64 {
    if value {
        1.0
    } else {
        0.0
    }
}

/// The eight features of one line, in `FEATURES` order. `reader` is the writer's name as their profile has it.
fn features(sentence: &str, place: usize, size: usize, reader: &str) -> [f64; FEATURES.len()] {
    let name = first_name(reader);
    let names_reader = !name.is_empty() && names(sentence, name);
    let words = sentence.split(is_space).filter(|word| !word.is_empty()).count().max(1);
    [
        place as f64 / size.saturating_sub(1).max(1) as f64,
        (words as f64).ln(),
        flag(names_reader),
        flag(OTHERS_TASK.is_match(sentence) && !names_reader),
        flag(ENDS_ON_NAME.is_match(sentence)),
        flag(LABEL.is_match(sentence)),
        flag(FIGURE.is_match(sentence)),
        flag(sentence.trim_end_matches(is_space).ends_with('?')),
    ]
}

/// How likely the writer wants a line the vote drew, from its features.
fn probability(features: &[f64; FEATURES.len()]) -> f64 {
    let weights = &*WEIGHTS;
    let score = weights.features.iter().zip(features).fold(weights.intercept, |score, (feature, value)| {
        score + feature.weight * (value - feature.mean) / feature.scale
    });
    1.0 / (1.0 + (-score).exp())
}

/// Whether the filter keeps a line the vote drew: the line at `place` of a
/// note's `size` sentences, for the writer named `reader` (empty when unnamed).
pub fn keeps(sentence: &str, place: usize, size: usize, reader: &str) -> bool {
    probability(&features(sentence, place, size, reader)) >= WEIGHTS.keep_at
}

/// The weights' version, recorded with the writer's verdicts on what they drew.
pub fn version() -> &'static str {
    &WEIGHTS.version
}

#[cfg(test)]
mod tests {
    use super::*;

    const TOLERANCE: f64 = 1e-9;

    #[derive(Deserialize)]
    struct Case {
        sentence: String,
        place: usize,
        size: usize,
        reader: String,
        features: [f64; FEATURES.len()],
        probability: f64,
    }

    #[derive(Deserialize)]
    struct Parity {
        parity: Vec<Case>,
    }

    fn cases() -> Vec<Case> {
        serde_json::from_str::<Parity>(include_str!("lens_filter.json")).unwrap().parity
    }

    #[test]
    fn the_weights_load_with_the_features_in_order() {
        assert!(!version().is_empty());
        assert!(WEIGHTS.keep_at > 0.0 && WEIGHTS.keep_at < 1.0);
        assert!(WEIGHTS.features.iter().all(|feature| feature.scale > 0.0));
    }

    #[test]
    fn every_parity_line_gets_the_scripts_features_probability_and_decision() {
        let cases = cases();
        assert!(!cases.is_empty());
        for case in &cases {
            let seen = features(&case.sentence, case.place, case.size, &case.reader);
            for (index, (got, want)) in seen.iter().zip(&case.features).enumerate() {
                assert!(
                    (got - want).abs() < TOLERANCE,
                    "{} of {:?}: got {got}, the script has {want}",
                    FEATURES[index],
                    case.sentence
                );
            }
            let got = probability(&seen);
            assert!(
                (got - case.probability).abs() < TOLERANCE,
                "probability of {:?}: got {got}, the script has {}",
                case.sentence,
                case.probability
            );
            assert_eq!(
                keeps(&case.sentence, case.place, case.size, &case.reader),
                case.probability >= WEIGHTS.keep_at,
                "{:?}",
                case.sentence
            );
        }
    }

    #[test]
    fn the_reader_is_named_by_first_name_as_a_whole_word() {
        assert!(names("Sam to send it.", "Sam"));
        assert!(names("Ask Sam.", "Sam"));
        assert!(!names("Samantha to book it.", "Sam"));
        assert!(!names("sam to send it.", "Sam"));
        assert_eq!(first_name("  Sam\tOkafor "), "Sam");
        assert_eq!(first_name(""), "");
        let unnamed = features("Sam to send it.", 0, 1, "");
        assert_eq!(unnamed[2], 0.0, "no reader is never named");
        assert_eq!(unnamed[3], 1.0, "so the line is someone else's task");
    }

    #[test]
    fn combining_marks_and_ascii_separators_follow_python() {
        // A decomposed accent is not a word character in Python, so this is no label.
        assert_eq!(features("De\u{301}cision: keep it.", 0, 1, "")[5], 0.0);
        assert_eq!(features("D\u{e9}cision: keep it.", 0, 1, "")[5], 1.0);
        // Python splits words and trims on U+001F.
        assert_eq!(features("Is it\u{1F}done?\u{1F}", 0, 1, "")[1], 3f64.ln());
        assert_eq!(features("Is it done?\u{1F}", 0, 1, "")[7], 1.0);
        assert_eq!(features("Follow up (Ana)\u{1F}", 0, 1, "")[4], 1.0);
    }
}
