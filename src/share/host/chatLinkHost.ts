// What the host's panel has to know about the address of a link in the chat: whether the app can open it,
// and how its host reads.

/**
 * Whether the app can open it: the same rule as `^(https?://\w+).+`, what tauri-plugin-shell allows
 * `open` without a scope of our own. It leaves out "http://[::1]/" and "https://-a.example/".
 * `href` is `URL.href`, whose host is ASCII.
 */
export const appCanOpen = (href: string): boolean => /^https?:\/\/\w./.test(href);

/** No label of a host is longer, "xn--" included. */
const MAX_LABEL_CHARS = 63;

/** A label of a host that starts with "xn--" (RFC 3492). Throws when it is none. */
function decodeLabel(label: string): string {
  if (label.length > MAX_LABEL_CHARS) throw new RangeError(label);
  const code = label.slice(4);
  const out = Array.from(code.slice(0, Math.max(0, code.lastIndexOf('-'))));
  let [n, i, bias, at] = [128, 0, 72, out.length ? out.length + 1 : 0];
  // Each step of the two outer loops takes a character, and `delta` is a safe integer: all of them end.
  while (at < code.length) {
    const before = i;
    for (let weight = 1, k = 36; ; k += 36) {
      const digit = parseInt(code[at++] ?? '', 36);
      if (Number.isNaN(digit)) throw new RangeError(label);
      // parseInt has 0-9 first, and Punycode has a-z first.
      const value = digit < 10 ? digit + 26 : digit - 10;
      i += value * weight;
      if (!Number.isSafeInteger(i)) throw new RangeError(label);
      const limit = Math.min(26, Math.max(1, k - bias));
      if (value < limit) break;
      weight *= 36 - limit;
    }
    let delta = Math.floor((i - before) / (before === 0 ? 700 : 2));
    delta += Math.floor(delta / (out.length + 1));
    let steps = 0;
    for (; delta > 455; steps += 36) delta = Math.floor(delta / 35);
    bias = steps + Math.floor((36 * delta) / (delta + 38));
    n += Math.floor(i / (out.length + 1));
    i %= out.length + 1;
    out.splice(i++, 0, String.fromCodePoint(n));
  }
  return out.join('');
}

/** "xn--3e0b707e.example (한국.example)": the first is what it is, the second what it looks like. */
export function hostText(host: string): string {
  try {
    const readable = host.split('.').map((label) => (label.startsWith('xn--') ? decodeLabel(label) : label)).join('.');
    return readable === host ? host : `${host} (${readable})`;
  } catch {
    return host;
  }
}
