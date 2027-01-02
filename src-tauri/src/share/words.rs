//! What a guest's text, name and ids may look like. The one place that decides it, for requests
//! and chat alike.

use super::emoji::without_hidden_but_emoji;
use super::registry::MAX_NAME_CHARS;
use std::time::Instant;
use unicode_normalization::UnicodeNormalization as _;

pub const MAX_REQUEST_CHARS: usize = 4_000;
pub const MAX_CHAT_CHARS: usize = 2_000;
/// Ids the guest page makes to match an answer with what it sent.
const MAX_ID_CHARS: usize = 64;

/// Names that would pass for the host, the app, or whoever reads them. In the form of
/// [`name_key`].
const RESERVED: &[&str] =
    &["host", "me", "owner", "admin", "system", "bbarit", "주인", "나", "호스트", "방장", "관리자"];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TextFault {
    /// Empty, or with a control character: ESC would let it leave a bracketed paste.
    Invalid,
    TooLong,
}

/// The text with `\n` as the only line end and without what nobody sees, or why it is refused.
pub fn clean_text(text: &str, max: usize) -> Result<String, TextFault> {
    checked(text, max, without_hidden)
}

/// The same for a chat message, which only people read: what holds an emoji together stays.
pub fn clean_chat_text(text: &str, max: usize) -> Result<String, TextFault> {
    checked(text, max, without_hidden_but_emoji)
}

fn checked(text: &str, max: usize, clean: fn(&str) -> String) -> Result<String, TextFault> {
    let text = clean(&text.replace("\r\n", "\n").replace('\r', "\n"));
    let forbidden = |c: char| c.is_control() && !matches!(c, '\n' | '\t');
    if text.trim().is_empty() || text.chars().any(forbidden) {
        return Err(TextFault::Invalid);
    }
    if text.chars().count() > max {
        return Err(TextFault::TooLong);
    }
    Ok(text)
}

/// Without the characters that show nothing. They can hide a message for the agent, make a text
/// read like another one, or two names look the same.
pub fn without_hidden(text: &str) -> String {
    text.chars().filter(|c| !is_hidden(*c)).collect()
}

