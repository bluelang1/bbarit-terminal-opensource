// Per-agent usage for Team status and the soft budget (R5 data layer of
// docs/superpowers/specs/2026-12-07-agent-team-usage-budget-design.md). No UI here.
//
// Source, Claude tabs only: the session record the CLI writes, read in Rust by
// `claude_session_usage` (src-tauri/src/claude_usage.rs) incrementally and off the main
// thread. Other CLIs, Claude tabs without a known session id and remote work dirs are
// `unavailable`, never 0.
//
// Definitions (as built, same as claude_usage.rs):
// - requests: distinct model calls of the tab's own (non-sidechain) conversation;
// - contextTokens: input + cache write + cache read of the latest main-chain call;
// - tokens: running sums kept apart (input, cache write, cache read, output) plus a total;
//   no price is applied;
// - subagentRequests / subagentTokens: sidechain calls found in the same file (current CLIs
//   write sub-agents to separate files, which are not read yet, so these are usually 0).
import { useEffect, useRef, useState } from 'react';
import { createStatusPoller, type StatusPoller } from '../git/statusPoll';
import { claudeProjectSessionDir, isLocalWorkDir } from './claudeSessionDir';
import type { AgentLink } from './agentRelay';

/** Slow poll while nothing is catching up. */
export const AGENT_USAGE_POLL_MS = 15_000;
/** Poll while a long record is still being read in 8 MiB steps. */
export const AGENT_USAGE_CATCH_UP_MS = 1_000;

export interface UsageTokens {
  input: number;
  cacheWrite: number;
  cacheRead: number;
  output: number;
  total: number;
}

export type UnavailableReason = 'not-claude' | 'no-session' | 'remote';

export type AgentUsage =
  | { state: 'unavailable'; reason: UnavailableReason }
  /** Eligible, not read yet. */
  | { state: 'pending' }
  /**
   * The read failed. `notFound`: the record was not found (normal right after launch);
   * `misses` counts such reads in a row (capped at NOT_FOUND_GRACE). `lasting`: not found
   * for NOT_FOUND_GRACE reads, or any other error; the view then says "not available".
   */
  | { state: 'error'; error: string; notFound: boolean; misses: number; lasting: boolean }
  | {
      state: 'ok';
      requests: number;
      /** Null before the first call and right after a compaction that gave no size. */
      contextTokens: number | null;
      tokens: UsageTokens;
      subagentRequests: number;
      subagentTokens: number;
      compactions: number;
      /** Latest main-chain call (ms), null when unknown. */
      lastRequestAt: number | null;
      /** False while a long record is still being read: the numbers are still growing. */
      caughtUp: boolean;
      // No read time here on purpose: an entry that did not change must stay equal, so an
      // unchanged poll publishes nothing and the pop-out context key does not change.
      /** The last read failed; the numbers are from the read before it. */
      error?: string;
    };

