//! Text to vectors. On macOS the words' meaning comes from Apple's
//! NaturalLanguage word embeddings, with a small hashed subspace of stems and
//! character trigrams so identifiers, acronyms and unknown words still match.
//! Elsewhere (and when NaturalLanguage is unavailable) a pure-Rust hashed
//! embedder of stems, word pairs and character n-grams stands in.

use rust_stemmers::{Algorithm, Stemmer};
use std::collections::HashMap;
use std::sync::{LazyLock, OnceLock};

/// A word of a passage or a query, with how much it counts.
#[derive(Debug, Clone, PartialEq)]
pub struct Term {
    /// Lowercase, as written.
    pub word: String,
    /// Its Snowball stem: what lexical matching compares.
    pub stem: String,
    pub weight: f32,
}

const STOP_WORDS: &[&str] = &[
    "a", "about", "all", "also", "an", "and", "any", "are", "as", "at", "be", "been", "but", "by", "can", "could", "did",
    "do", "does", "for", "from", "had", "has", "have", "he", "her", "his", "how", "i", "if", "in", "into", "is", "it",
    "its", "me", "my", "no", "not", "of", "on", "or", "our", "she", "so", "than", "that", "the", "their", "them", "then",
    "there", "these", "they", "this", "those", "to", "was", "we", "were", "what", "when", "where", "which", "who", "will",
    "with", "would", "you", "your",
];

static STEMMER: LazyLock<Stemmer> = LazyLock::new(|| Stemmer::create(Algorithm::English));

pub fn is_stop_word(word: &str) -> bool {
    STOP_WORDS.binary_search(&word).is_ok()
}

pub fn stem(word: &str) -> String {
    STEMMER.stem(word).into_owned()
}

/// The parts of one identifier-like word: `getUserName` → get, User, Name; `XMLParser` → XML, Parser.
fn camel_parts(word: &str) -> Vec<&str> {
    let chars: Vec<(usize, char)> = word.char_indices().collect();
    let mut parts = Vec::new();
    let mut start = 0;
    for i in 1..chars.len() {
        let (at, c) = chars[i];
        let previous = chars[i - 1].1;
        let next_lower = chars.get(i + 1).is_some_and(|(_, n)| n.is_lowercase());
        let boundary = c.is_uppercase() && (previous.is_lowercase() || (previous.is_uppercase() && next_lower));
        if boundary {
            parts.push(&word[start..at]);
            start = at;
        }
    }
    parts.push(&word[start..]);
    parts
}

/// The terms of `text`, in reading order, each counting `weight`. Words split
/// at camelCase, `snake_case` and `kebab-case`; an identifier also counts
/// whole (`sign-in` gives sign, in and signin) so typing it either way finds it.
pub fn terms(text: &str, weight: f32, out: &mut Vec<Term>) {
    for raw in text.split(|c: char| !(c.is_alphanumeric() || c == '_' || c == '-')) {
        let word = raw.trim_matches(['_', '-']);
        if word.is_empty() {
            continue;
        }
        let parts: Vec<&str> = word.split(['_', '-']).filter(|part| !part.is_empty()).flat_map(camel_parts).collect();
        for part in &parts {
            push(part, weight, out);
        }
        if parts.len() > 1 {
            push(&parts.concat(), weight, out);
        }
    }
}

fn push(part: &str, weight: f32, out: &mut Vec<Term>) {
    let word = part.to_lowercase();
    if word.chars().count() < 2 || is_stop_word(&word) {
        return;
    }
    let stem = stem(&word);
    out.push(Term { word, stem, weight });
}

/// Turns terms into one unit vector.
pub trait Embedder: Send + Sync {
    /// Names the vector space, so a cache built by another embedder is never mixed in.
    fn id(&self) -> &'static str;
    fn dim(&self) -> usize;
    /// The unit vector for `terms` (all zeros when nothing in them is known).
    fn embed(&self, terms: &[Term]) -> Vec<f32>;
    /// Where text in general sits in this space, if it leans anywhere: the
    /// center a small corpus starts from before it has its own.
    fn prior_center(&self) -> Option<&[f32]> {
        None
    }
    /// The share of `terms`' weight whose meaning this embedder knows. A query
    /// of mostly unknown words matches by meaning only as far as it was understood.
    fn understood(&self, _terms: &[Term]) -> f32 {
        1.0
    }
}

