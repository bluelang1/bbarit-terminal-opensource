// Which key submits Claude Code's prompt. Claude Code lets users rebind keys in
// keybindings.json ("Chat" context); with `"enter": "chat:newline"` a plain CR only adds a
// newline, so automatic input (relay briefs, agent send, notes, ctl writes) would sit in the
// input box. The Rust command `claude_chat_keybindings` returns only the Chat bindings; this
// module picks the bytes the app can send for chat:submit and caches the pick.
// Shift+Enter and Cmd+Enter use the same kitty CSI-u bytes the terminal sends for a person's
// key press (ENTER_BYTES in src/XTerminal.tsx; neither is gated by the csiUKeys setting).
import { isOtherAgentKind } from './agentReadiness';
import type { AgentTabState } from './programStatus';

export type ChatBindings = Record<string, string | null | undefined>;
/** What `claude_chat_keybindings` returns: only the Chat and Autocomplete contexts. */
export interface ClaudeKeybindings { chat?: ChatBindings; autocomplete?: ChatBindings }

/** Bytes for one submit and how many presses (2 when the first only closes autocomplete). */
export interface SubmitSpec {
  key: string;
  presses?: number;
  /** It is the best there is, but nobody knows that it sends. */
  uncertain?: true;
  /**
   * Claude Code may be there: also a key that does send can take an entry of a menu instead. That the
   * text went out is known only from the report of the prompt (promptReported in inputBox.ts).
   */
  needsReport?: true;
  /** `key` is a plain Enter, because no agent is known to run there, and Enter does not send in this Claude Code. */
  isNotSending?: true;
  /** A tab of the kind `claude`, whatever runs there now. Only there may the text of a guest be typed (inputGate.ts). */
  isClaudeTab?: true;
  /** A tab for another agent (`isOtherAgentKind`), whatever runs there now: src/terminal/manualTab.ts. */
  isOtherAgentTab?: true;
}

export const CLAUDE_SUBMIT_BYTES = { enter: '\r', 'shift+enter': '\x1b[13;2u', 'cmd+enter': '\x1b[13;9u' } as const;
export type ClaudeSubmitVia = keyof typeof CLAUDE_SUBMIT_BYTES;

export interface ClaudeSubmitPick {
  key: string;
  via: ClaudeSubmitVia;
  /**
   * The submit key is bound to autocomplete:dismiss in the Autocomplete context: when the text
   * opens the menu (slash command, @mention) the first press only closes it.
   */
  dismissesAutocomplete?: boolean;
  /** Set when Enter no longer submits and no submit key the app can encode is bound. */
  reason?: string;
}

const MODIFIER_ALIASES: Record<string, string> = {
  command: 'cmd', meta: 'cmd', super: 'cmd', win: 'cmd',
  control: 'ctrl', option: 'alt', opt: 'alt',
};
const MODIFIER_ORDER = ['ctrl', 'alt', 'shift', 'cmd'];

/** `Meta+Return` → `cmd+enter`; modifiers in a fixed order. */
export function normalizeKeyName(raw: string): string {
  const parts = String(raw || '').toLowerCase().split('+').map((p) => p.trim()).filter(Boolean)
    .map((p) => MODIFIER_ALIASES[p] || (p === 'return' ? 'enter' : p));
  const mods = parts.filter((p) => MODIFIER_ORDER.includes(p)).sort((a, b) => MODIFIER_ORDER.indexOf(a) - MODIFIER_ORDER.indexOf(b));
  const rest = parts.filter((p) => !MODIFIER_ORDER.includes(p));
  return [...new Set(mods), ...rest].join('+');
}

function bindingMap(bindings: ChatBindings | null | undefined): Map<string, string | null> {
  const map = new Map<string, string | null>();
  for (const [k, v] of Object.entries(bindings || {})) {
    if (v === undefined) continue;
    map.set(normalizeKeyName(k), typeof v === 'string' ? v : null);
  }
  return map;
}

export function pickClaudeSubmitKey(bindings: ChatBindings | null | undefined, autocomplete?: ChatBindings | null): ClaudeSubmitPick {
  const map = bindingMap(bindings);
  const ac = bindingMap(autocomplete);
  const withMenu = (pick: ClaudeSubmitPick): ClaudeSubmitPick => (
    ac.get(pick.via) === 'autocomplete:dismiss' ? { ...pick, dismissesAutocomplete: true } : pick
  );
  const enter = map.get('enter');
  if (enter === undefined || enter === 'chat:submit') return withMenu({ key: CLAUDE_SUBMIT_BYTES.enter, via: 'enter' });
  for (const via of ['shift+enter', 'cmd+enter'] as const) {
    if (map.get(via) === 'chat:submit') return withMenu({ key: CLAUDE_SUBMIT_BYTES[via], via });
  }
  return {
    key: CLAUDE_SUBMIT_BYTES.enter,
    via: 'enter',
    reason: `Claude submit key is not Enter and cannot be sent (Enter is ${enter === null ? 'unbound' : enter}; bind shift+enter or cmd+enter to chat:submit in Claude Code's keybindings.json)`,
  };
}

