//! What a chat message keeps of the characters nobody sees: only those that hold an emoji together.
//! The same as `src/share/emojiText.ts`; both are tested with `src/share/emojiVectors.json`. Not for
//! names and not for requests: those lose all of them (`words::without_hidden`).

use super::words::is_hidden;

/// The longest real one, a kiss of two people with skin colors, has 10.
const MAX_IN_ONE_EMOJI: usize = 10;
const JOINER: char = '\u{200d}';
/// Makes the character before it a colored picture (variation selector 16).
const COLORED: char = '\u{fe0f}';
/// The frame around the character of a key.
const KEY_CAP: char = '\u{20e3}';

pub fn without_hidden_but_emoji(text: &str) -> String {
    let chars: Vec<char> = text.chars().filter(|c| matches!(*c, JOINER | COLORED) || !is_hidden(*c)).collect();
    let mut kept = String::with_capacity(text.len());
    let mut at = 0;
    while at < chars.len() {
        let mut count = element_at(&chars, at);
        if count == 0 {
            let c = chars[at];
            // The mark in a whole key (1️⃣); after a digit alone nobody would see it.
            let in_key = c == COLORED && at > 0 && is_key(chars[at - 1]) && chars.get(at + 1) == Some(&KEY_CAP);
            if in_key || !matches!(c, JOINER | COLORED) {
                kept.push(c);
            }
            at += 1;
            continue;
        }
        kept.extend(&chars[at..at + count]);
        at += count;
        while chars.get(at) == Some(&JOINER) {
            let next = element_at(&chars, at + 1);
            if next == 0 {
                break;
            }
            // Too long once is too long for the rest of it as well.
            count += 1 + next;
            if count <= MAX_IN_ONE_EMOJI {
                kept.push(JOINER);
            }
            kept.extend(&chars[at + 1..at + 1 + next]);
            at += 1 + next;
        }
    }
    kept
}

/// Characters of the one picture that starts here, with the mark that makes it colored and its skin
/// color; 0 when there is none.
fn element_at(chars: &[char], at: usize) -> usize {
    if !chars.get(at).is_some_and(|c| is_pictograph(*c)) {
        return 0;
    }
    let mut end = at + 1;
    if chars.get(end) == Some(&COLORED) {
        end += 1;
    }
    if matches!(chars.get(end), Some('\u{1f3fb}'..='\u{1f3ff}')) {
        end += 1;
    }
    end - at
}

/// What a key (1️⃣) starts with.
fn is_key(c: char) -> bool {
    matches!(c, '0'..='9' | '#' | '*')
}