/// Each distinct word once, its weights summed and dampened so repeats count less.
fn tallied(terms: &[Term]) -> Vec<(&Term, f32)> {
    let mut seen: HashMap<&str, usize> = HashMap::new();
    let mut tally: Vec<(&Term, f32)> = Vec::new();
    for term in terms {
        match seen.get(term.word.as_str()) {
            Some(&index) => tally[index].1 += term.weight,
            None => {
                seen.insert(&term.word, tally.len());
                tally.push((term, term.weight));
            }
        }
    }
    for (_, weight) in &mut tally {
        if *weight > 1.0 {
            *weight = 1.0 + weight.ln();
        }
    }
    tally
}

fn fnv(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3))
}

/// Adds `weight` to `key`'s signed bucket, so unrelated collisions cancel out on average.
fn add_hashed(out: &mut [f32], key: &str, weight: f32) {
    let hash = fnv(key);
    let sign = if hash >> 63 == 0 { 1.0 } else { -1.0 };
    out[(hash % out.len() as u64) as usize] += sign * weight;
}

fn char_grams(word: &str, n: usize, mut each: impl FnMut(&str)) {
    let padded: Vec<char> = format!("<{word}>").chars().collect();
    if padded.len() <= n {
        each(&padded.iter().collect::<String>());
        return;
    }
    for window in padded.windows(n) {
        each(&window.iter().collect::<String>());
    }
}

/// Stems, character n-grams and (optionally) adjacent stem pairs, hashed into `out`.
fn hashed_features(terms: &[Term], out: &mut [f32], gram_sizes: &[usize], pairs: bool) {
    for (term, weight) in tallied(terms) {
        add_hashed(out, &format!("w:{}", term.stem), weight);
        for &n in gram_sizes {
            let mut grams = Vec::new();
            char_grams(&term.word, n, |gram| grams.push(format!("{n}:{gram}")));
            let share = 0.6 * weight / (grams.len() as f32).sqrt();
            for gram in grams {
                add_hashed(out, &gram, share);
            }
        }
    }
    if pairs {
        for pair in terms.windows(2) {
            add_hashed(out, &format!("p:{} {}", pair[0].stem, pair[1].stem), 0.7 * pair[0].weight.min(pair[1].weight));
        }
    }
}

pub fn normalize(vector: &mut [f32]) -> f32 {
    let norm = vector.iter().map(|x| x * x).sum::<f32>().sqrt();
    if norm > 0.0 {
        vector.iter_mut().for_each(|x| *x /= norm);
    }
    norm
}

pub fn dot(a: &[f32], b: &[f32]) -> f32 {
    a.iter().zip(b).map(|(x, y)| x * y).sum()
}

/// Hashed stems, word pairs and character 3- and 4-grams: matches shared words
/// and shared word roots anywhere, without a model.
pub struct Portable;

const PORTABLE_DIM: usize = 256;

impl Embedder for Portable {
    fn id(&self) -> &'static str {
        "portable-hybrid-v1"
    }

    fn dim(&self) -> usize {
        PORTABLE_DIM
    }

    fn embed(&self, terms: &[Term]) -> Vec<f32> {
        let mut vector = vec![0.0; PORTABLE_DIM];
        hashed_features(terms, &mut vector, &[3, 4], true);
        normalize(&mut vector);
        vector
    }
}

/// The best embedder this machine has, chosen once.
pub fn system() -> &'static dyn Embedder {
    static CHOSEN: OnceLock<Box<dyn Embedder>> = OnceLock::new();
    CHOSEN
        .get_or_init(|| {
            #[cfg(target_os = "macos")]
            if let Some(natural) = natural_language::NaturalLanguage::new() {
                return Box::new(natural);
            }
            Box::new(Portable)
        })
        .as_ref()
}

