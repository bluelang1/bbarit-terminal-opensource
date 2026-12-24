import { safeHttpUrl } from './linkMenu';

// An OSC 8 hyperlink shows one text and opens another address. This decides whether the
// text itself names a website, and a different one than the link opens.

/** Endings of file names that are no internet domains: "main.ts", "Node.js". */
const FILE_ENDINGS = new Set((
  'js mjs cjs ts mts cts tsx jsx json jsonl yaml yml toml lock html htm css scss txt log pdf png jpg jpeg gif svg webp '
  + 'csv xml java kt go cpp hpp swift rb php sql ini cfg conf env'
).split(' '));
/** Endings that are both: "README.md", "docs.rs". */
const FILE_OR_DOMAIN_ENDINGS = new Set(['md', 'rs', 'py', 'sh', 'zip', 'mov']);
/**
 * Domain endings longer than two letters that a text without "/" or "www." must have:
 * "os.path" and "console.info" are no addresses.
 */
const COMMON_DOMAINS = new Set((
  'com net org edu gov mil biz pro app dev site online store shop tech cloud xyz blog news club zone network digital '
  + 'website agency finance bank'
).split(' '));

const OPENING = /^[([{<"'`“‘«]+/;
const CLOSING = /[)\]}>"'`”’».,;:!?…]+$/;

function normalizeHost(host: string): string {
  return host.toLowerCase().replace(/\.$/, '').replace(/^www\./, '');
}

/** Host as the browser would read it (punycode for non-ASCII letters); the text itself when it cannot. */
function parsedHost(address: string, fallback: string): string {
  try {
    return normalizeHost(new URL(address).hostname);
  } catch {
    return fallback.slice(0, 100);
  }
}

/** The host named by one word of the link text, or null when the word is no address. */
function hostInWord(word: string, onlyWord: boolean, target: URL): string | null {
  const text = word.replace(OPENING, '').replace(CLOSING, '');
  const scheme = /^https?:\/\//i.exec(text)?.[0];
  if (scheme) return text.length > scheme.length ? parsedHost(text, text) : null;

  const end = text.search(/[/\\?#]/);
  const host = (end < 0 ? text : text.slice(0, end)).replace(/:\d+$/, '');
  if (/^localhost$/i.test(host) || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return parsedHost(`http://${host}`, host);

  const labels = host.split(/[.\u3002\uff0e\uff61]/);
  const ending = labels[labels.length - 1].toLowerCase();
  if (labels.length < 2 || !labels.every((label) => /^[\p{L}\p{N}\p{M}_-]+$/u.test(label))) return null;
  if (!/^(?:\p{L}[\p{L}\p{M}]+|xn--[a-z0-9-]+)$/u.test(ending) || FILE_ENDINGS.has(ending)) return null;

  if (end < 0 && labels[0].toLowerCase() !== 'www') {
    if (FILE_OR_DOMAIN_ENDINGS.has(ending)) {
      // A file name inside a sentence, or the name of the file the link opens.
      if (!onlyWord || target.pathname.includes(host)) return null;
    } else {
      const lookAlike = /[a-z]/.test(ending) && /[^a-z]/.test(ending); // "cоm" with a Cyrillic letter
      if (!/^[a-z]{2}$/.test(ending) && !COMMON_DOMAINS.has(ending) && !lookAlike) return null;
    }
  }
  return parsedHost(`http://${host}`, host);
}

export interface DisguisedLink {
  /** Host the text names. */
  shown: string;
  /** Host the link opens. */
  target: string;
}

/** Set when `text` names a website other than the one `rawTarget` opens ("www." does not count). */
export function disguisedLink(text: string, rawTarget: string): DisguisedLink | null {
  const url = safeHttpUrl(rawTarget);
  if (!url) return null; // never opened anyway
  const target = new URL(url);
  const real = normalizeHost(target.hostname);
  // Invisible characters could hide an address from this check, not from the reader.
  const words = text.replace(/\p{Cf}/gu, '').split(/\s+/).filter(Boolean);
  for (const word of words) {
    const shown = hostInWord(word, words.length === 1, target);
    if (shown !== null && shown !== real) return { shown, target: target.hostname };
  }
  return null;
}
