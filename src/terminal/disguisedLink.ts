import { safeHttpUrl } from './linkMenu';

// An OSC 8 hyperlink shows one text and opens another address. This decides whether the
// text itself names a website, and a different one than the link opens.
//
// 1. Addresses are searched for anywhere in the text; every character that cannot be part
//    of a host ends one. After "https://" or in "www.x.y" any host counts, before "/" any
//    dotted name that is no file name, alone only a name with one of COMMON_DOMAINS.
// 2. Developer text stays quiet: "fs.rm", "README.md", "ASP.NET", and before "/" a name
//    that is part of the target's own path (unless it has a common domain ending).
// 3. The link is disguised when such a host differs from the target's ("www.", port aside).

/** Endings that make a bare "name.ending" an address. Endings that are also ordinary code (io, app, rs, id) are not here. */
const COMMON_DOMAINS = new Set('com net org edu gov mil biz ai co kr jp ru'.split(' '));
/** "bbc.co.uk", "example.com.au" */
const COUNTRY_DOMAIN = /\.(?:co|com|or|org|ne|net|ac|go|gov|edu)\.[a-z]{2}$/;
const PRODUCT_NAMES = new Set('asp.net ado.net vb.net ml.net system.net java.net'.split(' '));
/** Endings that mean a file name even before "/" ("README.md/CHANGELOG.md"). */
const FILE_ENDINGS = new Set((
  'md py sh zip mov js mjs cjs ts mts cts tsx jsx vue svelte json jsonl yaml yml toml lock html htm css scss less txt log pdf png jpg '
  + 'jpeg gif svg webp csv tsv xml java kt kts go cs csproj sln vb fs hs ex exs erl clj scala dart lua cpp cxx hpp hxx '
  + 'swift rb php sql ini cfg conf env bat dll exe jar war tar gz tgz bz xz rar bak orig tmp diff patch proto ipynb wasm '
  + 'map gradle git xcodeproj xcworkspace framework'
).split(' '));
const LOOPBACK = new Set(['localhost', '127.0.0.1']);

const CJK = '\\p{Script=Hangul}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Han}';
const JOINED_WORD = new RegExp(`^([a-z]{2,})(?:([-_])|[${CJK}])`, 'u');
const FOREIGN_ENDING = /[\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Armenian}\p{Script=Cherokee}\p{Script=Lisu}]/u;

/** The visible word(s) of a link, with what touches it on both sides. */
export interface LinkText {
  before: string;
  link: string;
  after: string;
}

/** One spelling for characters that look alike or are invisible; letters of other scripts stay different. */
function clean(text: string): string {
  return text.normalize('NFKC').toLowerCase()
    .replace(/[\u115f\u1160\u2800]/g, ' ') // drawn as blanks, though not whitespace
    .replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, '')
    .replace(/[\u00b7\u0387\u0701\u0702\u06d4\u2027\u2219\u22c5\u3002\u30fb\ua4f8]/g, '.');
}

/** "..." (also "…") ends a host; the length stays the same. */
const splitEllipsis = (text: string) => text.replace(/\.{2,}/g, (dots) => ' '.repeat(dots.length));

function normalizeHost(host: string): string {
  return host.toLowerCase().replace(/\.$/, '').replace(/^www\./, '');
}

/** Host as the browser would read it (punycode for non-ASCII letters); as written when it cannot. */
function parsedHost(host: string): string {
  try {
    return normalizeHost(new URL(`http://${host}`).hostname);
  } catch {
    return host.slice(0, 100);
  }
}

interface Surroundings {
  /** "https://", "ftp://" or the like stands before it. */
  scheme: boolean;
  /** "/" follows (after a port). */
  slash: boolean;
  port: boolean;
  /** Text directly before it. */
  before: string;
  targetPath: string;
}