/// Dictionary forms to try when a word itself has no vector: `configuring` → configure.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn lookup_forms(word: &str) -> Vec<String> {
    let mut forms = vec![word.to_owned()];
    let mut strip = |suffix: &str, replacements: &[&str]| {
        if let Some(root) = word.strip_suffix(suffix).filter(|root| root.chars().count() >= 3) {
            forms.extend(replacements.iter().map(|end| format!("{root}{end}")));
        }
    };
    strip("ation", &["ate", "e", ""]);
    strip("ies", &["y"]);
    strip("ing", &["", "e"]);
    strip("ed", &["", "e"]);
    strip("es", &["e", ""]);
    strip("s", &[""]);
    forms
}

#[cfg(target_os = "macos")]
mod natural_language {
    use super::{hashed_features, lookup_forms, normalize, tallied, terms, Embedder, Term};
    use objc2::rc::{autoreleasepool, Retained};
    use objc2::runtime::{AnyClass, AnyObject};
    use objc2::msg_send;
    use objc2_foundation::NSString;
    use std::collections::HashMap;
    use std::sync::{Mutex, OnceLock};

    #[link(name = "NaturalLanguage", kind = "framework")]
    extern "C" {}

    /// Room for any word vector NaturalLanguage might return.
    const MAX_DIM: usize = 512;
    /// Everyday words whose average stands for English in general. Word
    /// vectors share a strong common direction; this finds it without a corpus.
    const EVERYDAY: &str = "people time work day home world life family money water food school city house friends \
        business story music car health weather morning game week news government country market history book \
        plan team meeting idea question answer change problem result project report place group company system";
    /// How far an average passage leans along that direction (measured on real notes: about 0.85).
    const PRIOR_LENGTH: f32 = 0.8;
    const HASHED_DIM: usize = 64;
    /// Shares of the cosine that come from meaning and from spelling.
    const MEANING_SHARE: f32 = 0.78;

    struct Model {
        embedding: Retained<AnyObject>,
        /// Each word crosses into Objective-C at most once; `None` is a word it doesn't know.
        words: HashMap<String, Option<Box<[f32]>>>,
    }

    // NLEmbedding is used only behind the mutex, one call at a time.
    unsafe impl Send for Model {}

    impl Model {
        fn vector(&mut self, word: &str, dim: usize) -> Option<&[f32]> {
            if !self.words.contains_key(word) {
                let found = lookup_forms(word).iter().find_map(|form| self.fetch(form, dim));
                self.words.insert(word.to_owned(), found);
            }
            self.words.get(word).and_then(|vector| vector.as_deref())
        }

        fn fetch(&self, word: &str, dim: usize) -> Option<Box<[f32]>> {
            let mut buffer = [0f32; MAX_DIM];
            let text = NSString::from_str(word);
            let found: bool = unsafe { msg_send![&*self.embedding, getVector: buffer.as_mut_ptr(), forString: &*text] };
            if !found {
                return None;
            }
            let mut vector = buffer[..dim].to_vec();
            (normalize(&mut vector) > 0.0).then(|| vector.into_boxed_slice())
        }
    }

    pub struct NaturalLanguage {
        dim: usize,
        model: Mutex<Model>,
        prior: OnceLock<Vec<f32>>,
    }

    impl NaturalLanguage {
        pub fn new() -> Option<Self> {
            autoreleasepool(|_| {
                let class = AnyClass::get(c"NLEmbedding")?;
                let language = NSString::from_str("en");
                let embedding: Option<Retained<AnyObject>> = unsafe { msg_send![class, wordEmbeddingForLanguage: &*language] };
                let embedding = embedding?;
                let dim: usize = unsafe { msg_send![&*embedding, dimension] };
                (dim > 0 && dim <= MAX_DIM).then(|| Self { dim, model: Mutex::new(Model { embedding, words: HashMap::new() }), prior: OnceLock::new() })
            })
        }
    }

    impl Embedder for NaturalLanguage {
        fn id(&self) -> &'static str {
            "macos-nl-hybrid-v1"
        }

        fn dim(&self) -> usize {
            self.dim + HASHED_DIM
        }

