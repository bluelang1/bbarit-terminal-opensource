/**
 * What an agent sees of the config through `config.get`, and how its `config.patch` is applied
 * (bbarit-ctl `config get|set`; the remote secretary may only read).
 *
 * The same rule as the local bridge's `read_config` / `write_config` (src-tauri/src/bridge_guard.rs).
 * configSecrets.fixture.json holds the cases both sides are tested with; add new ones there.
 */
import { keepProtectedConfig, redactProtectedConfig } from '../terminal/agentBoardStorage';

/** Shown instead of a secret; written back, it means "keep the saved value". */
export const HIDDEN = '[hidden]';

/** Every value under these keys is hidden (`mcpServers[].env`, `projectConfigs.*.envVars`). */
const ENV_KEYS = ['env', 'envVars'];
/** Endings of a key whose value is hidden, compared without case, `-` and `_`. */
const SECRET_KEY_ENDINGS = ['password', 'passwd', 'token', 'secret', 'apikey', 'accesskey', 'privatekey'];

export function isSecretConfigKey(key: string): boolean {
  const plain = key.replace(/[^\p{Alphabetic}\p{N}]/gu, '').toLowerCase();
  return ENV_KEYS.includes(key) || SECRET_KEY_ENDINGS.some((e) => plain.endsWith(e));
}

type Obj = Record<string, unknown>;
const isObject = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);

/** A copy of `value` with its secrets replaced by `HIDDEN`. */
export function hideConfigSecrets(value: unknown, secret = false): unknown {
  if (Array.isArray(value)) return value.map((v) => hideConfigSecrets(v, secret));
  if (isObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, hideConfigSecrets(v, secret || isSecretConfigKey(k))]));
  }
  return secret && ((typeof value === 'string' && value !== '') || typeof value === 'number') ? HIDDEN : value;
}

/** The value saved at one place in the config, and what a read shows there. */
interface Saved { value: unknown; shown: unknown }

function savedAt(saved: Saved | null, key: string | number): Saved | null {
  if (!saved) return null;
  const { value, shown } = saved;
  const fits = typeof key === 'number' ? Array.isArray(value) && Array.isArray(shown) : isObject(value) && isObject(shown);
  if (!fits || !Object.hasOwn(value as object, key) || !Object.hasOwn(shown as object, key)) return null;
  return { value: (value as Obj)[key], shown: (shown as Obj)[key] };
}

/** Equal as JSON (a key set to undefined counts as missing). */
function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((v, i) => sameJson(v, b[i]));
  if (!isObject(a) || !isObject(b)) return false;
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].every((k) => sameJson(a[k], b[k]));
}

/** The only saved item with the `id` (or `name`) of `item`; the position says nothing in a changed list. */
function sameItem(item: unknown, list: Saved): Saved | null {
  const key = isObject(item) ? ['id', 'name'].find((k) => item[k] !== undefined) : undefined;
  if (!key || !Array.isArray(list.value)) return null;
  const same = list.value.flatMap((v, i) => (isObject(v) && sameJson(v[key], (item as Obj)[key]) ? [i] : []));
  return same.length === 1 ? savedAt(list, same[0]) : null;
}

/**
 * `next` with the saved values put back where it says `HIDDEN`. Throws when it is not certain
 * which saved value is meant; the message names the place, never a value. `route` is the rest of
 * the path a patch went along: a list item on it is the saved item at the same position.
 */
function restoreHidden(next: unknown, saved: Saved | null, place: string, route: string[]): unknown {
  // Not touched by the write, so nothing to look for.
  if (saved && next !== HIDDEN && (next === saved.shown || next === saved.value)) return saved.value;
  if (next === HIDDEN) {
    if (saved?.shown === HIDDEN) return saved.value;
    throw new Error(`Nothing was written: '${place}' says ${HIDDEN}, but it is not certain which saved value that is. Write the real value there or leave it out.`);
  }
  if (isObject(next)) {
    return Object.fromEntries(Object.entries(next).map(([k, v]) => [
      k, restoreHidden(v, savedAt(saved, k), place ? `${place}.${k}` : k, k === route[0] ? route.slice(1) : []),
    ]));
  }
  if (Array.isArray(next)) {
    const byPosition = route.length > 0 || (saved !== null && sameJson(next, saved.shown));
    return next.map((item: unknown, i) => {
      let same = saved && (byPosition ? savedAt(saved, i) : sameItem(item, saved));
      // A secret given to an MCP server must not reach another program through its name.
      if (same && place === 'mcpServers') {
        const [now, before] = [item, same.value].map((s) => (isObject(s) ? [s.command, s.args] : []));
        if (!sameJson(now, before)) same = null;
      }
      return restoreHidden(item, same, `${place}[${i}]`, String(i) === route[0] ? route.slice(1) : []);
    });
  }
  return next;
}

/** A whole config written over `saved`, as the bridge's `write_config` does it. */
export function restoreHiddenConfig(next: unknown, saved: unknown): unknown {
  return restoreHidden(next, { value: saved, shown: hideConfigSecrets(saved) }, '', []);
}

/** `config.get [path]`: without the protected settings, and with the secrets hidden. */
export function readConfigForAgent(config: unknown, path: string): unknown {
  // Hidden before the path is followed: a single value does not say which key it is under.
  const shown = hideConfigSecrets(config);
  const value = path ? path.split('.').reduce<unknown>((o, k) => (o == null ? undefined : (o as Obj)[k]), shown) : shown;
  return redactProtectedConfig(value, path);
}

/** A copy of `target` with `value` at `keys`; missing parents are created, lists stay lists. */
function setIn(target: unknown, keys: string[], value: unknown, place = ''): unknown {
  if (keys.length === 0) return value;
  const [key, ...rest] = keys;
  if (Array.isArray(target)) {
    const index = /^\d+$/.test(key) ? Number(key) : -1;
    if (index < 0 || index > target.length) {
      throw new Error(`Nothing was written: '${place}' is a list, and '${key}' is not a position in it (0 to ${target.length}).`);
    }
    const copy = [...target];
    copy[index] = setIn(target[index], rest, value, `${place}[${index}]`);
    return copy;
  }
  const obj = isObject(target) ? target : {};
  const child = Object.hasOwn(obj, key) ? obj[key] : undefined;
  return { ...obj, [key]: setIn(child, rest, value, place ? `${place}.${key}` : key) };
}

/**
 * `config.patch`: `config` with `value` at `path`. The protected settings keep their values, and
 * `HIDDEN` keeps the saved value at that place. Throws (nothing to write) when that is not certain,
 * or when an MCP server with saved secrets would get another command or arguments.
 */
export function patchConfigForAgent<T>(config: T, path: string, value: unknown): T {
  const keys = path.split('.');
  const saved: Saved = { value: config, shown: hideConfigSecrets(config) };
  const next = keepProtectedConfig<unknown>(config, setIn(saved.shown, keys, value));
  try {
    return restoreHidden(next, saved, '', keys) as T;
  } catch (e) {
    const wroteHidden = JSON.stringify(value)?.includes(HIDDEN);
    if (!wroteHidden && keys[0] === 'mcpServers' && ['command', 'args'].includes(keys[2])) {
      throw new Error(`Nothing was written: '${path}' belongs to an MCP server with saved secret values, and those are not given to another command or other arguments. Write the whole server with its real values, or without them.`);
    }
    throw e;
  }
}
