//! What a guest's text, name and ids may look like. The one place that decides it, for requests
//! and chat alike.

use super::registry::MAX_NAME_CHARS;
use std::time::Instant;
use unicode_normalization::UnicodeNormalization as _;

pub const MAX_REQUEST_CHARS: usize = 4_000;
pub const MAX_CHAT_CHARS: usize = 2_000;
/// Ids the guest page makes to match an answer with what it sent.
const MAX_ID_CHARS: usize = 64;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TextFault {
    /// Empty, or with a control character: ESC would let it leave a bracketed paste.
    Invalid,
    TooLong,
}

/// The text with `\n` as the only line end and without direction marks, or why it is refused.
pub fn clean_text(text: &str, max: usize) -> Result<String, TextFault> {
    let text = text.replace("\r\n", "\n").replace('\r', "\n");
    let text: String = text.chars().filter(|c| !turns_text(*c)).collect();
    let forbidden = |c: char| c.is_control() && !matches!(c, '\n' | '\t');
    if text.chars().all(is_blank) || text.chars().any(forbidden) {
        return Err(TextFault::Invalid);
    }
    if text.chars().count() > max {
        return Err(TextFault::TooLong);
    }
    Ok(text)
}

/// Direction marks are invisible and can make a text read like another one.
fn turns_text(c: char) -> bool {
    matches!(c, '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
}

/// Blank to JavaScript as well, which also trims U+FEFF.
fn is_blank(c: char) -> bool {
    c.is_whitespace() || c == '\u{feff}'
}

fn is_word(text: &str, least: usize, most: usize) -> bool {
    (least..=most).contains(&text.len())
        && text.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

pub fn is_message_id(id: &str) -> bool {
    is_word(id, 1, MAX_ID_CHARS)
}

/// The random key a guest page keeps for itself.
pub fn is_guest_key(key: &str) -> bool {
    is_word(key, 22, 64)
}

/// A name that somebody chose for himself, on one line; `None` when it is empty or too long.
pub fn clean_own_name(name: &str) -> Option<String> {
    let name = one_line(name.chars()).nfc().collect::<String>();
    let fits = name.chars().count() <= MAX_NAME_CHARS && !name_key(&name).is_empty();
    fits.then_some(name)
}

/// Two names with the same key look the same to a reader, as far as we can tell: composed or
/// not, full-width or not, in capitals or not. Only for comparing, never shown.
pub fn name_key(name: &str) -> String {
    let small = one_line(name.nfkc().filter(|c| !is_invisible(*c))).to_lowercase();
    // Small letters can come apart again.
    small.nfkc().collect()
}

fn one_line(name: impl Iterator<Item = char>) -> String {
    let mut line = String::new();
    for c in name.filter(|c| !turns_text(*c)) {
        if !is_blank(c) && !c.is_control() {
            line.push(c);
        } else if !line.is_empty() && !line.ends_with(' ') {
            line.push(' ');
        }
    }
    line.truncate(line.trim_end().len());
    line
}

fn is_invisible(c: char) -> bool {
    matches!(c, '\u{ad}' | '\u{34f}' | '\u{61c}' | '\u{115f}' | '\u{1160}' | '\u{17b4}' | '\u{17b5}'
        | '\u{180b}'..='\u{180f}' | '\u{200b}'..='\u{200f}' | '\u{2060}'..='\u{206f}' | '\u{3164}'
        | '\u{fe00}'..='\u{fe0f}' | '\u{ffa0}' | '\u{e0000}'..='\u{e0fff}')
}

/// So many at once, and then so many a second.
pub struct Bucket {
    burst: f64,
    per_second: f64,
    left: f64,
    at: Option<Instant>,
}

impl Bucket {
    pub fn new(burst: u32, per_second: u32) -> Self {
        let burst = f64::from(burst);
        Self { burst, per_second: per_second.into(), left: burst, at: None }
    }

    /// False when there was too much lately.
    pub fn take(&mut self, now: Instant) -> bool {
        let since = self.at.map_or(0.0, |at| now.saturating_duration_since(at).as_secs_f64());
        self.at = Some(now);
        self.left = (self.left + since * self.per_second).min(self.burst);
        let some = self.left >= 1.0;
        if some {
            self.left -= 1.0;
        }
        some
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn control_characters_never_pass() {
        for bad in ["\u{1b}", "\u{1b}[201~", "\0", "\u{85}", "\u{9b}201~", "\u{7f}", "\u{8}", "\u{b}", "\u{c}"] {
            assert_eq!(clean_text(&format!("run{bad} it"), 100), Err(TextFault::Invalid), "{bad:?}");
        }
        for empty in ["", "  \n\t ", "\r\n", "\u{202e}", "\u{feff}"] {
            assert_eq!(clean_text(empty, 100), Err(TextFault::Invalid), "{empty:?}");
        }
        for code in (0..0x20).chain(0x7f..0xa0) {
            let c = char::from_u32(code).unwrap();
            assert_eq!(clean_text(&format!("a{c}b"), 10).is_ok(), matches!(c, '\n' | '\r' | '\t'), "{code:x}");
        }
    }

    #[test]
    fn line_ends_are_made_alike_and_direction_marks_go() {
        assert_eq!(clean_text("a\r\nb\rc\n\td", 100).unwrap(), "a\nb\nc\n\td");
        let marks = "\u{200e}\u{200f}\u{202a}\u{202b}\u{202c}\u{202d}\u{202e}\u{2066}\u{2067}\u{2068}\u{2069}";
        assert_eq!(clean_text(&format!(" a{marks}b "), 100).unwrap(), " ab ");
        // What is hidden behind a mark is still seen.
        assert_eq!(clean_text("a\u{202e}\u{1b}b", 100), Err(TextFault::Invalid));
    }

    #[test]
    fn length_counts_characters_after_the_cleaning() {
        let fits = "가".repeat(MAX_REQUEST_CHARS);
        assert_eq!(clean_text(&fits, MAX_REQUEST_CHARS).unwrap(), fits);
        assert_eq!(clean_text(&format!("{fits}\u{200e}"), MAX_REQUEST_CHARS).unwrap(), fits);
        assert_eq!(clean_text(&format!("{fits}나"), MAX_REQUEST_CHARS), Err(TextFault::TooLong));
        assert_eq!(clean_text("a\r\nb", 3).unwrap(), "a\nb");
    }

    #[test]
    fn names_are_one_line_and_have_something_to_see() {
        assert_eq!(clean_own_name("  Mi\u{202e}na \t\n Kim ").as_deref(), Some("Mina Kim"));
        assert_eq!(clean_own_name(&"가".repeat(60)).map(|n| n.chars().count()), Some(60));
        let long = "가".repeat(61);
        for bad in ["", "  ", "\u{200b}\u{2060}", "\u{202e}", "\u{3164}", "\u{1b}", long.as_str()] {
            assert_eq!(clean_own_name(bad), None, "{bad:?}");
        }
    }

    #[test]
    fn names_that_look_alike_have_the_same_key() {
        for (a, b) in [
            ("Mina", "mINA"),
            ("Mina", "Mi\u{200b}na"),
            ("Mina  Kim", " mina\tkim\u{feff}"),
            ("민수", "\u{1106}\u{1175}\u{11ab}\u{1109}\u{116e}"),
        ] {
            assert_eq!(name_key(a), name_key(b), "{a} {b:?}");
        }
        assert_ne!(name_key("Mina"), name_key("Mina (2)"));
        assert_eq!(clean_own_name("\u{1106}\u{1175}\u{11ab}\u{1109}\u{116e}").as_deref(), Some("민수"));
        assert_eq!(name_key("Ｒｅｎé"), name_key("RENE\u{301}"));
        assert_eq!(clean_own_name("Rene\u{301}").as_deref(), Some("Ren\u{e9}"));
        // Shown as it was written; there is no composed form of this one.
        assert_eq!(clean_own_name("Ｍina J\u{30c}").as_deref(), Some("Ｍina J\u{30c}"));
        // What people write to each other stays as it is.
        assert_eq!(clean_text("Ｒene\u{301}", 100).as_deref(), Ok("Ｒene\u{301}"));
        assert_eq!(clean_own_name("👩\u{200d}💻").as_deref(), Some("👩\u{200d}💻"));
    }

    #[test]
    fn ids_and_keys_are_words() {
        assert!(is_message_id("c1") && is_message_id(&"x".repeat(64)));
        assert!(!is_message_id("") && !is_message_id("a b") && !is_message_id("é") && !is_message_id(&"x".repeat(65)));
        assert!(is_guest_key("guest-key-of-g1-aaaaaaaaaa") && !is_guest_key("short"));
        assert!(!is_guest_key(&"x".repeat(65)) && !is_guest_key("guest key of g1 aaaaaaaaaa"));
    }

    #[test]
    fn a_bucket_gives_a_burst_and_then_one_at_a_time() {
        let (mut bucket, start) = (Bucket::new(3, 1), Instant::now());
        let mut take = |ms| bucket.take(start + Duration::from_millis(ms));
        assert_eq!([take(0), take(0), take(0), take(0)], [true, true, true, false]);
        assert_eq!([take(900), take(1_100), take(1_200)], [false, true, false]);
        assert_eq!([take(60_000), take(60_000), take(60_000), take(60_000)], [true, true, true, false]);
    }
}