        fn embed(&self, terms: &[Term]) -> Vec<f32> {
            let mut meaning = vec![0.0; self.dim];
            autoreleasepool(|_| {
                let mut model = self.model.lock().expect("embedding model lock");
                for (term, weight) in tallied(terms) {
                    if let Some(vector) = model.vector(&term.word, self.dim) {
                        meaning.iter_mut().zip(vector).for_each(|(sum, x)| *sum += weight * x);
                    }
                }
            });
            let mut spelling = vec![0.0; HASHED_DIM];
            hashed_features(terms, &mut spelling, &[3], false);
            let has_meaning = normalize(&mut meaning) > 0.0;
            normalize(&mut spelling);
            let (a, b) = if has_meaning { (MEANING_SHARE.sqrt(), (1.0 - MEANING_SHARE).sqrt()) } else { (0.0, 1.0) };
            let mut vector: Vec<f32> = meaning.iter().map(|x| a * x).chain(spelling.iter().map(|x| b * x)).collect();
            normalize(&mut vector);
            vector
        }

        fn understood(&self, terms: &[Term]) -> f32 {
            let total: f32 = tallied(terms).iter().map(|(_, weight)| weight).sum();
            if total <= 0.0 {
                return 0.0;
            }
            let mut model = self.model.lock().expect("embedding model lock");
            let known: f32 = autoreleasepool(|_| {
                tallied(terms).iter().filter(|(term, _)| model.vector(&term.word, self.dim).is_some()).map(|(_, weight)| weight).sum()
            });
            known / total
        }

        fn prior_center(&self) -> Option<&[f32]> {
            let prior = self.prior.get_or_init(|| {
                let mut everyday = Vec::new();
                terms(EVERYDAY, 1.0, &mut everyday);
                let mut center = self.embed(&everyday);
                // Spelling buckets are signed hashes, centered on zero by construction.
                center[self.dim..].iter_mut().for_each(|x| *x = 0.0);
                normalize(&mut center);
                center.iter_mut().for_each(|x| *x *= PRIOR_LENGTH);
                center
            });
            Some(prior)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn words(text: &str) -> Vec<String> {
        let mut out = Vec::new();
        terms(text, 1.0, &mut out);
        out.into_iter().map(|term| term.word).collect()
    }

    #[test]
    fn stop_words_are_sorted_for_lookup() {
        let mut sorted = STOP_WORDS.to_vec();
        sorted.sort_unstable();
        assert_eq!(sorted, STOP_WORDS);
    }

    #[test]
    fn identifiers_split_into_words_and_also_count_whole() {
        assert_eq!(words("getUserName"), ["get", "user", "name", "getusername"]);
        assert_eq!(words("XMLParser"), ["xml", "parser", "xmlparser"]);
        assert_eq!(words("OAuth sign-in"), ["auth", "oauth", "sign", "signin"]);
        assert_eq!(words("release_checklist v2"), ["release", "checklist", "releasechecklist", "v2"]);
        assert_eq!(words("How do the users sign in?"), ["users", "sign"]);
    }

    #[test]
    fn stems_join_inflections() {
        assert_eq!(stem("configuring"), stem("configured"));
        assert_eq!(stem("authentication"), stem("authenticate"));
    }

    #[test]
    fn lookup_forms_reach_the_dictionary_word() {
        assert!(lookup_forms("configuring").contains(&"configure".to_owned()));
        assert!(lookup_forms("policies").contains(&"policy".to_owned()));
        assert!(lookup_forms("notes").contains(&"note".to_owned()));
    }

    #[test]
    fn portable_vectors_are_unit_length_and_share_word_roots() {
        let embed = |text: &str| {
            let mut out = Vec::new();
            terms(text, 1.0, &mut out);
            Portable.embed(&out)
        };
        let config = embed("configuring the authentication flow");
        let related = embed("configure authenticator flows");
        let unrelated = embed("banana smoothie recipe");
        assert!((dot(&config, &config) - 1.0).abs() < 1e-4);
        assert!(dot(&config, &related) > 0.3, "{}", dot(&config, &related));
        assert!(dot(&config, &unrelated).abs() < 0.15, "{}", dot(&config, &unrelated));
        assert!(embed("").iter().all(|x| *x == 0.0));
    }
}
