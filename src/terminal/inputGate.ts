// 자동 입력 게이트 — 사람 말고 다른 경로(ctl, 스케줄러, 메신저, 릴레이, 허브 등)가 사용자
// 터미널 PTY 에 쓰는 글자는 모두 여기를 거친다. 터미널마다 하나의 직렬 큐, 사람이 조용할
// 때까지 대기, bracketed paste, Enter 는 따로, OSC 7501 blocked 면 거부.
// 설계: docs/AGENT_INPUT_GATE.md
import {
  type BoxContent, boxContentOf, putBackBoxContent,
  automaticBytesStay, automaticTextComes, automaticTextGone, automaticTextStays, automaticWriteComes, automaticWriteOver, CLEAR_PRESS_GAP_MS, clearPresses, comparableInput, confirmInputBoxEmpty, dropInputBox, feedInputBox,
  guestTextComes, guestTextGone, inputBoxMayHoldText, isTerminalElsewhere, isTerminalHere, knownTextOf, leftoverOf, lineTextStays, markInputBox, markLeftover, noteEnter, noteEnterAfterStash,
  noteMouseReport, noteStashKey, resetInputBoxes, setTerminalIsHere, wasPoppedOut,
} from './inputBox';
import { agentPresenceHere } from './agentPresence';
import { feedTerminalInput } from './lastCommand';
import type { AgentTabState } from './programStatus';
import { terminalSubmitDelayMs } from './terminalSubmit';
import { BRACKETED_PASTE_END, BRACKETED_PASTE_START, stripBracketedPasteEnd, writePasteChunked } from './pasteChunks';
import { looksLikePlainShellPrompt } from './agentReadiness';

export const QUIET_MS = 3000;
export const MAX_WAIT_MS = 20000;
/** 쓰기 함수가 없을 때 기다리는 시간(기존 Telegram 재시도 시간과 같다). */
export const WRITER_WAIT_MS = 7000;
export const POLL_MS = 100;
export const MIN_SUBMIT_DELAY_MS = 200;

export type AutoInputSource =
  | 'ctl' | 'scheduler' | 'telegram' | 'discord' | 'slack'
  | 'devreview' | 'hub' | 'editor' | 'kanban' | 'button' | 'agent' | 'model-fallback' | 'other'
  // A guest of a shared tab (src/share/host/collabQueue.ts). Never forced.
  | 'collab';

export type PtyWriter = (data: string) => void;

export interface AutoInputOptions {
  /**
   * Whose text it is, which decides when it waits for the input box of an agent tab (`isBoxHeld`).
   * `foreign`, also when left out: a guest of a shared tab wrote it. It waits whenever text may be there, and
   * is refused at once (`not-claude`) in every tab that is not a Claude tab.
   * `own`: the app, the host's agents and jobs, and the host's chats (whoever may send commands there runs
   * things in the tab anyway). It waits only behind text that the app knows of, or nothing but a click at
   * this computer would let a team of agents, or the host on the phone, go on after an Esc.
   */
  origin?: 'foreign' | 'own';
  /**
   * The one exception from `not-claude`: the host has looked at the screen and pressed Send for this request of
   * a guest, in a tab for another agent that does not report its state (manualTab.ts). Only the line of requests
   * says so (collabQueueHost.ts), and only for that click. Nowhere else does it change anything.
   */
  hostSent?: boolean;
  /**
   * The text is this guest's (source 'collab'). When it was written and its Enter does not come,
   * the terminal is marked (`leftoverOf`, inputBox.ts): no other automatic input is written there,
   * forced or not, until the person at this computer has sent or cleared the text.
   */
  guestName?: string;
  /** false: the host chose that name, with a personal invite. Left out, it counts as self-chosen. */
  guestCommon?: boolean;
  /** 기본 true. 텍스트 뒤에 Enter 를 따로 보낸다. */
  submit?: boolean;
  /** blocked 상태여도 쓴다(사용자가 직접 누른 버튼 등). */
  force?: boolean;
  /**
   * Narrow exception for the model limit fallback (docs/MODEL_LIMIT_FALLBACK.md): a lone Esc with
   * `submit: false` may pass while the tab is blocked, to close Claude Code's rate-limit dialog
   * right after the limit event. Any other text still gets 'blocked'.
   */
  closeLimitDialog?: boolean;
  quietMs?: number;
  maxWaitMs?: number;
  /**
   * While the text in the input box holds this back (`isBoxHeld`), wait for as long as that takes, not
   * only `maxWaitMs`. For what nobody waits for an answer to: a note, a scheduled run.
   */
  waitForBox?: boolean;
  /** For the notice: how many the sender has, with this one, when it hands them over one by one. */
  waitingCount?: () => number;
  /** 본문과 Enter 사이 간격. 기본 max(200, terminalSubmitDelayMs(text)) — 에이전트 TUI 용. 셸은 200. */
  submitDelayMs?: number;
  source: AutoInputSource;
  /** Submit key bytes, or bytes + presses (default: the resolver's answer for this terminal, else CR). */
  submitKey?: string | SubmitSpec;
  /**
   * 등록된 쓰기 함수가 없을 때 쓸 함수(예: 이 창에 마운트되지 않은 팝아웃 터미널에
   * invoke('write_to_pty') 로 직접 쓰기). 이 경우 blocked/bracketed 정보는 없다.
   */
  fallbackWrite?: PtyWriter;
  /**
   * Asked once more right before the text is written (after the quiet wait). False: the
   * request is dropped unwritten with 'cancelled' (the caller's reason for it went away while
   * it waited in the queue, e.g. the soft budget note after a new assignment). Asked again and
   * again while it waits for the input box, so that it is not counted there any longer.
   */
  stillWanted?: () => boolean;
  /** Right after the last `stillWanted`, before the first byte: from now on it is not called off any more. */
  onWriting?: () => void;
  /**
   * Asked after the submit delay and before every Enter press (the owed one after a dialog, too),
   * ahead of the gate's own checks. False, or a failure: Enter is not pressed, the text stays in
   * the input box and the result is 'cancelled'. Human keys are held meanwhile, so answer soon.
   */
  beforeSubmit?: () => boolean | Promise<boolean>;
}

export type AutoInputResult =
  | { ok: true; waitedMs: number }
  | {
      ok: false;
      /**
       * `elsewhere`: the tab is open in another window, and its key that sends is not known here.
       * `not-claude`: text of a guest, for a tab without Claude Code.
       */
      reason: 'blocked' | 'typing' | 'no-writer' | 'disposed' | 'cancelled' | 'not-blocked' | 'elsewhere' | 'not-claude';
      /**
       * With any reason: the text was written, or part of it, and its Enter was not pressed (or not as often
       * as needed). Never send the same text again: it may still be in the input box. Not set: nothing was
       * written. `unsent` is the one case in which the gate still presses the Enter itself.
       */
      written?: true;
      /**
       * Only with 'blocked': the text was already pasted when the agent went blocked (a
       * permission dialog opened before Enter), so Enter was not pressed and the text is left
       * unsent in the input box. Do not send the same text again: it would be pasted twice.
       * The gate keeps it as this terminal's pending unsent text and presses Enter once the
       * dialog is answered (see `pending`).
       */
      unsent?: true;
      /** With `unsent`: settles when the gate submitted the pending text or dropped it. */
      pending?: Promise<UnsentOutcome>;
    };

