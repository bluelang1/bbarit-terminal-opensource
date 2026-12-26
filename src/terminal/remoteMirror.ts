/**
 * Shared remote mirroring logic for Telegram and Discord.
 *
 * Extracted from telegramMirror.ts to avoid code duplication.
 */

import type { Terminal } from 'xterm';
import type { TerminalState } from './terminalStates';

// Lazy import to break circular dependency
let _getStates: () => Map<string, TerminalState>;
export const setTerminalStatesGetter = (getter: () => Map<string, TerminalState>) => {
  _getStates = getter;
};
const getStates = (): Map<string, TerminalState> => {
  if (typeof _getStates !== 'function') return new Map();
  return _getStates();
};

// Screen-snapshot mirroring timings (ms)
const SCREEN_IDLE_FLUSH_MS = 1500;
const SCREEN_MAX_WAIT_MS = 5000;

// ── Shared utilities ──

export const filterMirrorNoise = (text: string) => {
  const lines = String(text || '').split('\n');
  const kept: string[] = [];
  let blankRun = 0;
  for (const line of lines) {
    const t = line.trim();
    if (t === '(thinking)') continue;
    if (!t) {
      blankRun++;
      if (blankRun > 1) continue;
      kept.push('');
      continue;
    }
    blankRun = 0;
    kept.push(line);
  }
  return kept.join('\n');
};

export const redactSecrets = (text: string) => {
  let out = text || '';
  const keys = [
    'OPENAI_API_KEY',
    'CONTEXT7_API_KEY',
    'TELEGRAM_BOT_TOKEN',
    'TELEGRAM_TOKEN',
    'TELEGRAM_CHAT_ID',
    'DISCORD_BOT_TOKEN',
    'DISCORD_TOKEN',
  ];
  for (const k of keys) {
    const re = new RegExp(`(${k}\\s*=\\s*)("[^"]*"|'[^']*'|[^\\s]+)`, 'gi');
    out = out.replace(re, `$1***`);
  }
  out = out.replace(/sk-[A-Za-z0-9_-]{10,}/g, 'sk-***');
  return out;
};

/**
 * The text of a screen that may leave this computer; every screen mirror (XTerminal.tsx's
 * Telegram one too) sends only this. Secrets go first, before the length cut here and the
 * callers' diff, so neither can split `KEY=value` and hide it from the match.
 */
export const mirrorScreenText = (screen: string, maxChars = Infinity): string => {
  const text = redactSecrets(filterMirrorNoise(screen)).replace(/\n{3,}/g, '\n\n').trimEnd();
  return text.length > maxChars ? text.slice(-maxChars) : text;
};

export const readTerminalScreen =(term: Terminal): string => {
  const buf = term.buffer.active;
  const baseY = buf.baseY;
  const lines: string[] = [];
  for (let i = 0; i < term.rows; i++) {
    const line = buf.getLine(baseY + i);
    lines.push(line ? line.translateToString(true) : '');
  }
  return lines.join('\n');
};

// ── Platform config ──

export interface RemotePlatformConfig {
  maxChunkSize: number;        // Telegram: 3900, Discord: 1950
  /** A promise of false: the text did not go out. */
  sendFn: (text: string, channelId?: string) => void | Promise<boolean>;
  stateKey: 'telegram' | 'discord' | 'slack';
}

// Platform-specific state accessors
type PlatformState = {
  enabled: boolean;
  mirrorCommands: boolean;
  mirrorOutput: boolean;
  label?: string;
  chatId?: string;     // telegram
  channelId?: string;  // discord
};

type PlatformKey = 'telegram' | 'discord' | 'slack';

function getPlatformState(st: TerminalState, key: PlatformKey): PlatformState | undefined {
  return st[key] as PlatformState | undefined;
}

function getPlatformChannel(ps: PlatformState): string | undefined {
  return ps.chatId || ps.channelId;
}

// State field helpers — generic across platforms
type ScreenStateFields = {
  snapshot: string | undefined;
  timer: number | null | undefined;
  dirty: boolean | undefined;
  firstDirtyAt: number | null | undefined;
  lastSent: string | undefined;
};

