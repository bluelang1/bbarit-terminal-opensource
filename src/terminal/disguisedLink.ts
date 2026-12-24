import { safeHttpUrl } from './linkMenu';

// An OSC 8 hyperlink shows one text and opens another address. Opening asks first only when
// the text contains an explicit address, "http(s)://host" or "www.host", of another host.
// Bare names ("github.com", "fs.rm", "README.md") never ask: telling them from ordinary text
// is guesswork, and the hover hint (oscLinkGuard.ts) always shows the real host.

// Browsers read the ideographic full stop as a dot too.
const HOST = '[._-]*[\\p{L}\\p{N}][\\p{L}\\p{N}\\p{M}.\\u3002_-]*';
/** Group 1: the host after a scheme (and "user@"). Group 2: a host that starts with "www.". */
const ADDRESS = new RegExp(
  `https?:/{2,}(?:[^/\\\\?#]*@)?(\\[[\\da-f:.]+\\]|${HOST})|(?<![\\p{L}\\p{N}.-])(www[.\\u3002][\\p{L}\\p{N}_-]+[.\\u3002]${HOST})`,
  'u',
);
/** Unbroken text; quotes, "<>" and table lines cannot be part of an address either. */
const WORDS = /[^\s"<>`\u2500-\u257f]+/g;
/** "github.com에서", "localhost에서", "github.com。次": Korean, Japanese or Chinese text goes on right after the address. */
const JOINED_WORD = /^(localhost|\d+(?:\.\d+){3}|.*?\.[a-z]{2,})(?:\u3002(?![a-z0-9])|[\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]).*$/u;
/** Different names of this computer: the same host when both the text and the target use one. */
const LOOPBACK = new Set(['localhost', '127.0.0.1', '0.0.0.0', '[::1]']);

/** The visible text of a link, with what touches it on both sides. */
export interface LinkText {
  before: string;
  /** "\n" where the text goes on in the next row although the row above is not full. */
  link: string;
  after: string;
}

/** One spelling for full-width and other variants, without what is not visible. */
function clean(text: string): string {
  return text.normalize('NFKC').toLowerCase()
    .replace(/[\u115f\u1160\u2800]/g, ' ') // drawn as blanks, though not whitespace
    .replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, '')
    // A row may break inside an address, but one that starts with an address starts a word,
    // unless the row above ends in "name=" or an encoded character ("%2F").
    .replace(/(?<!=|%[0-9a-f]{2})\n(?=https?:\/\/|www\.)/g, ' ')
    .replace(/\n(?=www\.)/g, '(');
}

/** As the browser reads it (punycode for non-ASCII letters), or as written when it cannot. */
function normalizeHost(written: string): string {
  const host = written.replace(/^[._-]+|[.\u3002_-]+$/g, '').replace(JOINED_WORD, '$1');
  let read = host;
  try {
    read = new URL(`http://${host}`).hostname;
  } catch { /* not a valid host */ }
  return read.replace(/\.$/, '').replace(/^www\./, '');
}

export interface DisguisedLink {
  /** Host the text names; null when the text could not be read. */
  shown: string | null;
  /** Host the link opens. */
  target: string;
}

/** Set when the text of a link shows an explicit address on another host than `rawTarget`. */
export function disguisedLink(text: LinkText, rawTarget: string): DisguisedLink | null {
  const url = safeHttpUrl(rawTarget);
  if (!url) return null; // never opened anyway
  const target = new URL(url).hostname;
  const real = normalizeHost(target);
  const isTarget = (host: string) => host === real || (LOOPBACK.has(host) && LOOPBACK.has(real));
  const rows = clean(text.link).split('\n');
  const link = rows.join('');
  // A link that starts with an address of its own does not continue the text before it.
  const before = /^(?:https?:\/\/|www\.)/.test(link) ? '' : clean(text.before);
  const linkEnd = before.length + link.length;
  let rowEnd = before.length;
  const rowEnds = rows.slice(0, -1).map((row) => (rowEnd += row.length));
  const all = before + link + clean(text.after);

  for (const word of all.matchAll(WORDS)) {
    // Only the first address of a word is where it leads; later ones are query values and the like.
    const address = ADDRESS.exec(word[0]);
    if (!address) continue;
    const start = word.index + address.index;
    if (start >= linkEnd || word.index + word[0].length <= before.length) continue; // next to the link
    const host = address[1] ?? address[2];
    const shown = normalizeHost(host);
    if (isTarget(shown)) continue;
    // "https://github.com" and "docs" in the next row: the host may also end with its row.
    const hostEnd = start + address[0].length;
    const hostStart = hostEnd - host.length;
    if (rowEnds.some((end) => end > hostStart && end < hostEnd && isTarget(normalizeHost(all.slice(hostStart, end))))) continue;
    return { shown, target };
  }
  return null;
}
