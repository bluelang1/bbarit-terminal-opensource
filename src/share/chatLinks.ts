// Web addresses in a chat message, for the guest page and the host's panel alike. The guest page is a
// bundle of its own, so nothing of the app may be imported here. Only what starts with http:// or
// https:// is one: nothing is guessed, and no other scheme can be clicked.

/** `href`: what opens. `text` is always exactly what stands in the message. */
export interface ChatPart { text: string; href?: string }

const MAX_LINKS = 20;
const MAX_LINK_CHARS = 2_000;

const SCHEME = /https?:\/\//gi;
/** Ends a link wherever it is: spaces, quotes, what no address has unescaped, full-width punctuation, emoji. */
const END = /[\s<>"\\^`|\u2018-\u201f\u2026\u3001\u3002\u300a-\u3011\uff01\uff08\uff09\uff0c\uff1a\uff1b\uff1f\u{1f1e6}-\u{1f1ff}\p{Extended_Pictographic}]|\u200d|\ufe0f/u;
const HOST = /^(?:\[[0-9a-f:.]+\]|[\p{L}\p{M}\p{N}._-]+)/iu;
/** "example.com을": no top-level domain has both, so what follows the Latin letters is the sentence. */
const LATIN_THEN_CJK = /^((?:.*\.)?[a-z0-9-]+)[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7a3]+$/iu;
const TRAILING = /[.,;:!?'"]+$/;
const OPENER: Readonly<Record<string, string>> = { ')': '(', ']': '[', '}': '{' };

/** Up to the first closing bracket that was not opened in it: "(https://a.example/x)". */
function balanced(text: string): string {
  const open: string[] = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '(' || c === '[' || c === '{') open.push(c);
    else if (c in OPENER && open.pop() !== OPENER[c]) return text.slice(0, i);
  }
  return text;
}

/** The link at the start of `text`, which starts with a scheme of `schemeLength` characters. */
function linkAt(text: string, schemeLength: number): Required<ChatPart> | null {
  const scheme = text.slice(0, schemeLength);
  const after = text.slice(schemeLength);
  const run = after.slice(0, after.search(END) >>> 0);
  // "https://bank.example@evil.example" goes to the second one.
  if (/^[^/?#]*@/.test(run)) return null;
  const found = HOST.exec(run)?.[0];
  if (!found) return null;
  const host = LATIN_THEN_CJK.exec(found)?.[1] ?? found;
  const port = /^:\d{1,5}(?!\d)/.exec(run.slice(host.length))?.[0] ?? '';
  const path = run.slice(host.length + port.length);
  const link = scheme + host + port + (/^[/?#]/.test(path) ? balanced(path) : '');
  const shown = link.replace(TRAILING, '');
  if (shown.length <= schemeLength || shown.length > MAX_LINK_CHARS) return null;
  try {
    const url = new URL(shown);
    if (!/^https?:$/.test(url.protocol) || !url.hostname || url.username || url.password) return null;
    return { text: shown, href: url.href };
  } catch {
    return null;
  }
}

/** The message in pieces: joined, their texts are the message again. */
export function chatParts(text: string): ChatPart[] {
  const parts: ChatPart[] = [];
  let links = 0;
  /** Up to here everything is in `parts`. */
  let done = 0;
  for (const { 0: scheme, index } of text.matchAll(SCHEME)) {
    // Inside of a link: "https://a.example/?to=https://b.example". Or the end of another scheme.
    if (index < done || /[a-z0-9]/i.test(text[index - 1] ?? '')) continue;
    const link = linkAt(text.slice(index), scheme.length);
    if (!link) continue;
    if (index > done) parts.push({ text: text.slice(done, index) });
    parts.push(link);
    done = index + link.text.length;
    if (++links === MAX_LINKS) break;
  }
  if (done < text.length) parts.push({ text: text.slice(done) });
  return parts;
}