/** What a caller knows about one tab. */
export interface AgentUsageTarget {
  terminalId: string;
  cliType?: string;
  claudeSessionId?: string;
  /** The tab's work dir (TerminalInstance.lastWorkDir, else the project's). */
  cwd?: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type Eligibility = { ok: true; sessionId: string; cwd: string } | { ok: false; reason: UnavailableReason };

export function usageEligibility(t: AgentUsageTarget): Eligibility {
  if (t.cliType !== 'claude') return { ok: false, reason: 'not-claude' };
  const sessionId = String(t.claudeSessionId || '').trim();
  if (!UUID_RE.test(sessionId)) return { ok: false, reason: 'no-session' };
  if (!isLocalWorkDir(t.cwd)) return { ok: false, reason: 'remote' };
  return { ok: true, sessionId: sessionId.toLowerCase(), cwd: String(t.cwd).trim() };
}

/**
 * Tabs worth polling: every relay child and every tab that started one (a lead), in the order
 * they appear in `tabs`, among tabs that are still open.
 */
export function agentUsageTargets(links: ReadonlyMap<string, AgentLink>, tabs: readonly AgentUsageTarget[]): AgentUsageTarget[] {
  const members = new Set<string>();
  for (const l of links.values()) {
    members.add(l.childId);
    members.add(l.parentId);
  }
  return tabs.filter((t) => members.has(t.terminalId));
}

/** Stable string for effect keys: changes only when what is read changes. */
export function usageTargetsKey(targets: readonly AgentUsageTarget[]): string {
  return targets.map((t) => `${t.terminalId}|${t.cliType ?? ''}|${t.claudeSessionId ?? ''}|${t.cwd ?? ''}`).join('\n');
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);

/** The Rust answer as an `ok` usage; null when it is not one. */
export function normalizeUsage(raw: unknown): Extract<AgentUsage, { state: 'ok' }> | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.requests !== 'number') return null;
  const ts = typeof r.lastRequestAt === 'string' ? Date.parse(r.lastRequestAt) : NaN;
  return {
    state: 'ok',
    requests: num(r.requests),
    contextTokens: typeof r.contextTokens === 'number' && Number.isFinite(r.contextTokens) ? Math.max(0, r.contextTokens) : null,
    tokens: {
      input: num(r.inputTokens),
      cacheWrite: num(r.cacheWriteTokens),
      cacheRead: num(r.cacheReadTokens),
      output: num(r.outputTokens),
      total: num(r.totalTokens),
    },
    subagentRequests: num(r.subagentRequests),
    subagentTokens: num(r.subagentTokens),
    compactions: num(r.compactions),
    lastRequestAt: Number.isNaN(ts) ? null : ts,
    caughtUp: r.caughtUp !== false,
  };
}

export type UsageReadResult = { ok: true; raw: unknown } | { ok: false; error: string };

/**
 * The one error `claude_session_usage` gives for a record it cannot find (also for a folder
 * outside the Claude projects folder, so it is not an existence probe).
 */
export const NOT_FOUND_ERROR = 'session record not found';
/** A second read of a record while the first is still running, before any answer. */
export const BUSY_ERROR = 'session record is being read';
/** "Not found" reads in a row shown as "no usage yet" before the view says "not available". */
export const NOT_FOUND_GRACE = 4;

/** Next usage of one eligible tab after a read. A failed read keeps earlier numbers. */
export function reduceUsage(prev: AgentUsage | undefined, result: UsageReadResult): AgentUsage {
  if (result.ok) {
    const next = normalizeUsage(result.raw);
    if (next) return next;
    result = { ok: false, error: 'unexpected answer' };
  }
  // Another read of the same record was still running (claude_usage.rs BUSY): nothing new.
  if (result.error === BUSY_ERROR && prev) return prev;
  if (prev?.state === 'ok') return { ...prev, error: result.error };
  const notFound = result.error === NOT_FOUND_ERROR;
  const misses = notFound ? Math.min(NOT_FOUND_GRACE, (prev?.state === 'error' && prev.notFound ? prev.misses : 0) + 1) : 0;
  return { state: 'error', error: result.error, notFound, misses, lasting: !notFound || misses >= NOT_FOUND_GRACE };
}