/**
 * What became of text left unsent behind a dialog. `sent`: the gate pressed the owed Enter.
 * `merged`: a forced input (a person's click or remote key) with no dialog open was written after
 * it and submitted, so the text went out together with that input (do not send it again).
 * Dropped, no Enter pressed: `human` (a person typed into the tab, or a forced input that did
 * not submit, while no dialog was open: they took over the input box), `gone` (the agent ended:
 * it cleared its status or a shell prompt shows), `unknown` (the tab's status was lost, e.g. the
 * stale-status cleanup or a pop-out detach: whether the agent still runs cannot be confirmed),
 * `disposed` (terminal closed), `cancelled` (dropQueuedAutoInput / cancelPendingUnsent).
 */
export type UnsentOutcome =
  | { outcome: 'sent' }
  | { outcome: 'merged' }
  | { outcome: 'dropped'; why: 'human' | 'gone' | 'unknown' | 'disposed' | 'cancelled' };

/** How long the tab must have left `blocked` before the pending Enter (the TUI redraws its input). */
export const UNSENT_SETTLE_MS = 500;

/** XTerminal 이 등록한다 — 마운트된 터미널의 writer, 7501 상태, bracketed paste 모드. */
export interface InputGateHost {
  getWriter?: (terminalId: string) => PtyWriter | null | undefined;
  getAgentState?: (terminalId: string) => AgentTabState | undefined;
  isBracketedPaste?: (terminalId: string) => boolean;
  /** The width of the terminal, which tells how many rows a text takes. Absent: not known. */
  getColumns?: (terminalId: string) => number | undefined;
  /**
   * A status-reporting agent still runs in the tab (programStatus agentProgramRunning). After
   * Claude Code exits it sends `state=clear` and the rollup reads idle, so the state alone cannot
   * tell. Asked before pressing a pending Enter; absent = no answer (not checked).
   */
  isAgentRunning?: (terminalId: string) => boolean;
  /** Saved output is being replayed into the tab: no pending Enter is pressed meanwhile. */
  isReplaying?: (terminalId: string) => boolean;
}

export interface InputGateClock {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

const defaultClock: InputGateClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }),
};

interface HeldInput { data: string; write: PtyWriter }

/** Text the gate pasted but could not submit because a dialog opened before Enter. */
interface PendingUnsent {
  text: string;
  at: number;
  source: AutoInputSource;
  /** Submit bytes and the presses still owed (a two-press submit may have sent the first). */
  key: string;
  presses: number;
  quietMs: number;
  /** The request's own options, so the Enter resolves the same writer (fallbackWrite, button tracking). */
  opts: AutoInputOptions;
  outcome: Promise<UnsentOutcome>;
  settle: (o: UnsentOutcome) => void;
}

interface GateState {
  lastHumanAt: number;
  chain: Promise<unknown>;
  writing: boolean;
  /** 자동 쓰기 중 사람이 Ctrl-C 를 눌렀다 — 남은 Enter 를 보내지 않는다. */
  cancelled: boolean;
  held: HeldInput[];
  /** dropQueuedAutoInput 가 올린다 — 그 전에 들어온 요청은 쓰지 않고 'cancelled' 로 끝난다. */
  epoch: number;
  /** At most one: later non-forced requests wait for it to settle, so nothing is glued to it. */
  pending: PendingUnsent | null;
  /** The Ctrl+U of Clear is being pressed. That runs beside the chain. */
  clearing: boolean;
  /**
   * Requests that wait for the input box, in order. Not in the chain: a click must not wait behind
   * them, least of all the one that clears the box.
   */
  lane: { job: string | undefined; count: AutoInputOptions['waitingCount']; isHeld: () => boolean }[];
}

let host: InputGateHost | null = null;
let fallbackWriterResolver: ((terminalId: string) => PtyWriter | null | undefined) | null = null;
/** Last rows of a terminal as plain text (App's readTerminalTail), for the shell-prompt check. */
type TailReader = (terminalId: string) => Promise<string> | string;
let tailReader: TailReader | null = null;
/**
 * Bytes for one submit press and how many presses (2: the first only closes a menu). `uncertain`: it
 * may not send there. `needsReport`: only Claude's report of the prompt proves that the input box is
 * empty, not the key (claudeSubmitKey.ts).
 */
export interface SubmitSpec {
  key: string; presses?: number; uncertain?: true; needsReport?: true; isNotSending?: true;
  /** The kind of tab, whatever runs there now. Neither set: no text of a guest is typed there. */
  isClaudeTab?: true; isOtherAgentTab?: true;
}
type SubmitKeyResolver = (terminalId: string, text: string) => string | SubmitSpec | null | undefined;
let submitKeyResolver: SubmitKeyResolver | null = null;
/** Gap between two submit presses (Claude Code redraws after closing its autocomplete menu). */
export const SUBMIT_REPEAT_GAP_MS = 300;
let clock: InputGateClock = defaultClock;
const gates = new Map<string, GateState>();

function gateFor(terminalId: string): GateState {
  let g = gates.get(terminalId);
  if (!g) {
    g = {
      lastHumanAt: 0, chain: Promise.resolve(), writing: false, cancelled: false, held: [], epoch: 0, pending: null, clearing: false, lane: [],
    };
    gates.set(terminalId, g);
  }
  return g;
}

export function setInputGateHost(next: InputGateHost | null): void {
  host = next;
  setTerminalIsHere(next && ((terminalId) => !!next.getWriter?.(terminalId)));
}

/**
 * App registers how to read a terminal's last rows. Right before a pending Enter the gate drops
 * the text as `gone` when they look like a plain shell prompt (the agent crashed to the shell).
 */
export function setInputGateTailReader(reader: TailReader | null): void { tailReader = reader; }

/** App 이 terminalWritersRef 를 쓰기 함수 공급원으로 등록한다(호스트 다음 순위). */
export function setInputGateFallbackWriter(resolver: ((terminalId: string) => PtyWriter | null | undefined) | null): void {
  fallbackWriterResolver = resolver;
}

/**
 * App registers which bytes submit in a terminal (Claude Code may have Enter rebound to newline:
 * src/terminal/claudeSubmitKey.ts). Asked when the gate presses Enter.
 */
export function setInputGateSubmitKeyResolver(resolver: SubmitKeyResolver | null): void {
  submitKeyResolver = resolver;
}

function toSpec(value: string | SubmitSpec | null | undefined): SubmitSpec {
  if (!value) return { key: '\r', presses: 1 };
  if (typeof value === 'string') return { key: value, presses: 1 };
  return {
    key: value.key || '\r',
    presses: Math.max(1, Math.min(2, Math.floor(value.presses ?? 1))),
    ...(value.uncertain ? { uncertain: true } : {}),
    ...(value.needsReport ? { needsReport: true } : {}),
    ...(value.isNotSending ? { isNotSending: true } : {}),
    ...(value.isClaudeTab ? { isClaudeTab: true } : {}),
    ...(value.isOtherAgentTab ? { isOtherAgentTab: true } : {}),
  };
}

/** The submit for a terminal and the text just typed (CR once unless the resolver says otherwise). */
export function submitKeyFor(terminalId: string, text = ''): SubmitSpec {
  try {
    return toSpec(submitKeyResolver?.(terminalId, text));
  } catch {
    return toSpec(null);
  }
}

export function setInputGateClock(next: Partial<InputGateClock> | null): void {
  clock = next ? { ...defaultClock, ...next } : defaultClock;
}

// ── Recent automatic inputs (request history, src/terminal/claudePromptReport.ts) ──
/** How long after its Enter a text still counts as typed by the app. */
export const AUTOMATIC_INPUT_MS = 30_000;
const MAX_AUTOMATIC_INPUTS = 20;
/** Sources behind which a person just clicked something in the app. */
const CLICKED_SOURCES: ReadonlySet<AutoInputSource> = new Set(['button', 'hub', 'editor', 'kanban']);
const automaticInputs = new Map<string, { text: string; at: number }[]>();