/** Text that leaves Claude Code's autocomplete menu open: a slash command or a trailing @mention. */
export function opensAutocomplete(text: string): boolean {
  const t = String(text || '');
  if (/^\s*\//.test(t)) return true;
  const tokens = t.split(/\s+/).filter(Boolean);
  return tokens.length > 0 && tokens[tokens.length - 1].startsWith('@');
}

/** Submit spec for this pick and text: twice when the first press only closes the menu. */
export function submitSpecFor(pick: ClaudeSubmitPick, text: string): SubmitSpec {
  const presses = pick.dismissesAutocomplete && opensAutocomplete(text) ? 2 : 1;
  return { key: pick.key, presses, ...(pick.reason ? { uncertain: true } : {}) };
}

// ── cache ──────────────────────────────────────────────────────────────────
const DEFAULT_PICK: ClaudeSubmitPick = { key: CLAUDE_SUBMIT_BYTES.enter, via: 'enter' };
export const REFRESH_MIN_INTERVAL_MS = 2000;
let current: ClaudeSubmitPick = DEFAULT_PICK;
/** The bindings were read at least once. Until then `current` is a guess. */
let isLoaded = false;
let lastLoadAt = Number.NEGATIVE_INFINITY;
let inflight: Promise<void> | null = null;

export function claudeSubmitKey(): ClaudeSubmitPick {
  return current;
}

export function resetClaudeSubmitKey(): void {
  current = DEFAULT_PICK;
  isLoaded = false;
  lastLoadAt = Number.NEGATIVE_INFINITY;
  inflight = null;
}

/**
 * Reload the bindings (startup, window focus, before a relay run). A failed load keeps the
 * last pick; calls within REFRESH_MIN_INTERVAL_MS share one load unless forced.
 */
export function refreshClaudeSubmitKey(
  load: () => Promise<ClaudeKeybindings | null | undefined>,
  opts: { force?: boolean; now?: number } = {},
): Promise<void> {
  const now = opts.now ?? Date.now();
  if (inflight) return inflight;
  if (!opts.force && now - lastLoadAt < REFRESH_MIN_INTERVAL_MS) return Promise.resolve();
  lastLoadAt = now;
  inflight = load()
    .then((b) => { current = pickClaudeSubmitKey(b?.chat, b?.autocomplete); isLoaded = true; })
    .catch(() => { /* keep the last pick */ })
    .finally(() => { inflight = null; });
  return inflight;
}

/** The configured Claude submit for this text (the relay brief uses it before any 7501 report). */
export function claudeSubmitSpec(text = ''): SubmitSpec {
  return submitSpecFor(current, text);
}

/**
 * What presses "submit" in this terminal. Only a Claude tab where Claude Code is running now
 * (`agentRunning`: an OSC 7501 record is held — see agentProgramRunning; Claude clears it on
 * exit) uses the configured key. A tab where Claude exited or has not started is a zsh prompt
 * and gets CR, and so does a permission/question dialog (blocked: not the Chat context). That CR is
 * `uncertain`: Claude Code may run there without a report (after a restart of the app, or when an old
 * report was dropped), and take it as a line break or as the answer to a dialog.
 */
export function submitKeyForTerminal(t: { cliType?: string; state?: AgentTabState; agentRunning?: boolean; text?: string }): SubmitSpec {
  const enter: SubmitSpec = { key: CLAUDE_SUBMIT_BYTES.enter, presses: 1 };
  if (t.cliType === 'claude') {
    const claudeTab = { needsReport: true, isClaudeTab: true } as const;
    if (!t.agentRunning || t.state === 'blocked') {
      return { ...enter, uncertain: true, ...claudeTab, ...(current.via === 'enter' ? {} : { isNotSending: true }) };
    }
    return { ...claudeSubmitSpec(t.text || ''), ...(isLoaded ? {} : { uncertain: true }), ...claudeTab };
  }
  const kind = isOtherAgentKind(t.cliType) ? { isOtherAgentTab: true } as const : {};
  if (!t.agentRunning) return { ...enter, ...kind };
  // An agent that reports its state in another tab may be Claude Code as well, started by hand. That
  // one has no hook for its prompts, so only the host can say there that the box is empty.
  const isEnterSure = isLoaded && current.via === 'enter' && !current.reason;
  return { ...enter, ...(isEnterSure ? {} : { uncertain: true }), needsReport: true, ...kind };
}