/** The host a run of host characters names, or null when it is no address. */
function namedHost(run: string, at: Surroundings): string | null {
  const labels = run.split('.');
  // "github.com에서", "github.com-login": the word goes on after the address.
  const joined = JOINED_WORD.exec(labels[labels.length - 1]);
  if (joined && (joined[2] ? !at.scheme && COMMON_DOMAINS.has(joined[1]) : true)) labels[labels.length - 1] = joined[1];
  const host = labels.join('.');
  if (at.scheme) return parsedHost(host);
  if (host === 'localhost' || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return at.slash || at.port ? parsedHost(host) : null;

  const ending = labels[labels.length - 1];
  if (labels.length < 2 || !/^(?:\p{L}[\p{L}\p{M}]+|xn--[a-z0-9-]+)$/u.test(ending)) return null;
  if (labels[0] === 'www' && labels.length > 2) return parsedHost(host);
  const common = COMMON_DOMAINS.has(ending)
    || COUNTRY_DOMAIN.test(host)
    || ending.startsWith('xn--')
    || labels.slice(1, -1).includes('com') // "github.com.login"
    || FOREIGN_ENDING.test(ending) // "cоm" with a Cyrillic letter
    || (/[^a-z]/.test(ending) && ending.length <= 3 && /[a-z]/.test(ending));
  if (common) {
    if (at.slash) return parsedHost(host);
    // "me@example.com" is a mail address, "asp.net" a product.
    return /[\p{L}\p{N}]@$/u.test(at.before) || PRODUCT_NAMES.has(host) ? null : parsedHost(host);
  }
  // Inside a path ("src/foo.bar/x") it is a folder.
  const inPath = /[^/]\/$|^\/$/.test(at.before);
  return at.slash && !inPath && !FILE_ENDINGS.has(ending) && !at.targetPath.includes(host) ? parsedHost(host) : null;
}

/** How much of `rest` (the text after the target's own host) repeats the target's path. */
function ownPathLength(rest: string, paths: string[]): number {
  let longest = 0;
  for (const path of paths) {
    let n = 0;
    while (n < rest.length && rest[n] === path[n]) n++;
    longest = Math.max(longest, n);
  }
  // Not in the middle of a name: "/git" and "/github.com" share no name.
  if (/^[\p{L}\p{N}\p{M}._-]/u.test(rest.slice(longest))) longest = rest.slice(0, longest).search(/[\p{L}\p{N}\p{M}._-]*$/u);
  return longest;
}

export interface DisguisedLink {
  /** Host the text names; null when the text could not be read. */
  shown: string | null;
  /** Host the link opens. */
  target: string;
}

/** Set when the text of a link names a website other than the one `rawTarget` opens. */
export function disguisedLink(text: LinkText | string, rawTarget: string): DisguisedLink | null {
  const url = safeHttpUrl(rawTarget);
  if (!url) return null; // never opened anyway
  const target = new URL(url);
  const real = normalizeHost(target.hostname);
  const fullPath = `${target.pathname}${target.search}${target.hash}`;
  const paths = [splitEllipsis(clean(fullPath))];
  try { paths.push(splitEllipsis(clean(decodeURI(fullPath)))); } catch { /* not valid UTF-8 */ }

  const parts = typeof text === 'string' ? { before: '', link: text, after: '' } : text;
  const before = clean(parts.before);
  const link = clean(parts.link);
  const all = splitEllipsis(before + link + clean(parts.after));
  const linkEnd = before.length + link.length;

  const runs = /[\p{L}\p{N}\p{M}._-]+/gu;
  for (let match = runs.exec(all); match; match = runs.exec(all)) {
    const run = match[0].replace(/^[._-]+/, '');
    const start = match.index + match[0].length - run.length;
    const name = run.replace(/[._-]+$/, '');
    if (!name) continue;
    const previous = all.slice(Math.max(0, start - 300), start);
    const next = all.slice(start + name.length);
    // "https://user:password@host": what stands before "@" is not the host.
    const scheme = /^[^\s/\\?#]*@/.test(next) ? '' : /[a-z0-9]+:\/\/(?:[^\s/\\?#]*@)?$/.exec(previous)?.[0] ?? '';
    const port = /^:\d+/.exec(next)?.[0] ?? '';
    const end = start + name.length + port.length;
    const slash = all[end] === '/';
    const shown = namedHost(name, { scheme: !!scheme, slash, port: !!port, before: previous, targetPath: paths.join('\n') });
    if (shown === null) continue;
    if (shown === real || (LOOPBACK.has(shown) && LOOPBACK.has(real))) {
      // The target's own address may contain others: "proxy.example/github.com/x".
      runs.lastIndex = end + ownPathLength(all.slice(end), paths);
      continue;
    }
    // Something next to the link counts only when the link is part of that address.
    const path = slash ? all.slice(end).search(/[\s"'`<>|│┃()[\]{}]|$/) : 0;
    if (start - scheme.length < linkEnd && end + path > before.length) return { shown, target: target.hostname };
  }
  return null;
}