/// Extended_Pictographic of Unicode 17.
fn is_pictograph(c: char) -> bool {
    matches!(c,
        '\u{a9}' | '\u{ae}' | '\u{203c}' | '\u{2049}' | '\u{2122}' | '\u{2139}' | '\u{2194}'..='\u{2199}'
            | '\u{21a9}'..='\u{21aa}' | '\u{231a}'..='\u{231b}' | '\u{2328}' | '\u{23cf}' | '\u{23e9}'..='\u{23f3}'
            | '\u{23f8}'..='\u{23fa}' | '\u{24c2}' | '\u{25aa}'..='\u{25ab}' | '\u{25b6}' | '\u{25c0}'
            | '\u{25fb}'..='\u{25fe}' | '\u{2600}'..='\u{2604}' | '\u{260e}' | '\u{2611}' | '\u{2614}'..='\u{2615}'
            | '\u{2618}' | '\u{261d}' | '\u{2620}' | '\u{2622}'..='\u{2623}' | '\u{2626}' | '\u{262a}'
            | '\u{262e}'..='\u{262f}' | '\u{2638}'..='\u{263a}' | '\u{2640}' | '\u{2642}' | '\u{2648}'..='\u{2653}'
            | '\u{265f}'..='\u{2660}' | '\u{2663}' | '\u{2665}'..='\u{2666}' | '\u{2668}' | '\u{267b}'
            | '\u{267e}'..='\u{267f}' | '\u{2692}'..='\u{2697}' | '\u{2699}' | '\u{269b}'..='\u{269c}'
            | '\u{26a0}'..='\u{26a1}' | '\u{26a7}' | '\u{26aa}'..='\u{26ab}' | '\u{26b0}'..='\u{26b1}'
            | '\u{26bd}'..='\u{26be}' | '\u{26c4}'..='\u{26c5}' | '\u{26c8}' | '\u{26ce}'..='\u{26cf}' | '\u{26d1}'
            | '\u{26d3}'..='\u{26d4}' | '\u{26e9}'..='\u{26ea}' | '\u{26f0}'..='\u{26f5}' | '\u{26f7}'..='\u{26fa}'
            | '\u{26fd}' | '\u{2702}' | '\u{2705}' | '\u{2708}'..='\u{270d}' | '\u{270f}' | '\u{2712}' | '\u{2714}'
            | '\u{2716}' | '\u{271d}' | '\u{2721}' | '\u{2728}' | '\u{2733}'..='\u{2734}' | '\u{2744}' | '\u{2747}'
            | '\u{274c}' | '\u{274e}' | '\u{2753}'..='\u{2755}' | '\u{2757}' | '\u{2763}'..='\u{2764}'
            | '\u{2795}'..='\u{2797}' | '\u{27a1}' | '\u{27b0}' | '\u{27bf}' | '\u{2934}'..='\u{2935}'
            | '\u{2b05}'..='\u{2b07}' | '\u{2b1b}'..='\u{2b1c}' | '\u{2b50}' | '\u{2b55}' | '\u{3030}' | '\u{303d}'
            | '\u{3297}' | '\u{3299}' | '\u{1f004}' | '\u{1f02c}'..='\u{1f02f}' | '\u{1f094}'..='\u{1f09f}'
            | '\u{1f0af}'..='\u{1f0b0}' | '\u{1f0c0}' | '\u{1f0cf}'..='\u{1f0d0}' | '\u{1f0f6}'..='\u{1f0ff}'
            | '\u{1f170}'..='\u{1f171}' | '\u{1f17e}'..='\u{1f17f}' | '\u{1f18e}' | '\u{1f191}'..='\u{1f19a}'
            | '\u{1f1ae}'..='\u{1f1e5}' | '\u{1f201}'..='\u{1f20f}' | '\u{1f21a}' | '\u{1f22f}'
            | '\u{1f232}'..='\u{1f23a}' | '\u{1f23c}'..='\u{1f23f}' | '\u{1f249}'..='\u{1f25f}'
            | '\u{1f266}'..='\u{1f321}' | '\u{1f324}'..='\u{1f393}' | '\u{1f396}'..='\u{1f397}'
            | '\u{1f399}'..='\u{1f39b}' | '\u{1f39e}'..='\u{1f3f0}' | '\u{1f3f3}'..='\u{1f3f5}'
            | '\u{1f3f7}'..='\u{1f3fa}' | '\u{1f400}'..='\u{1f4fd}' | '\u{1f4ff}'..='\u{1f53d}'
            | '\u{1f549}'..='\u{1f54e}' | '\u{1f550}'..='\u{1f567}' | '\u{1f56f}'..='\u{1f570}'
            | '\u{1f573}'..='\u{1f57a}' | '\u{1f587}' | '\u{1f58a}'..='\u{1f58d}' | '\u{1f590}'
            | '\u{1f595}'..='\u{1f596}' | '\u{1f5a4}'..='\u{1f5a5}' | '\u{1f5a8}' | '\u{1f5b1}'..='\u{1f5b2}'
            | '\u{1f5bc}' | '\u{1f5c2}'..='\u{1f5c4}' | '\u{1f5d1}'..='\u{1f5d3}' | '\u{1f5dc}'..='\u{1f5de}'
            | '\u{1f5e1}' | '\u{1f5e3}' | '\u{1f5e8}' | '\u{1f5ef}' | '\u{1f5f3}' | '\u{1f5fa}'..='\u{1f64f}'
            | '\u{1f680}'..='\u{1f6c5}' | '\u{1f6cb}'..='\u{1f6d2}' | '\u{1f6d5}'..='\u{1f6e5}' | '\u{1f6e9}'
            | '\u{1f6eb}'..='\u{1f6f0}' | '\u{1f6f3}'..='\u{1f6ff}' | '\u{1f7da}'..='\u{1f7ff}'
            | '\u{1f80c}'..='\u{1f80f}' | '\u{1f848}'..='\u{1f84f}' | '\u{1f85a}'..='\u{1f85f}'
            | '\u{1f888}'..='\u{1f88f}' | '\u{1f8ae}'..='\u{1f8af}' | '\u{1f8bc}'..='\u{1f8bf}'
            | '\u{1f8c2}'..='\u{1f8cf}' | '\u{1f8d9}'..='\u{1f8ff}' | '\u{1f90c}'..='\u{1f93a}'
            | '\u{1f93c}'..='\u{1f945}' | '\u{1f947}'..='\u{1f9ff}' | '\u{1fa58}'..='\u{1fa5f}'
            | '\u{1fa6e}'..='\u{1faff}' | '\u{1fc00}'..='\u{1fffd}')
}

