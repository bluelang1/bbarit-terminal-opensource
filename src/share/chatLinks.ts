// Web addresses in a chat message, for the guest page and the host's panel alike. The guest page is a
// bundle of its own, so nothing of the app may be imported here. Only what starts with http:// or
// https:// is one: nothing is guessed, and no other scheme can be clicked.

/** `href`: what opens. `text` is always exactly what stands in the message. */
export interface ChatPart { text: string; href?: string }

// A guest writes the text, and it is split again whenever the chat is opened. Each try below takes time
// in proportion to the text, so the number of tries is limited, too: no regular expression here may
// start again at every character (such as /x+$/ without a ^).
const MAX_LINKS = 20;
const MAX_TRIES = 40;
const MAX_LINK_CHARS = 2_000;
/** No name in the DNS is longer, and turning a long one into its ASCII form is slow. */
const MAX_HOST_CHARS = 253;

const SCHEME = /https?:\/\//gi;
/** Ends a link wherever it is: spaces, quotes, what no address has unescaped, full-width punctuation, emoji. */
const END = /[\s<>"\\^`|\u2018-\u201f\u2026\u3001\u3002\u300a-\u3011\uff01\uff08\uff09\uff0c\uff1a\uff1b\uff1f\u{1f1e6}-\u{1f1ff}\p{Extended_Pictographic}]|\u200d|\ufe0f/u;
const HOST = /^(?:\[[0-9a-f:.]+\]|[\p{L}\p{M}\p{N}._-]+)/iu;
const CJK = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7a3]/;
const TRAILING = '.,;:!?\'"';
const OPENER: Readonly<Record<string, string>> = { ')': '(', ']': '[', '}': '{' };

/** "example.com을": no top-level domain has both, so what follows the Latin letters is the sentence. */
function withoutSentence(host: string): string {
  let end = host.length;
  while (end > 0 && CJK.test(host[end - 1])) end--;
  const label = host.slice(host.slice(0, end).lastIndexOf('.') + 1, end);
  return label && !/[^a-z0-9-]/i.test(label) ? host.slice(0, end) : host;
}

/** Up to the first closing bracket that was not opened in it: "(https://a.example/x)". */
function balanced(text: string): string {
  const open: string[] = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '(' || c === '[' || c === '{') open.push(c);
    else if ((c === ')' || c === ']' || c === '}') && open.pop() !== OPENER[c]) return text.slice(0, i);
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
  const host = withoutSentence(found);
  const port = /^:\d+/.exec(run.slice(host.length))?.[0] ?? '';
  // Not a link to the same host without the port: that would be another address than the one in the text.
  if (port.length > 6 || Number(port.slice(1)) > 65_535) return null;
  const path = run.slice(host.length + port.length);
  const link = scheme + host + port + (/^[/?#]/.test(path) ? balanced(path) : '');
  let end = link.length;
  while (end > schemeLength && TRAILING.includes(link[end - 1])) end--;
  const shown = link.slice(0, end);
  if (shown.length <= schemeLength || shown.length > MAX_LINK_CHARS) return null;
  if (Math.min(host.length, shown.length - schemeLength) > MAX_HOST_CHARS) return null;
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
  let tries = 0;
  /** Up to here everything is in `parts`. */
  let done = 0;
  for (const { 0: scheme, index } of text.matchAll(SCHEME)) {
    // Inside of a link: "https://a.example/?to=https://b.example". Or the end of another scheme.
    if (index < done || /[a-z0-9]/i.test(text[index - 1] ?? '')) continue;
    if (++tries > MAX_TRIES) break;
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