/** Structural equality of plain JSON-like values (usage entries). */
export function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a as object);
  const kb = Object.keys(b as object);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && sameValue((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

/**
 * `next` with every entry equal to `prev`'s replaced by `prev`'s object; `prev` itself when
 * nothing changed (same tabs in the same order, all entries equal).
 */
export function mergeUsageMap(prev: ReadonlyMap<string, AgentUsage>, next: Map<string, AgentUsage>): ReadonlyMap<string, AgentUsage> {
  let changed = prev.size !== next.size;
  const prevKeys = [...prev.keys()];
  let i = 0;
  for (const [id, u] of next) {
    const old = prev.get(id);
    if (prevKeys[i++] !== id) changed = true;
    if (old !== undefined && sameValue(old, u)) next.set(id, old);
    else changed = true;
  }
  return changed ? next : prev;
}

/** Compact count: 999, 1.2k, 12.3k, 123k, 1.2M, 12.3M, 123M, 1.2B. */
export function formatCompact(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '–';
  const v = Math.max(0, Math.round(n));
  if (v < 1000) return String(v);
  // Rounded down, so 999,999 stays "999k" and never shows as "1000k".
  const units: Array<[number, string]> = [[1e9, 'B'], [1e6, 'M'], [1e3, 'k']];
  const [size, unit] = units.find(([s]) => v >= s)!;
  const x = v / size;
  const text = x < 100 ? (Math.floor(x * 10) / 10).toFixed(1).replace(/\.0$/, '') : String(Math.floor(x));
  return `${text}${unit}`;
}

export interface AgentUsageDeps {
  /**
   * `invoke('claude_session_usage', { projectDir, sessionId, workDir })`. `workDir` lets the
   * Rust side also try the folder of the work dir's real path (Claude encodes its physical
   * cwd, so `/tmp/w` is stored under `-private-tmp-w`).
   */
  read: (projectDir: string, sessionId: string, workDir?: string) => Promise<unknown>;
  /** `invoke('get_home_dir')`. */
  getHomeDir: () => Promise<string>;
  /** `invoke('read_env_var', { name: 'CLAUDE_CONFIG_DIR' })`. */
  getClaudeConfigDir: () => Promise<string | null | undefined>;
  now?: () => number;
}

/** Deps over Tauri `invoke` (passed in so this module stays testable without Tauri). */
export function tauriAgentUsageDeps(invoke: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>): AgentUsageDeps {
  return {
    read: (projectDir, sessionId, workDir) => invoke('claude_session_usage', { projectDir, sessionId, workDir: workDir ?? null }),
    getHomeDir: () => invoke<string>('get_home_dir'),
    getClaudeConfigDir: () => invoke<string | null>('read_env_var', { name: 'CLAUDE_CONFIG_DIR' }),
  };
}

export type UsageMap = ReadonlyMap<string, AgentUsage>;

export interface AgentUsagePoller {
  /** Tabs to report on (agentUsageTargets). Ineligible ones are `unavailable` right away. */
  setTargets(targets: readonly AgentUsageTarget[]): void;
  /**
   * Keep polling while held: Team status holds it while open, the budget (R3) while it
   * watches. With no holder the poller is idle (no timer, no reads).
   */
  retain(): () => void;
  /** Change notifications; does not keep the poller running. */
  subscribe(listener: (map: UsageMap) => void): () => void;
  get(): UsageMap;
  /** Read now (shares a read in flight). */
  refresh(): Promise<void>;
  isActive(): boolean;
  dispose(): void;
}

export function createAgentUsagePoller(deps: AgentUsageDeps, opts: { pollMs?: number; catchUpMs?: number } = {}): AgentUsagePoller {
  const now = deps.now ?? Date.now;
  const pollMs = opts.pollMs ?? AGENT_USAGE_POLL_MS;
  const catchUpMs = opts.catchUpMs ?? AGENT_USAGE_CATCH_UP_MS;
  let targets: AgentUsageTarget[] = [];
  let key = '';
  let map: ReadonlyMap<string, AgentUsage> = new Map();
  let holders = 0;
  let poller: StatusPoller | null = null;
  let disposed = false;
  let catchingUp = false;
  let base: Promise<{ home: string; configDir: string | null }> | null = null;
  const listeners = new Set<(m: UsageMap) => void>();

  /** Notifies only when an entry changed; unchanged entries keep their object. */
  const publish = (next: Map<string, AgentUsage>) => {
    const merged = mergeUsageMap(map, next);
    if (merged === map) return;
    map = merged;
    for (const l of [...listeners]) l(map);
  };

  /** Which record a tab's numbers came from: a new session or work dir starts from pending. */
  let sigOf = new Map<string, string>();
  const sig = (e: Eligibility) => (e.ok ? `${e.sessionId}|${e.cwd}` : '');

  /** Unavailable entries for ineligible targets, pending for new eligible ones; drops closed tabs. */
  const rebuild = (): Map<string, AgentUsage> => {
    const next = new Map<string, AgentUsage>();
    const nextSig = new Map<string, string>();
    for (const t of targets) {
      const e = usageEligibility(t);
      const prev = sigOf.get(t.terminalId) === sig(e) ? map.get(t.terminalId) : undefined;
      nextSig.set(t.terminalId, sig(e));
      if (!e.ok) next.set(t.terminalId, { state: 'unavailable', reason: e.reason });
      else next.set(t.terminalId, prev && prev.state !== 'unavailable' ? prev : { state: 'pending' });
    }
    sigOf = nextSig;
    return next;
  };

  const sessionBase = () => {
    // Read once per poller life; a failed lookup is retried on the next read.
    if (!base) {
      base = (async () => {
        let configDir: string | null = null;
        try {
          configDir = String((await deps.getClaudeConfigDir()) || '').trim() || null;
        } catch {
          configDir = null;
        }
        const home = configDir ? '' : await deps.getHomeDir();
        return { home, configDir };
      })();
      base.catch(() => { base = null; });
    }
    return base;
  };

  const run = async () => {
    const list = targets.map((t) => ({ t, e: usageEligibility(t) }));
    let paths: { home: string; configDir: string | null } | null = null;
    const results = new Map<string, { sig: string; usage: AgentUsage }>();
    let anyCatchingUp = false;
    // One tab after another: the Rust side reads under one lock anyway.
    for (const { t, e } of list) {
      if (!e.ok) continue;
      let result: UsageReadResult;
      try {
        paths = paths ?? (await sessionBase());
        const dir = claudeProjectSessionDir(paths.home, e.cwd, paths.configDir);
        result = { ok: true, raw: await deps.read(dir, e.sessionId, e.cwd) };
      } catch (err) {
        result = { ok: false, error: String(err instanceof Error ? err.message : err ?? 'error') };
      }
      const prev = sigOf.get(t.terminalId) === sig(e) ? map.get(t.terminalId) : undefined;
      const u = reduceUsage(prev, result);
      if (u.state === 'ok' && !u.caughtUp) anyCatchingUp = true;
      results.set(t.terminalId, { sig: sig(e), usage: u });
    }
    catchingUp = anyCatchingUp;
    if (disposed) return;
    // Targets may have changed during the read: apply a result only to the same record.
    const next = rebuild();
    for (const [id, r] of results) if (next.has(id) && sigOf.get(id) === r.sig) next.set(id, r.usage);
    publish(next);
  };

  // One run at a time across pollers: release + retain while a read is in flight makes a new
  // StatusPoller, which would otherwise start a second run beside the old poller's.
  let running: Promise<void> | null = null;
  const runOnce = (): Promise<void> => {
    if (!running) running = run().finally(() => { running = null; });
    return running;
  };

  const startPolling = () => {
    if (poller || disposed) return;
    const p = createStatusPoller(runOnce, { baseMs: () => (catchingUp ? catchUpMs : pollMs), now });
    poller = p;
    void p.refresh().then(() => { if (poller === p) p.start(); });
  };

  const stopPolling = () => {
    poller?.stop();
    poller = null;
  };

  return {
    setTargets(next) {
      const nextKey = usageTargetsKey(next);
      if (nextKey === key) return;
      targets = [...next];
      key = nextKey;
      publish(rebuild());
      if (poller) void poller.refresh({ fresh: true });
    },
    retain() {
      if (disposed) return () => {};
      holders += 1;
      if (holders === 1) startPolling();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        holders = Math.max(0, holders - 1);
        if (holders === 0) stopPolling();
      };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    get: () => map,
    refresh: () => (poller ? poller.refresh() : Promise.resolve()),
    isActive: () => poller !== null,
    dispose() {
      disposed = true;
      stopPolling();
      listeners.clear();
    },
  };
}

/**
 * Usage map for a view. Holds the poller while `active` (Team status open); the targets are
 * passed through a ref and applied when their string key changes, so the effect never
 * restarts on a new array or object.
 */
export function useAgentUsage(poller: AgentUsagePoller | null, targets: readonly AgentUsageTarget[], active: boolean): UsageMap {
  const [map, setMap] = useState<UsageMap>(() => poller?.get() ?? new Map());
  const targetsRef = useRef(targets);
  targetsRef.current = targets;
  const key = usageTargetsKey(targets);
  useEffect(() => {
    poller?.setTargets(targetsRef.current);
  }, [poller, key]);
  useEffect(() => {
    if (!poller) return;
    setMap(poller.get());
    return poller.subscribe(setMap);
  }, [poller]);
  useEffect(() => {
    if (!poller || !active) return;
    return poller.retain();
  }, [poller, active]);
  return map;
}