/// All of Unicode's format characters (Cf), direction marks and tags among them, then the
/// variation selectors and the letters and symbols that are blank.
pub(super) fn is_hidden(c: char) -> bool {
    matches!(c, '\u{ad}' | '\u{600}'..='\u{605}' | '\u{61c}' | '\u{6dd}' | '\u{70f}' | '\u{890}' | '\u{891}'
        | '\u{8e2}' | '\u{180e}' | '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{206f}'
        | '\u{feff}' | '\u{fff9}'..='\u{fffb}' | '\u{110bd}' | '\u{110cd}' | '\u{13430}'..='\u{1343f}'
        | '\u{1bca0}'..='\u{1bca3}' | '\u{1d173}'..='\u{1d17a}' | '\u{e0000}'..='\u{e0fff}')
        || matches!(c, '\u{34f}' | '\u{115f}' | '\u{1160}' | '\u{17b4}' | '\u{17b5}' | '\u{180b}'..='\u{180f}'
            | '\u{2800}' | '\u{3164}' | '\u{fe00}'..='\u{fe0f}' | '\u{ffa0}')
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

/// A name that somebody chose for himself, on one line; `None` when it is too long, has no letter
/// or digit, or is one that nobody may choose.
pub fn clean_own_name(name: &str) -> Option<String> {
    let name = one_line(name.chars()).nfc().collect::<String>();
    let fits = name.chars().count() <= MAX_NAME_CHARS && name.chars().any(char::is_alphanumeric);
    (fits && !RESERVED.contains(&name_key(&name).as_str())).then_some(name)
}

/// Two names with the same key look the same to a reader, as far as we can tell: composed or
/// not, full-width or not, in capitals or not. Only for comparing, never shown.
pub fn name_key(name: &str) -> String {
    let small = one_line(name.nfkc()).to_lowercase();
    // Small letters can come apart again.
    small.nfkc().collect()
}

fn one_line(name: impl Iterator<Item = char>) -> String {
    let mut line = String::new();
    for c in name.filter(|c| !is_hidden(*c)) {
        if !c.is_whitespace() && !c.is_control() {
            line.push(c);
        } else if !line.is_empty() && !line.ends_with(' ') {
            line.push(' ');
        }
    }
    line.truncate(line.trim_end().len());
    line
}

/// So many at once, and then so many a minute.
pub struct Bucket {
    burst: f64,
    per_second: f64,
    left: f64,
    at: Option<Instant>,
}

impl Bucket {
    pub fn new(burst: u32, per_minute: u32) -> Self {
        let burst = f64::from(burst);
        Self { burst, per_second: f64::from(per_minute) / 60.0, left: burst, at: None }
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
        for empty in ["", "  \n\t ", "\r\n", "\u{202e}", "\u{feff}", " \u{e0041}\u{2800}\u{3164} "] {
            assert_eq!(clean_text(empty, 100), Err(TextFault::Invalid), "{empty:?}");
        }
        for code in (0..0x20).chain(0x7f..0xa0) {
            let c = char::from_u32(code).unwrap();
            assert_eq!(clean_text(&format!("a{c}b"), 10).is_ok(), matches!(c, '\n' | '\r' | '\t'), "{code:x}");
        }
    }

    #[test]
    fn line_ends_are_made_alike_and_what_nobody_sees_goes() {
        assert_eq!(clean_text("a\r\nb\rc\n\td", 100).unwrap(), "a\nb\nc\n\td");
        for hidden in [
            "\u{200e}\u{200f}\u{202a}\u{202b}\u{202c}\u{202d}\u{202e}\u{2066}\u{2067}\u{2068}\u{2069}",
            "\u{ad}\u{61c}\u{200b}\u{200c}\u{200d}\u{2060}\u{2064}\u{feff}\u{fff9}\u{fffa}\u{fffb}",
            "\u{2800}\u{3164}\u{115f}\u{1160}\u{ffa0}\u{1d173}\u{1d17a}\u{fe00}\u{fe0f}\u{e0100}\u{e01ef}",
            // "ls" in tags.
            "\u{e0001}\u{e006c}\u{e0073}\u{e007f}",
        ] {
            assert_eq!(clean_text(&format!(" a{hidden}b "), 100).unwrap(), " ab ", "{hidden:?}");
            assert_eq!(clean_own_name(&format!("Mi{hidden}na")).as_deref(), Some("Mina"), "{hidden:?}");
            assert_eq!(name_key(&format!("{hidden}Mina")), "mina", "{hidden:?}");
        }
        // What is hidden behind a mark is still seen.
        assert_eq!(clean_text("a\u{202e}\u{1b}b", 100), Err(TextFault::Invalid));
        for seen in ["안녕 → 🙂 ½", "नमस्ते", "a\u{301}"] {
            assert_eq!(clean_text(seen, 100).as_deref(), Ok(seen));
        }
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
    fn names_are_one_line_and_have_something_to_read() {
        assert_eq!(clean_own_name("  Mi\u{202e}na \t\n Kim ").as_deref(), Some("Mina Kim"));
        assert_eq!(clean_own_name(&"가".repeat(60)).map(|n| n.chars().count()), Some(60));
        let long = "가".repeat(61);
        for bad in ["", "  ", "\u{200b}\u{2060}", "\u{202e}", "\u{3164}", "\u{2800}", "\u{301}", "🙂", "-.-", "\u{1b}"] {
            assert_eq!(clean_own_name(bad), None, "{bad:?}");
        }
        assert_eq!(clean_own_name(&long), None);
        assert_eq!(clean_own_name("🙂 7").as_deref(), Some("🙂 7"));
    }

    #[test]
    fn nobody_calls_himself_the_host() {
        for name in ["host", "HOST", "Ｈｏｓｔ", " ho\u{200b}st\u{2800}", "Me", "Owner", "admin", "System", "BBARIT"] {
            assert_eq!(clean_own_name(name), None, "{name:?}");
        }
        for name in ["주인", "나", "호스트", "방장", "관리자", "\u{1102}\u{1161}"] {
            assert_eq!(clean_own_name(name), None, "{name:?}");
        }
        for name in ["Hosta", "나나", "Mena"] {
            assert!(clean_own_name(name).is_some(), "{name:?}");
        }
        for name in RESERVED {
            assert_eq!(name_key(name), *name);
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
        let (mut bucket, start) = (Bucket::new(3, 60), Instant::now());
        let mut take = |ms| bucket.take(start + Duration::from_millis(ms));
        assert_eq!([take(0), take(0), take(0), take(0)], [true, true, true, false]);
        assert_eq!([take(900), take(1_100), take(1_200)], [false, true, false]);
        assert_eq!([take(60_000), take(60_000), take(60_000), take(60_000)], [true, true, true, false]);
    }
}