function getScreenState(st: TerminalState, key: PlatformKey): ScreenStateFields {
  if (key === 'telegram') {
    return {
      snapshot: st.telegramScreenSnapshot,
      timer: st.telegramScreenTimer,
      dirty: st.telegramScreenDirty,
      firstDirtyAt: st.telegramScreenFirstDirtyAt,
      lastSent: st.telegramLastSent,
    };
  }
  if (key === 'slack') {
    return {
      snapshot: st.slackScreenSnapshot,
      timer: st.slackScreenTimer,
      dirty: st.slackScreenDirty,
      firstDirtyAt: st.slackScreenFirstDirtyAt,
      lastSent: st.slackLastSent,
    };
  }
  return {
    snapshot: st.discordScreenSnapshot,
    timer: st.discordScreenTimer,
    dirty: st.discordScreenDirty,
    firstDirtyAt: st.discordScreenFirstDirtyAt,
    lastSent: st.discordLastSent,
  };
}

function setScreenSnapshot(st: TerminalState, key: PlatformKey, val: string) {
  if (key === 'telegram') st.telegramScreenSnapshot = val;
  else if (key === 'slack') st.slackScreenSnapshot = val;
  else st.discordScreenSnapshot = val;
}

function setScreenTimer(st: TerminalState, key: PlatformKey, val: number | null) {
  if (key === 'telegram') st.telegramScreenTimer = val;
  else if (key === 'slack') st.slackScreenTimer = val;
  else st.discordScreenTimer = val;
}

function setScreenDirty(st: TerminalState, key: PlatformKey, val: boolean) {
  if (key === 'telegram') st.telegramScreenDirty = val;
  else if (key === 'slack') st.slackScreenDirty = val;
  else st.discordScreenDirty = val;
}

function setScreenFirstDirtyAt(st: TerminalState, key: PlatformKey, val: number | null) {
  if (key === 'telegram') st.telegramScreenFirstDirtyAt = val;
  else if (key === 'slack') st.slackScreenFirstDirtyAt = val;
  else st.discordScreenFirstDirtyAt = val;
}

function setLastSent(st: TerminalState, key: PlatformKey, val: string) {
  if (key === 'telegram') st.telegramLastSent = val;
  else if (key === 'slack') st.slackLastSent = val;
  else st.discordLastSent = val;
}

// ── Screen-snapshot flush ──

export const flushRemoteScreen = (terminalId: string, config: RemotePlatformConfig) => {
  const st = getStates().get(terminalId);
  if (!st || !st.term) return;

  const { stateKey, maxChunkSize, sendFn } = config;
  setScreenTimer(st, stateKey, null);
  setScreenFirstDirtyAt(st, stateKey, null);
  setScreenDirty(st, stateKey, false);

  const trimmed = mirrorScreenText(readTerminalScreen(st.term!));

  const ss = getScreenState(st, stateKey);
  if (!trimmed || trimmed === ss.snapshot) return;

  const prev = ss.snapshot || '';
  setScreenSnapshot(st, stateKey, trimmed);

  const prevLines = prev.split('\n');
  const currLines = trimmed.split('\n');

  let diffStart = 0;
  while (diffStart < prevLines.length && diffStart < currLines.length && prevLines[diffStart] === currLines[diffStart]) {
    diffStart++;
  }

  if (diffStart >= currLines.length) return;

  const newLines = currLines.slice(diffStart);
  const newText = newLines.join('\n').trim();
  if (!newText) return;

  let payload: string;
  if (diffStart < 3 || newLines.length > currLines.length * 0.7) {
    payload = trimmed;
  } else {
    payload = newText;
  }

  if (!payload.trim()) return;

  const ps = getPlatformState(st, stateKey);
  const label = ps?.label ? `[${ps.label}] ` : '';
  const channel = ps ? getPlatformChannel(ps) : undefined;
  const maxChunk = maxChunkSize - label.length;

  const sends: Array<void | Promise<boolean>> = [];
  if (payload.length > maxChunk) {
    const bottomPayload = '...\n' + payload.slice(-maxChunk + 4);
    const topPayload = payload.slice(0, maxChunk);

    const bottomMsg = label + bottomPayload;
    if (ss.lastSent !== bottomMsg) {
      setLastSent(st, stateKey, bottomMsg);
      sends.push(sendFn(bottomMsg, channel));
    }
    if (topPayload.trim() && topPayload.trim() !== bottomPayload.trim()) {
      sends.push(sendFn(label + topPayload + '\n...', channel));
    }
  } else {
    const msg = label + payload;
    if (ss.lastSent === msg) return;
    setLastSent(st, stateKey, msg);
    sends.push(sendFn(msg, channel));
  }
  void Promise.all(sends).then((results) => afterSend(terminalId, st, config, !results.includes(false)));
};