const freshAutomaticInputs = (terminalId: string) => (
  (automaticInputs.get(terminalId) ?? []).filter((r) => clock.now() - r.at <= AUTOMATIC_INPUT_MS)
);

/** Called right before the Enter (each press again, so a repeated press only moves the time). */
function noteAutomaticInput(terminalId: string, text: string, source: AutoInputSource): void {
  if (CLICKED_SOURCES.has(source) || isKeyInput(text)) return;
  const comparable = comparableInput(text);
  if (!comparable) return;
  const others = freshAutomaticInputs(terminalId).filter((r) => r.text !== comparable);
  automaticInputs.set(terminalId, [...others, { text: comparable, at: clock.now() }].slice(-MAX_AUTOMATIC_INPUTS));
}

/**
 * Did the app itself, not a person, submit `text` in this terminal just now? A yes is used up,
 * so the same text sent by the person right after counts as theirs. `prefix`: `text` is only
 * the beginning of what was submitted.
 */
export function takeAutomaticInput(terminalId: string, text: string, prefix = false): boolean {
  const comparable = comparableInput(text);
  const recent = freshAutomaticInputs(terminalId);
  const index = recent.findIndex((r) => (prefix ? r.text.startsWith(comparable) : r.text === comparable));
  if (index >= 0) recent.splice(index, 1);
  if (recent.length > 0) automaticInputs.set(terminalId, recent); else automaticInputs.delete(terminalId);
  return index >= 0;
}

/** 테스트용: 모든 상태와 등록을 지운다. */
export function resetInputGate(): void {
  automaticInputs.clear();
  boxGiven.clear();
  for (const g of gates.values()) dropPending(g, 'disposed');
  gates.clear();
  resetInputBoxes();
  host = null;
  fallbackWriterResolver = null;
  tailReader = null;
  submitKeyResolver = null;
  clock = defaultClock;
}

/** 터미널이 닫히면 기록과 보류 키를 버린다. 대기 중인 요청은 writer 가 없어 끝난다. */
export function disposeInputGate(terminalId: string): void {
  automaticInputs.delete(terminalId);
  boxGiven.delete(terminalId);
  dropInputBox(terminalId);
  const g = gates.get(terminalId);
  if (!g) return;
  g.held = [];
  g.lastHumanAt = 0;
  dropPending(g, 'disposed');
}

/**
 * 이 터미널에 쌓인 자동 입력을 버린다(agent stop). 아직 쓰지 않은 요청(쓰기 함수·조용함을
 * 기다리는 중이거나 줄 서 있는 것)은 쓰지 않고 'cancelled' 로 끝나고, 본문을 쓰는 중인 요청은
 * 남은 Enter 를 보내지 않는다. 이 뒤에 넣은 요청(인터럽트 키)은 그대로 돈다. 보류한 사람 키는
 * 건드리지 않는다. 승인 창 뒤에 남은 보내지 않은 글(pending)도 Enter 를 누르지 않고 버린다
 * (글은 입력창에 그대로 남는다).
 */
export function dropQueuedAutoInput(terminalId: string): void {
  const g = gates.get(terminalId);
  if (!g) return;
  g.epoch += 1;
  if (g.writing) g.cancelled = true;
  dropPending(g, 'cancelled');
}

function dropPending(g: GateState, why: Extract<UnsentOutcome, { outcome: 'dropped' }>['why']): void {
  const rec = g.pending;
  if (!rec) return;
  g.pending = null;
  rec.settle({ outcome: 'dropped', why });
}

/**
 * Drops this terminal's pending unsent text without pressing Enter (`cancelled`), e.g. when the
 * caller that queued it stopped. With `source`, only text that source queued. The text stays in
 * the input box. True when one was dropped.
 */
export function cancelPendingUnsent(terminalId: string, source?: AutoInputSource): boolean {
  const g = gates.get(terminalId);
  if (!g?.pending || (source && g.pending.source !== source)) return false;
  dropPending(g, 'cancelled');
  return true;
}

/** The text this terminal holds unsent behind a dialog, if any (for display; never re-send it). */
export function pendingUnsentText(terminalId: string): string | null {
  return gates.get(terminalId)?.pending?.text ?? null;
}

// 사람이 "치는 중" 이 아닌 입력 — 마우스·포커스 보고와 터미널 질의 응답(DA, CPR, DECRPM,
// OSC/DCS 응답). xterm onData 로 오지만 사람이 친 글자가 아니다.
const NON_TYPING_INPUT = new RegExp([
  '^(?:\\x1b\\[<\\d+;\\d+;\\d+[Mm])+$',     // SGR 마우스
  '^(?:\\x1b\\[M[\\s\\S]{3})+$',            // X10 마우스
  '^\\x1b\\[[IO]$',                          // 포커스 in/out
  '^\\x1b\\[\\d+;\\d+R$',                    // 커서 위치 보고
  '^\\x1b\\[[?>=]?[\\d;]*c$',                // 장치 속성 응답
  '^\\x1b\\[\\??[\\d;]*\\$y$',               // DECRPM
  '^\\x1b\\][\\s\\S]*(?:\\x07|\\x1b\\\\)$',  // OSC 응답
  '^\\x1bP[\\s\\S]*\\x1b\\\\$',              // DCS 응답
].join('|'));

export function isNonTypingInput(data: string): boolean {
  return NON_TYPING_INPUT.test(data);
}