/// Whether the whole text is one emoji, as a reaction has to be. Nothing is cleaned. Flags of countries
/// are none: where a system draws them as two letters, they can spell words.
pub fn single_emoji(text: &str) -> bool {
    // One more than allowed is enough to know, however long the text is.
    let chars: Vec<char> = text.chars().take(MAX_IN_ONE_EMOJI + 1).collect();
    if chars.len() > MAX_IN_ONE_EMOJI {
        return false;
    }
    if let [key, COLORED, KEY_CAP] = chars[..] {
        return is_key(key);
    }
    let mut at = element_at(&chars, 0);
    while at > 0 && chars.get(at) == Some(&JOINER) {
        match element_at(&chars, at + 1) {
            0 => return false,
            next => at += 1 + next,
        }
    }
    at > 0 && at == chars.len()
}

/// Two emoji with the same key are the same one: ❤ and ❤️ look alike.
pub fn emoji_key(emoji: &str) -> String {
    emoji.chars().filter(|c| *c != COLORED).collect()
}

#[cfg(test)]
mod tests {
    use super::super::words::{clean_chat_text, clean_own_name, clean_text, without_hidden, TextFault};
    use super::*;

    #[test]
    fn one_emoji_is_the_same_here_and_in_the_page() {
        let vectors: Vec<serde_json::Value> =
            serde_json::from_str(include_str!("../../../src/share/reactionVectors.json")).unwrap();
        assert!(vectors.len() > 30);
        for vector in &vectors {
            let [name, text] = ["name", "in"].map(|key| vector[key].as_str().unwrap());
            assert_eq!(single_emoji(text), vector["ok"].as_bool().unwrap(), "{name}: {text:?}");
            if let Some(key) = vector["key"].as_str() {
                assert_eq!(emoji_key(text), key, "{name}");
            }
        }
        assert!(!single_emoji(&"👍\u{200d}".repeat(100_000)));
    }

    #[test]
    fn the_same_texts_come_out_as_in_the_page() {
        let vectors: Vec<serde_json::Value> =
            serde_json::from_str(include_str!("../../../src/share/emojiVectors.json")).unwrap();
        assert!(vectors.len() > 30);
        for vector in &vectors {
            let [name, text, expected] = ["name", "in", "out"].map(|key| vector[key].as_str().unwrap());
            let kept = without_hidden_but_emoji(text);
            assert_eq!(kept, expected, "{name}: {kept:?}");
            assert_eq!(without_hidden_but_emoji(&kept), kept, "{name}, twice");
            assert_eq!(without_hidden(&kept), without_hidden(text), "{name}: nothing else is different");
        }
    }

    #[test]
    fn only_chat_keeps_them_and_the_length_is_what_is_left() {
        let family = "👨\u{200d}👩\u{200d}👧";
        assert_eq!(clean_chat_text(family, 5).as_deref(), Ok(family));
        assert_eq!(clean_chat_text(family, 4), Err(TextFault::TooLong));
        assert_eq!(clean_chat_text("❤\u{fe0f}\u{fe0f}\u{200d}", 2).as_deref(), Ok("❤\u{fe0f}"));
        for empty in ["\u{fe0f}", " \u{200d}\u{fe0f}\u{200d} "] {
            assert_eq!(clean_chat_text(empty, 10), Err(TextFault::Invalid), "{empty:?}");
        }
        assert_eq!(clean_chat_text("❤\u{fe0f}\u{1b}", 10), Err(TextFault::Invalid));
        assert_eq!(clean_chat_text("❤\u{fe0f}\r\n1", 10).as_deref(), Ok("❤\u{fe0f}\n1"));
        // Typed into the terminal, or the name of somebody.
        assert_eq!(clean_text(family, 10).as_deref(), Ok("👨👩👧"));
        assert_eq!(clean_own_name("Mina ❤\u{fe0f}").as_deref(), Some("Mina ❤"));
    }
}