/** A tab that prints nothing more is looked at again after this long, this many times in a row. */
const SCREEN_RESEND_MS = 30_000;
const SCREEN_MAX_RESENDS = 5;
const failedInARow = new WeakMap<TerminalState, Partial<Record<PlatformKey, number>>>();

/**
 * The snapshot was recorded when the send started. If it did not arrive, forget it: the next flush
 * then sends the whole screen as it is by then, not only what changed since the lost one.
 */
const afterSend = (terminalId: string, st: TerminalState, config: RemotePlatformConfig, ok: boolean) => {
  const key = config.stateKey;
  const failures = failedInARow.get(st) ?? {};
  failedInARow.set(st, failures);
  if (ok) {
    failures[key] = 0;
    return;
  }
  setScreenSnapshot(st, key, '');
  setLastSent(st, key, '');
  failures[key] = (failures[key] ?? 0) + 1;
  // With a timer set, new output is about to send the screen anyway.
  if (failures[key] > SCREEN_MAX_RESENDS || getScreenState(st, key).timer || getStates().get(terminalId) !== st) return;
  setScreenTimer(st, key, window.setTimeout(() => {
    setScreenTimer(st, key, null);
    enqueueRemoteOutput(terminalId, '', config);
  }, SCREEN_RESEND_MS));
};

// ── Enqueue output (debounced screen snapshot) ──

export const enqueueRemoteOutput = (terminalId: string, _chunk: string, config: RemotePlatformConfig) => {
  void _chunk;
  const state = getStates().get(terminalId);
  if (!state?.term) return;

  const ps = getPlatformState(state, config.stateKey);
  if (!ps?.enabled || !ps.mirrorOutput) return;

  const ss = getScreenState(state, config.stateKey);
  setScreenDirty(state, config.stateKey, true);
  const now = Date.now();
  if (!ss.firstDirtyAt) setScreenFirstDirtyAt(state, config.stateKey, now);

  if (ss.timer) {
    clearTimeout(ss.timer);
    setScreenTimer(state, config.stateKey, null);
  }

  const firstDirty = getScreenState(state, config.stateKey).firstDirtyAt || now;
  const elapsed = now - firstDirty;
  if (elapsed >= SCREEN_MAX_WAIT_MS) {
    flushRemoteScreen(terminalId, config);
    return;
  }

  const remaining = Math.max(0, SCREEN_MAX_WAIT_MS - elapsed);
  const waitMs = Math.min(SCREEN_IDLE_FLUSH_MS, remaining);
  setScreenTimer(state, config.stateKey, window.setTimeout(() => flushRemoteScreen(terminalId, config), waitMs));
};

// ── Enqueue command ──

/**
 * Sends one submitted command. Raw keystrokes must never come here: they include answers to
 * no-echo prompts. Callers pass lines that libraryCapture.ts accepted as shown on screen.
 */
export const enqueueRemoteCommand = (terminalId: string, data: string, config: RemotePlatformConfig) => {
  const state = getStates().get(terminalId);
  const ps = state && getPlatformState(state, config.stateKey);
  if (!ps?.enabled || !ps.mirrorCommands) return;
  const cmd = data.trim().slice(-4000);
  if (!cmd) return;
  config.sendFn(`${ps.label ? `[${ps.label}] ` : ''}$ ${redactSecrets(cmd)}`, getPlatformChannel(ps));
};