// 제어 문자와 이스케이프 시퀀스로만 된 텍스트(Ctrl+C, Esc, Enter, 화살표 등)나 한 글자는
// 키 입력으로 그대로 보낸다. bracketed paste 로 감싸면 키가 아니라 글자로 붙여넣어진다.
const KEY_SEQUENCE = /^(?:\x1b(?:\[[0-9;?<=>]*[ -/]*[@-~]|O[@-~]|[\s\S])?|[\x00-\x1f\x7f])+$/;

export function isKeyInput(text: string): boolean {
  return KEY_SEQUENCE.test(text) || Array.from(text).length === 1;
}

// 공백 없는 슬래시/달러 명령 하나(`/review`, `$skill`, `/mcp:list`)는 키 입력으로 보낸다.
// bracketed paste 로 감싸면 Claude/Codex 의 슬래시 자동완성이 키 입력을 보지 못한다.
const COMMAND_TOKEN = /^[/$][\w:.-]+$/;

export function isCommandToken(text: string): boolean {
  return COMMAND_TOKEN.test(text);
}

const humanInputCounts = new Map<string, number>();

export function noteHumanInput(terminalId: string, at: number = clock.now()): void {
  gateFor(terminalId).lastHumanAt = at;
  humanInputCounts.set(terminalId, humanInputCount(terminalId) + 1);
}

/** How often the user typed in this terminal. Only grows, whatever the clock does. */
export function humanInputCount(terminalId: string): number {
  return humanInputCounts.get(terminalId) ?? 0;
}

export function lastHumanInputAt(terminalId: string): number {
  return gates.get(terminalId)?.lastHumanAt || 0;
}

export function isHumanTyping(terminalId: string, quietMs: number = QUIET_MS, now: number = clock.now()): boolean {
  const last = gates.get(terminalId)?.lastHumanAt || 0;
  return last > 0 && now - last < quietMs;
}

/** 자동 쓰기(본문~Enter)가 진행 중인지. 이 동안 사람 키는 보류한다. */
export function isWriting(terminalId: string): boolean {
  return !!gates.get(terminalId)?.writing;
}

export function holdHumanInput(terminalId: string, data: string, write: PtyWriter): void {
  gateFor(terminalId).held.push({ data, write });
}

/**
 * What of the held keys may be written while text that was refused its Enter is in the box: all up
 * to the first key that would send it. The host pressed that one without having seen the text. A
 * line break in a paste sends nothing. A Ctrl+U or Ctrl+C before it does not prove that the text is gone.
 */
function upToSubmit(terminalId: string, held: HeldInput[]): HeldInput[] {
  // Enter and \n in any case: if the agent went away, a shell reads them. Claude Code may have more
  // than one key that sends.
  const sends = ['\r', '\n', '\x1b\r', '\x1b\n', '\x1b[13;2u', '\x1b[13;9u', submitKeyFor(terminalId).key];
  const kept: HeldInput[] = [];
  let inPaste = false;
  for (const item of held) {
    const { data } = item;
    for (let i = 0; i < data.length; i += 1) {
      if (data.startsWith(BRACKETED_PASTE_START, i)) inPaste = true;
      else if (data.startsWith(BRACKETED_PASTE_END, i)) inPaste = false;
      if (inPaste) continue;
      if (sends.some((key) => data.startsWith(key, i))) {
        if (i > 0) kept.push({ ...item, data: data.slice(0, i) });
        return kept;
      }
    }
    kept.push(item);
  }
  return kept;
}

/** `isTextLeft`: text that this write put into the box is still there, and may not be sent. */
export function flushHeld(terminalId: string, isTextLeft = false): void {
  const g = gates.get(terminalId);
  if (!g || g.held.length === 0) return;
  const held = isTextLeft ? upToSubmit(terminalId, g.held) : g.held;
  g.held = [];
  for (const item of held) {
    try { item.write(item.data); } catch { /* ignore */ }
  }
}

/**
 * 사람 키 입력의 단일 출구(XTerminal sendToPty, IME 입력 막대, 붙여넣기). 입력 시각을
 * 기록하고, 자동 쓰기 중이면 보류했다가 끝난 뒤 순서대로 보낸다. 마우스·포커스·질의 응답은
 * 기록도 보류도 하지 않는다. Ctrl-C 는 바로 보내고, 보류한 키를 버리며, 남은 자동 Enter 를
 * 취소한다(사용자가 멈추려는 것이다).
 */
export function writeHumanInput(terminalId: string, data: string, writeRaw: PtyWriter, tap?: LineTap): void {
  if (!data) return;
  // 사람 입력은 쓰이는 순서대로(보류 후 flush 포함) 마지막 명령 추적에도 넣는다.
  const write = trackedWriter(terminalId, writeRaw, tap);
  if (isNonTypingInput(data)) { noteMouse(terminalId, data); write(data); return; }
  noteHumanInput(terminalId);
  const g = gates.get(terminalId);
  // Keys typed while the dialog is open answer it. Keys typed with no dialog open go into the
  // input box that holds the pending text: the person took it over (sent, edited or cleared it).
  if (g?.pending && !g.writing && !isBlocked(terminalId)) dropPending(g, 'human');
  if (g?.writing) {
    if (data.includes('\x03')) {
      g.held = [];
      g.cancelled = true;
      write(data);
      return;
    }
    holdHumanInput(terminalId, data, write);
    return;
  }
  write(data);
}

/** Called with the line as it is right before the input reaches the PTY (libraryCapture.ts). */
export type LineTap = Parameters<typeof feedTerminalInput>[2];

function trackedWriter(terminalId: string, write: PtyWriter, tap?: LineTap, typed = true): PtyWriter {
  return (data) => {
    // 질의 응답·마우스·포커스 보고는 사람이 친 글이 아니다(마지막 명령에 섞이지 않게).
    if (isNonTypingInput(data)) { write(data); return; }
    if (typed) {
      const { key, uncertain, needsReport, isOtherAgentTab: needsEcho } = submitKeyFor(terminalId);
      const blocked = isBlocked(terminalId);
      // A dialog takes a plain Enter, whatever sends in the input box.
      feedInputBox(terminalId, data, { submitKey: blocked ? '\r' : uncertain ? null : key, blocked, needsReport, needsEcho });
    }
    feedTerminalInput(terminalId, data, tap);
    write(data);
  };
}

function resolveWriter(terminalId: string, opts: AutoInputOptions): PtyWriter | null {
  const write = host?.getWriter?.(terminalId)
    || fallbackWriterResolver?.(terminalId)
    || opts.fallbackWrite
    || null;
  // 자동 입력 중 사용자가 그 자리에서 누른 버튼(빠른 명령·스킬·저장된 명령 등)만 명령으로 센다.
  // 릴레이 알림·스케줄러·원격 메시지 같은 자동 입력은 마지막 명령이 아니다.
  return write && opts.source === 'button' ? trackedWriter(terminalId, write, undefined, false) : write;
}

/** For whoever tells why nothing was sent: is there a way at all to write into the terminal now? */
export const hasInputWriter = (terminalId: string, opts: AutoInputOptions): boolean => resolveWriter(terminalId, opts) !== null;

/** A dialog is open, or may be: also when the report of it was dropped as too old (`agentInputState`). */
export function isBlocked(terminalId: string): boolean {
  return host?.getAgentState?.(terminalId) === 'blocked';
}

const isReportNeeded = (terminalId: string): boolean => !!submitKeyFor(terminalId).needsReport;

/** What the terminal view tells the program about the mouse: a press may move the cursor of the box. */
export const noteMouse = noteMouseReport;

/**
 * The app has pressed the key that sends, and no dialog got it. Text that it wrote into an empty box
 * counts as sent. With a mark, only the report of all that was in the box ends that. `isUncertain`: it may
 * have been a line break there, so that sets the mark, and the report ends it. While the terminal is in
 * another window, the host may be typing there: that sets the mark, too. There, and in a tab in which Ctrl+S
 * was ever pressed, no report ends it, only the host's button (`onlyButtonEnds`).
 */
function noteOwnEnter(terminalId: string, isUncertain = false): void {
  const needsReport = isReportNeeded(terminalId);
  if (needsReport && !isTerminalHere(terminalId)) { markInputBox(terminalId); return; }
  if (noteEnterAfterStash(terminalId)) return;
  if (needsReport) {
    noteEnter(terminalId, true);
    if (isUncertain) automaticTextStays(terminalId, false);
  }
  automaticTextGone(terminalId);
}

/** Only there may a guest's text be typed: in no other tab does the app know enough of the input box. */
export const isClaudeTab = (terminalId: string): boolean => !!submitKeyFor(terminalId).isClaudeTab;
/** A click has no `origin` and is the host's. Any other sender that names none counts as a guest. */
const isForeign = ({ origin, force, guestName }: AutoInputOptions): boolean => (
  guestName !== undefined || (origin ?? (force ? 'own' : 'foreign')) === 'foreign'
);
/** A tab for another agent. Whether that one reports its state: manualTab.ts. */
export const isOtherAgentTab = (terminalId: string): boolean => !!submitKeyFor(terminalId).isOtherAgentTab;
/** Text of a guest for a tab that is not a Claude tab, or in which Claude Code is known to have quit: a shell would run it. */
function isForeignRefused(terminalId: string, opts: AutoInputOptions): boolean {
  if (!isForeign(opts)) return false;
  const presence = agentPresenceHere(terminalId) ?? 'unknown';
  // running: an agent reports there, so it is a tab like any other again.
  if (opts.hostSent && opts.source === 'collab' && isOtherAgentTab(terminalId)) return presence === 'shell' || presence === 'running';
  return !isClaudeTab(terminalId) || presence === 'shell' || presence === 'left';
}
const NOT_CLAUDE = { ok: false, reason: 'not-claude' } as const satisfies AutoInputResult;

/**
 * Text is in the input box, or may be, that this input would be glued to and sent with. Text of a guest
 * that was not sent holds everything. For other text that counts in an agent tab only: at a shell the app
 * would wait there for a line that is over.
 */
function isBoxHeld(terminalId: string, text: string, { origin = 'foreign' }: AutoInputOptions): boolean {
  if (leftoverOf(terminalId)) return true;
  if (!inputBoxMayHoldText(terminalId) || !isReportNeeded(terminalId)) return false;
  if (origin === 'foreign') return true;
  const known = knownTextOf(terminalId);
  // Text that only the app wrote, and now its Enter, or another key for it: `term write` in two steps.
  return known !== null && !(known === 'app' && (text === '' || KEY_SEQUENCE.test(text)));
}

/** For whoever tells why this was refused: is it the text in the input box? A click waits for a guest's only. */
export const isHeldByInputBox = (terminalId: string, text: string, opts: AutoInputOptions): boolean => (
  opts.force ? leftoverOf(terminalId) !== undefined : isBoxHeld(terminalId, text, opts)
);

/**
 * The tab is open in another window, and Enter does not send in its Claude Code. This window knows neither
 * the agent there nor, for that reason, which key to press: a plain Enter would leave the text unsent.
 */
export const isSubmitKeyElsewhere = (terminalId: string): boolean => (
  isTerminalElsewhere(terminalId) && !!submitKeyFor(terminalId).isNotSending
);
/**
 * For input that wants an Enter, unless its sender knows the key. And for text of another person whatever its
 * Enter does: this window does not see what the host types there.
 */
const isElsewhere = (terminalId: string, opts: AutoInputOptions): boolean => (
  (opts.submit !== false && opts.submitKey === undefined && isSubmitKeyElsewhere(terminalId))
  || (!opts.force && (opts.origin ?? 'foreign') === 'foreign' && wasPoppedOut(terminalId) && isTerminalElsewhere(terminalId))
);
const isHeldBack = (terminalId: string, text: string, opts: AutoInputOptions): boolean => (
  isBoxHeld(terminalId, text, opts) || isElsewhere(terminalId, opts) || (boxGiven.has(terminalId) && opts.source !== 'collab')
);

/** Boxes that the host has called empty for one request of a guest, and what was known of the text in there. */
const boxGiven = new Map<string, BoxContent>();
/** That request goes in first: what else waits for the box waits on until `takeBoxBack`. A click does not wait. */
export function giveBoxToRequest(terminalId: string): void {
  boxGiven.set(terminalId, boxContentOf(terminalId));
  confirmInputBoxEmpty(terminalId);
}
/** `isUnused`: nothing was typed for it, so the box is as it was. Nothing happens when the terminal was closed since. */
export function takeBoxBack(terminalId: string, isUnused: boolean): void {
  const before = boxGiven.get(terminalId);
  boxGiven.delete(terminalId);
  if (before && isUnused) putBackBoxContent(terminalId, before);
}

const waitingListeners = new Set<() => void>();
/** Also for a sender whose `waitingCount` has changed. */
export const waitingInputChanged = (): void => { waitingListeners.forEach((fn) => fn()); };

/** How much automatic input waits for the input box of this terminal (docs/AGENT_INPUT_GATE.md). */
export const waitingInputCount = (terminalId: string): number => (
  (gates.get(terminalId)?.lane ?? []).reduce((sum, { count, isHeld }) => sum + (isHeld() ? count?.() ?? 1 : 0), 0)
);

/** Told when the number of those that wait changes. The mark itself: `subscribeInputBox`. */
export function subscribeWaitingInput(fn: () => void): () => void {
  waitingListeners.add(fn);
  return () => { waitingListeners.delete(fn); };
}

/**
 * Does the input box surely get the Ctrl+U of Clear now? Not when a dialog gets it, and in a Claude
 * tab without a report nobody knows whether one is open: an old report is dropped after 10 minutes.
 */
function reachesInputBox(terminalId: string): boolean {
  return !isBlocked(terminalId) && !(submitKeyFor(terminalId).uncertain && !host?.isAgentRunning?.(terminalId));
}

/** The program in the terminal has asked for pastes between marks, so a paste is not read as keys. */
export function isBracketedPasteOn(terminalId: string): boolean {
  return !!host?.isBracketedPaste?.(terminalId);
}

/** How long `beforeSubmit` may take; after that it counts as no. The person's keys are held for as long. */
export const BEFORE_SUBMIT_LIMIT_MS = 1_500;

async function maySubmit(ask: NonNullable<AutoInputOptions['beforeSubmit']>): Promise<boolean> {
  try {
    return await Promise.race([ask(), clock.sleep(BEFORE_SUBMIT_LIMIT_MS).then(() => false)]);
  } catch { return false; }
}

/** force, or the limit-dialog Esc exception (a lone Esc, no submit). */
function mayWriteWhileBlocked(text: string, opts: AutoInputOptions): boolean {
  if (opts.force) return true;
  return opts.closeLimitDialog === true && opts.submit === false && text === '\x1b';
}

async function runAutoInput(
  terminalId: string, text: string, opts: AutoInputOptions, epoch: number,
  takeover: { rec: PendingUnsent | null }, isFromLane: boolean,
): Promise<AutoInputResult | 'held'> {
  const quietMs = opts.quietMs ?? QUIET_MS;
  const maxWaitMs = opts.maxWaitMs ?? MAX_WAIT_MS;
  const submit = opts.submit !== false;
  const startedAt = clock.now();
  const dropped = () => gateFor(terminalId).epoch !== epoch;
  if (dropped()) return { ok: false, reason: 'cancelled' };

  // 1. 쓰기 함수 확보
  let write = resolveWriter(terminalId, opts);
  while (!write) {
    if (clock.now() - startedAt >= WRITER_WAIT_MS) return { ok: false, reason: 'no-writer' };
    await clock.sleep(POLL_MS);
    if (dropped()) return { ok: false, reason: 'cancelled' };
    write = resolveWriter(terminalId, opts);
  }

  // 2. blocked 검사
  if (!mayWriteWhileBlocked(text, opts) && isBlocked(terminalId)) return { ok: false, reason: 'blocked' };

  // 2b. Text left unsent behind a dialog sits in the input box. A forced request (a person's
  // click) with no dialog open takes the box over (queueAutoInput settles the record once this
  // request ended: `merged` if it submitted, else `human`); one aimed at the dialog leaves it.
  // Others wait until the gate submitted or dropped it, so they are never pasted after it. So does
  // a click when the text is a guest's: `beforeSubmit` has to be asked before that is sent.
  // A request that is not wanted any more (the dialog it was for is closed) takes over nothing.
  const pg = gateFor(terminalId);
  let takenAt = 0;
  if (pg.pending) {
    if (opts.force && pg.pending.opts.guestName === undefined) {
      if (!isBlocked(terminalId)) {
        if (opts.stillWanted && !opts.stillWanted()) return { ok: false, reason: 'cancelled' };
        takeover.rec = pg.pending;
        pg.pending = null;
        takenAt = clock.now();
      }
    } else if (opts.force ? !isBlocked(terminalId) : !mayWriteWhileBlocked(text, opts)) {
      const waitStart = clock.now();
      while (pg.pending) {
        if (isBlocked(terminalId) || clock.now() - waitStart >= maxWaitMs) return { ok: false, reason: 'blocked' };
        await clock.sleep(POLL_MS);
        if (dropped()) return { ok: false, reason: 'cancelled' };
      }
    }
  }

  // 3. 사람이 조용할 때까지 대기. Text in the box that is not sent (`isBoxHeld`): whatever is written now
  // would go out with it. What was not clicked goes and waits in the lane, also behind others there that may
  // go on now. A click waits here for the text of a guest only. The Esc for a limit dialog does not go into
  // the box.
  const quietStart = clock.now();
  const mayWait = !opts.force && !opts.closeLimitDialog;
  for (;;) {
    if (isForeignRefused(terminalId, opts)) return { ...NOT_CLAUDE };
    if (opts.force && isElsewhere(terminalId, opts)) return { ok: false, reason: 'elsewhere' };
    if (mayWait && (isHeldBack(terminalId, text, opts) || (!isFromLane && pg.lane.some(({ isHeld }) => !isHeld())))) return 'held';
    if (!isHumanTyping(terminalId, quietMs) && !leftoverOf(terminalId) && !pg.clearing) break;
    if (clock.now() - quietStart >= maxWaitMs) return { ok: false, reason: 'typing' };
    await clock.sleep(POLL_MS);
    if (dropped()) return { ok: false, reason: 'cancelled' };
  }
  if (dropped()) return { ok: false, reason: 'cancelled' };
  // 기다리는 동안 에이전트가 승인 대기로 바뀌었을 수 있다.
  if (!mayWriteWhileBlocked(text, opts) && isBlocked(terminalId)) return { ok: false, reason: 'blocked' };
  write = resolveWriter(terminalId, opts);
  if (!write) return { ok: false, reason: 'disposed' };
  // The limit-dialog Esc only makes sense while the dialog is still open: if the person closed
  // it or picked an option meanwhile, the Esc would land in their prompt.
  if (opts.closeLimitDialog && !opts.force && !isBlocked(terminalId)) return { ok: false, reason: 'not-blocked' };
  if (opts.stillWanted && !opts.stillWanted()) {
    // Nothing was written: the owed Enter goes back to the gate, unless the person typed after the text.
    const { rec } = takeover;
    if (rec && !pg.pending && pg.lastHumanAt < takenAt) {
      takeover.rec = null;
      pg.pending = rec;
      void watchPending(terminalId, pg, rec);
    }
    return { ok: false, reason: 'cancelled' };
  }

  const waitedMs = clock.now() - startedAt;
  const g = gateFor(terminalId);
  g.writing = true;
  g.cancelled = false;
  opts.onWriting?.();
  /** Text is in the box, or on its way there, that wanted an Enter, and nobody owes it. */
  let unsent = opts.guestName !== undefined || (submit && text !== '');
  /** A dialog got the text, or gets the key. */
  let intoDialog = isBlocked(terminalId);
  if (opts.guestName !== undefined) guestTextComes(terminalId, opts.guestName, clock.now(), opts.guestCommon);
  try {
    // 4. 본문. submit:false(write-raw)는 바이트 그대로 — 안의 \r 은 예전처럼 제출된다.
    if (!submit) noteAutomaticInput(terminalId, text, opts.source);
    if (text) {
      // Raw bytes that end with the key that sends. A dialog gets all of them.
      const raw = submit ? null : submitKeyFor(terminalId);
      const endsWithEnter = !!raw && text.endsWith(raw.key) && !text.endsWith(`\x1b${raw.key}`);
      if (isReportNeeded(terminalId)) noteStashKey(terminalId, text);
      if (!intoDialog) automaticWriteComes(terminalId, endsWithEnter ? text.slice(0, -raw.key.length) : text);
      if (!submit || isKeyInput(text) || isCommandToken(text)) {
        write(text);
      } else {
        const bracketed = isBracketedPasteOn(terminalId);
        const body = bracketed ? stripBracketedPasteEnd(text).replace(/\r?\n/g, '\r') : text;
        const w = write;
        await writePasteChunked((data) => w(data), body, bracketed, clock.sleep);
      }
      if (endsWithEnter) {
        if (intoDialog) noteEnterAfterStash(terminalId, true); else noteOwnEnter(terminalId, raw.uncertain);
      } else if (raw?.needsReport) automaticBytesStay(terminalId, text, { blocked: intoDialog, isKeys: KEY_SEQUENCE.test(text) });
      // At a shell only a click counts that puts text there without sending it: from now on it is the host's.
      else if (raw && CLICKED_SOURCES.has(opts.source) && !/[\r\x03\x15\x1b]$/.test(text)) automaticTextStays(terminalId);
      else if (raw) automaticTextGone(terminalId, false);
    }
    // 5. Enter 는 따로
    if (submit) {
      await clock.sleep(opts.submitDelayMs ?? Math.max(MIN_SUBMIT_DELAY_MS, terminalSubmitDelayMs(text)));
      // Picked when Enter is pressed (the agent may have changed state meanwhile).
      const spec = opts.submitKey !== undefined ? toSpec(opts.submitKey) : submitKeyFor(terminalId, text);
      for (let i = 0; i < (spec.presses ?? 1); i++) {
        if (i > 0) await clock.sleep(SUBMIT_REPEAT_GAP_MS);
        // First: what follows must see the state after this wait.
        if (opts.beforeSubmit && !await maySubmit(opts.beforeSubmit)) return { ok: false, reason: 'cancelled' };
        if (g.cancelled) return { ok: false, reason: 'cancelled' };
        // The paste and the submit delay take over a second: a permission dialog that opened
        // meanwhile would take this Enter as its answer. Not forced: stop before each press.
        // The pasted text stays unsent in the input box; nothing is typed to clear it (any key
        // would also go to the dialog). Human keys typed meanwhile were held, not written.
        // The gate keeps the text as pending and presses the owed Enter itself once the dialog
        // is answered (it never re-pastes it).
        if (!mayWriteWhileBlocked(text, opts) && isBlocked(terminalId)) {
          if (!text) return { ok: false, reason: 'blocked' };
          const pending = holdUnsent(terminalId, g, {
            text, source: opts.source, key: spec.key, presses: (spec.presses ?? 1) - i, quietMs, opts,
          });
          unsent = false;
          return { ok: false, reason: 'blocked', unsent: true, pending };
        }
        // Left there since this request began (its owed Enter was cancelled).
        if (leftoverOf(terminalId)) return { ok: false, reason: 'typing' };
        // It went into another window since the text was written. The text stays, with the mark.
        if (isElsewhere(terminalId, opts)) return { ok: false, reason: 'elsewhere' };
        if (isForeignRefused(terminalId, opts)) return { ...NOT_CLAUDE };
        const enter = resolveWriter(terminalId, opts);
        if (!enter) return { ok: false, reason: 'disposed' };
        noteAutomaticInput(terminalId, text, opts.source);
        // Forced text that was pasted before a dialog opened is still there when that got the key.
        const isDialogs = !intoDialog && text !== '' && isBlocked(terminalId);
        enter(spec.key);
        if (isDialogs) { intoDialog = true; if (isReportNeeded(terminalId)) automaticTextStays(terminalId); }
        if (intoDialog || isBlocked(terminalId)) noteEnterAfterStash(terminalId, true); else noteOwnEnter(terminalId, spec.uncertain);
      }
    }
    unsent = false;
  } finally {
    // Also after a Ctrl+C: it may have interrupted the agent, and left the text.
    const isTextLeft = unsent;
    // Before the held keys, which come behind it.
    if (isTextLeft && opts.guestName !== undefined) markLeftover(terminalId, opts.guestName, clock.now(), opts.guestCommon);
    // Not while its Enter is owed: the record of that tells when it is over.
    else if (opts.guestName !== undefined && !g.pending) guestTextGone(terminalId);
    else if (isTextLeft && !intoDialog) textStays(terminalId, opts.source);
    if (!g.pending) automaticWriteOver(terminalId);
    // 6. 보류한 사람 키를 순서대로(쓰기 함수가 던져도)
    g.writing = false;
    g.cancelled = false;
    flushHeld(terminalId, isTextLeft);
  }
  return { ok: true, waitedMs };
}

/**
 * Text of the app is in the box without its Enter. At a shell nothing waits for that. But the line of a shared
 * tab does, whatever the tab is: the next request would go out behind it, as one prompt.
 */
function textStays(terminalId: string, source: AutoInputSource): void {
  if (source === 'collab') lineTextStays(terminalId);
  else if (isReportNeeded(terminalId)) automaticTextStays(terminalId);
  else automaticTextGone(terminalId);
}

/**
 * The click on Clear: one Ctrl+U after the other into the box that holds a guest's text (why so many:
 * inputBox.ts). At once, not in line behind what waits for that box. It proves nothing, so the mark
 * stays until the host says that the box is empty. That also ends the presses.
 */
async function pressClear(terminalId: string, g: GateState, opts: AutoInputOptions): Promise<AutoInputResult> {
  g.writing = true;
  g.clearing = true;
  g.cancelled = false;
  const presses = clearPresses(terminalId, host?.getColumns?.(terminalId));
  try {
    for (let i = 0; leftoverOf(terminalId); i += 1) {
      if (g.cancelled) return { ok: false, reason: 'cancelled' };
      // A dialog would get the key, also one that may be open unseen.
      if (!reachesInputBox(terminalId)) return { ok: false, reason: 'blocked' };
      if (i === presses) break;
      const press = resolveWriter(terminalId, opts);
      if (!press) return { ok: false, reason: 'disposed' };
      automaticTextComes(terminalId, '\x15');
      press('\x15');
      await clock.sleep(CLEAR_PRESS_GAP_MS);
    }
    return { ok: true, waitedMs: 0 };
  } finally {
    g.writing = false;
    g.clearing = false;
    g.cancelled = false;
    flushHeld(terminalId, leftoverOf(terminalId) !== undefined);
  }
}

type UnsentFields = Pick<PendingUnsent, 'text' | 'source' | 'key' | 'presses' | 'quietMs' | 'opts'>;

/** Records the unsent text and starts watching for the dialog to close. */
function holdUnsent(terminalId: string, g: GateState, fields: UnsentFields): Promise<UnsentOutcome> {
  // Only the request running in the chain gets here and later ones wait for a pending to settle,
  // so there is none; a stale one (forced writes do not wait) is superseded by the newer text.
  dropPending(g, 'human');
  let settle: (o: UnsentOutcome) => void = () => {};
  const outcome = new Promise<UnsentOutcome>((resolve) => { settle = resolve; });
  const rec: PendingUnsent = {
    ...fields, at: clock.now(), outcome,
    settle: (o) => {
      // The text of a guest stays in the box, unless the box went away with the agent or the tab.
      const { guestName } = fields.opts;
      const stays = o.outcome === 'dropped' && o.why !== 'gone' && o.why !== 'disposed';
      if (guestName !== undefined) {
        if (stays) markLeftover(terminalId, guestName, clock.now(), fields.opts.guestCommon); else guestTextGone(terminalId);
      } else if (stays) textStays(terminalId, fields.source);
      if (!stays) automaticTextGone(terminalId);
      // While something is written, the end of that says it.
      if (!g.writing) automaticWriteOver(terminalId);
      settle(o);
    },
  };
  g.pending = rec;
  void watchPending(terminalId, g, rec);
  return outcome;
}

/**
 * Waits until the tab left `blocked` (for UNSENT_SETTLE_MS), no automatic write is running and
 * the person has been quiet for the request's quiet window, then presses the owed Enter. Polls
 * like the rest of the gate: the 7501 state is read through the host, not pushed. Human keys
 * typed with no dialog open drop the record in writeHumanInput. Nothing happens while saved
 * output is replayed. Right before Enter it confirms the agent still runs (agentEndedWhy, and the
 * shell-prompt check on the last rows); an Enter must never land in a shell.
 */
async function watchPending(terminalId: string, g: GateState, rec: PendingUnsent): Promise<void> {
  let unblockedSince: number | null = null;
  while (g.pending === rec) {
    await clock.sleep(POLL_MS);
    if (g.pending !== rec) return;
    if (host?.isReplaying?.(terminalId)) { unblockedSince = null; continue; }
    const state = host?.getAgentState?.(terminalId);
    if (state === 'blocked') { unblockedSince = null; continue; }
    const ended = agentEndedWhy(terminalId);
    if (ended) { dropPending(g, ended); return; }
    const now = clock.now();
    if (unblockedSince === null) unblockedSince = now;
    if (now - unblockedSince < UNSENT_SETTLE_MS) continue;
    if (g.writing || isHumanTyping(terminalId, rec.quietMs, now)) continue;
    if (tailReader) {
      let tail = '';
      try { tail = await tailReader(terminalId); } catch { tail = ''; }
      if (g.pending !== rec) return;
      if (looksLikePlainShellPrompt(tail)) { dropPending(g, 'gone'); return; }
      // The read is async: look again at what may have changed meanwhile.
      if (host?.isReplaying?.(terminalId) || isBlocked(terminalId)) { unblockedSince = null; continue; }
      if (g.writing || isHumanTyping(terminalId, rec.quietMs)) continue;
    }
    const pressed = await pressPending(terminalId, g, rec);
    if (pressed === 'blocked') unblockedSince = null;
  }
}

/**
 * Why the input box that held the pending text cannot be trusted any more, or null. `unknown`:
 * the tab has no status (the 10-minute stale-status cleanup or a pop-out detach reset it, or the
 * host went away), so it cannot be confirmed either way. `gone`: the agent cleared its status
 * on exit (`state=clear`: the rollup still reads idle, so the state alone does not tell).
 */
function agentEndedWhy(terminalId: string): 'gone' | 'unknown' | null {
  if (host?.getAgentState?.(terminalId) === undefined) return 'unknown';
  if (host?.isAgentRunning && !host.isAgentRunning(terminalId)) return 'gone';
  return null;
}

/** Presses the owed submit keys. 'blocked': a dialog opened again between two presses. */
async function pressPending(terminalId: string, g: GateState, rec: PendingUnsent): Promise<'sent' | 'blocked' | 'stopped'> {
  g.writing = true;
  g.cancelled = false;
  try {
    while (rec.presses > 0) {
      const allowed = !rec.opts.beforeSubmit || await maySubmit(rec.opts.beforeSubmit);
      if (g.pending !== rec) return 'stopped';
      if (!allowed) { dropPending(g, 'cancelled'); return 'stopped'; }
      if (g.cancelled) { dropPending(g, 'cancelled'); return 'stopped'; }
      if (isBlocked(terminalId) || host?.isReplaying?.(terminalId)) return 'blocked';
      const ended = agentEndedWhy(terminalId);
      if (ended) { dropPending(g, ended); return 'stopped'; }
      // The owed Enter of a guest's text follows the same rule as the text: Claude tabs only.
      if (isForeignRefused(terminalId, rec.opts)) { dropPending(g, 'cancelled'); return 'stopped'; }
      const enter = resolveWriter(terminalId, rec.opts);
      if (!enter) { dropPending(g, 'disposed'); return 'stopped'; }
      noteAutomaticInput(terminalId, rec.text, rec.source);
      enter(rec.key);
      // The key was picked when the dialog may have been open already, for that.
      const now = submitKeyFor(terminalId, rec.text);
      noteOwnEnter(terminalId, now.uncertain || now.key !== rec.key);
      rec.presses -= 1;
      if (rec.presses > 0) await clock.sleep(SUBMIT_REPEAT_GAP_MS);
    }
    if (g.pending === rec) {
      g.pending = null;
      rec.settle({ outcome: 'sent' });
    }
    return 'sent';
  } finally {
    g.writing = false;
    g.cancelled = false;
    if (!g.pending) automaticWriteOver(terminalId);
    // Dropped, by the last question or from outside, while the text is still in the box.
    const why = g.pending !== rec && rec.presses > 0 ? await rec.outcome.then((o) => (o.outcome === 'dropped' ? o.why : null)) : null;
    flushHeld(terminalId, why === 'cancelled' || why === 'unknown' || why === 'human');
  }
}

/**
 * 터미널마다 직렬로 실행한다. 앞 요청이 끝나야(성공·거부 무관) 다음 요청이 시작된다. Two things are not
 * in that line: the click on Clear, and what waits for the input box (`GateState.lane`).
 */
export async function queueAutoInput(terminalId: string, text: string, opts: AutoInputOptions): Promise<AutoInputResult> {
  if (isForeignRefused(terminalId, opts)) return { ...NOT_CLAUDE };
  const g = gateFor(terminalId);
  const epoch = g.epoch;
  if (opts.source === 'button' && opts.submit === false && text === '\x15' && leftoverOf(terminalId)) {
    return g.writing ? { ok: false, reason: 'typing' } : pressClear(terminalId, g, opts);
  }
  const inChain = <R>(run: () => Promise<R>): Promise<R> => {
    const result = g.chain.then(run, run);
    g.chain = result.catch(() => undefined);
    return result;
  };
  const run = async (isFromLane: boolean): Promise<AutoInputResult | 'held'> => {
    const takeover: { rec: PendingUnsent | null } = { rec: null };
    let isWritten = false;
    const onWriting = () => { isWritten = text !== ''; opts.onWriting?.(); };
    const res = await runAutoInput(terminalId, text, { ...opts, onWriting }, epoch, takeover, isFromLane)
      .catch((): AutoInputResult => ({ ok: false, reason: 'disposed' }));
    // Whatever stopped it: one place, so that no refusal can forget to say so.
    if (isWritten && res !== 'held' && !res.ok) res.written = true;
    // A forced input written after pending text with no dialog open: if it pressed Enter (a
    // submitting request, or raw bytes carrying CR) the pending text went out with it.
    const rec = takeover.rec;
    if (rec) {
      const submitted = res !== 'held' && res.ok && (opts.submit !== false || text.includes('\r'));
      rec.settle(submitted ? { outcome: 'merged' } : { outcome: 'dropped', why: 'human' });
    }
    return res;
  };
  const me = {
    job: opts.source === 'scheduler' ? text : undefined, count: opts.waitingCount, isHeld: () => isHeldBack(terminalId, text, opts),
  };
  const refused = (): AutoInputResult => ({ ok: false, reason: isElsewhere(terminalId, opts) ? 'elsewhere' : 'typing' });
  // A scheduled run waits as long as it takes, but the next one of the same job does not wait beside it.
  const waitForBox = opts.waitForBox ?? me.job !== undefined;
  // It gets into the lane before the next one in the chain runs, which keeps the order.
  const first = await inChain(async () => {
    const res = await run(false);
    if (res !== 'held') return res;
    if (me.job !== undefined && g.lane.some(({ job }) => job === me.job)) return refused();
    g.lane.push(me);
    waitingInputChanged();
    return res;
  });
  if (first !== 'held') return first;
  const since = clock.now();
  let wasHeld = true;
  try {
    for (;;) {
      if (g.epoch !== epoch) return { ok: false, reason: 'cancelled' };
      if (isForeignRefused(terminalId, opts)) return { ...NOT_CLAUDE };
      // What is known of the box can change without a change of the mark.
      if (me.isHeld() !== wasHeld) { wasHeld = !wasHeld; waitingInputChanged(); }
      // The first of those that may go on: one that waits for the host's word does not hold up the others.
      if (g.lane.find(({ isHeld }) => !isHeld()) === me) {
        const res = await inChain(() => run(true));
        if (res !== 'held') return res;
      } else if (!waitForBox && clock.now() - since >= (opts.maxWaitMs ?? MAX_WAIT_MS)) return refused();
      else if (opts.stillWanted && !opts.stillWanted()) return { ok: false, reason: 'cancelled' };
      await clock.sleep(POLL_MS);
    }
  } finally {
    g.lane.splice(g.lane.indexOf(me), 1);
    waitingInputChanged();
  }
}

/** 거부 사유를 사용자에게 보여줄 한국어 문장으로. */
export function autoInputRefusalMessage(reason: Extract<AutoInputResult, { ok: false }>['reason']): string {
  switch (reason) {
    case 'blocked': return '에이전트가 입력을 기다리는 중이라 보내지 않았습니다';
    case 'typing': return '사용자가 입력 중이거나 입력창에 보내지 않은 글이 있을 수 있어 보내지 않았습니다';
    case 'no-writer': return '터미널이 준비되지 않아 보내지 않았습니다';
    case 'disposed': return '터미널이 닫혀 보내지 않았습니다';
    case 'cancelled': return '사용자가 Ctrl-C 로 멈춰 Enter 를 보내지 않았습니다';
    case 'not-blocked': return '안내 창이 이미 닫혀 보내지 않았습니다';
    case 'elsewhere': return '탭이 다른 창에 열려 있어 보내지 않았습니다. 탭을 메인 창으로 되돌린 뒤 다시 보내세요';
    case 'not-claude': return '게스트의 글은 Claude 가 실행 중인 Claude 탭에만 보낼 수 있어 보내지 않았습니다';
    default: return '보내지 않았습니다';
  }
}

/** For a refused result: the refusal, or for text left pending behind a dialog, that it is queued. */
export function autoInputResultMessage(res: Extract<AutoInputResult, { ok: false }>): string {
  if (res.unsent) return '에이전트가 승인을 기다리는 중이라 글은 입력창에 넣었고 Enter 는 승인 창에 답한 뒤 자동으로 누릅니다';
  if (res.written) return '글은 입력창에 넣었지만 Enter 를 누르지 않았습니다. 다시 보내지 말고 입력창을 확인하세요';
  return autoInputRefusalMessage(res.reason);
}

/** The follow-up once pending text was submitted or dropped. */
export function unsentOutcomeMessage(o: UnsentOutcome): string {
  if (o.outcome === 'sent') return '승인 창이 닫혀 입력창에 남아 있던 글을 보냈습니다';
  if (o.outcome === 'merged') return '입력창에 남아 있던 글이 사용자가 보낸 입력과 함께 제출됐습니다';
  switch (o.why) {
    case 'human': return '사용자가 입력창을 직접 다뤄 남아 있던 글은 자동으로 보내지 않았습니다';
    case 'gone': return '에이전트가 끝나 입력창에 남아 있던 글을 보내지 못했습니다';
    case 'unknown': return '에이전트 상태를 확인할 수 없어 입력창에 남아 있던 글을 보내지 않았습니다(입력창을 확인하세요)';
    case 'disposed': return '터미널이 닫혀 입력창에 남아 있던 글을 보내지 못했습니다';
    case 'cancelled': return '자동 입력을 멈춰 입력창에 남아 있던 글을 보내지 않았습니다';
    default: return '입력창에 남아 있던 글을 보내지 않았습니다';
  }
}

/** Calls `then` with the outcome when the result left text pending behind a dialog. */
export function followUnsent(res: AutoInputResult, then: (o: UnsentOutcome) => void): boolean {
  if (res.ok || !res.pending) return false;
  void res.pending.then(then);
  return true;
}
