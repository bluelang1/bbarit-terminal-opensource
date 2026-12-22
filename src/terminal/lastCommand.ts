// 터미널별 "마지막으로 실행한 명령" — 하단 상태 막대 왼쪽, 터미널 탭·하단 pill 배지가 읽는다.
//
// 입력원: 사람이 친 입력(inputGate.writeHumanInput)과 사용자가 누른 버튼 입력(source 'button')
// 만 들어온다. 시작 명령 주입·릴레이 알림·스케줄러 같은 자동 입력은 명령이 아니다.
//
// 셸 탭: 커서 위치까지 따라가는 한 줄 버퍼를 Enter(CR/LF)에서 커밋한다. CSI-u Enter
// (Shift/Cmd+Enter, `ESC[13;<mod>u`)는 셸이 실행하지 않으므로 커밋하지 않는다. 히스토리 호출
// (↑/↓)과 Tab 완성은 줄 내용을 알 수 없게 만들어, 그 줄은 아무것도 기록하지 않는다(틀린 명령보다
// 빈 표시가 낫다). bracketed paste 안의 줄바꿈은 줄 안에 남아 "첫 줄 …"로 보인다.
// 에코 확인(호스트가 커서 줄을 줄 때): Enter 를 PTY 에 쓰기 직전에 커서가 있는 논리 줄(줄바꿈으로
// 접힌 행 포함)을 읽어, 친 글이 화면에 찍히지 않았으면(비밀번호 입력처럼 에코가 꺼진 줄) 버리고
// 이전 명령을 유지한다 — isEchoedOnRow 규칙. 커서 줄이 password/passphrase/암호/비밀번호 를
// 담고 있어도 버린다. 대체 버퍼(vim·less·htop 같은 전체 화면 프로그램)가 켜져 있는 동안의
// 키 입력은 명령이 아니므로 기록하지 않고 대기 글을 버린다.
//
// 에이전트 탭(cliType 이 셸이 아니거나 OSC 7501 을 보고한 탭): 어떤 Enter 변형이 제출인지는
// 사용자 키 설정에 달렸으므로 Enter 는 모두 줄바꿈이고, 7501 상태가 working 으로 바뀌는 순간
// 대기 중인 글을 한 줄로 접어 커밋한다. `/`·`!` 로 시작하는 글은 working 전환이 없으니 Enter 에서
// 바로 커밋한다(첫 토큰에 `/` 가 더 없을 때만 슬래시 명령이다 — `/Users/foo` 는 경로). Option+Enter
// (ESC CR)도 다른 Enter 변형처럼 줄바꿈이다. 커밋되지 않은 글은 Ctrl+C·Ctrl+U·Esc·입력 지우기
// 버튼과 승인 대기(blocked)에서 벗어날 때만 버린다. 작업 중에 미리 쳐 둔 글은 입력창에 남아
// 있으므로 idle/done 전환에서 버리지 않는다. 7501 을 아직 보고하지 않은 에이전트 탭은 일반
// Enter 에서 커밋한다(7501 없는 CLI 의 기본 제출 키). 대기 글은 MAX_PENDING 글자에서 멈춘다.
//
// 한국어 IME: XTerminal 의 IME 브리지는 조합 중에는 아무것도 보내지 않고 compositionend 마다
// 확정된 글자(NFC)만 한 번 보낸다. 그래서 여기서는 확정 글자만 보이고, Backspace 는 코드포인트
// 하나(완성형 음절 하나)를 지운다.

import { claudeSubmitKey } from './claudeSubmitKey';
import type { AgentTabState } from './programStatus';

export type LastCommandMode = 'shell' | 'agent';

/** XTerminal 이 주는 화면 상태. 없으면 에코 확인·대체 버퍼 무시를 하지 않는다. */
export interface LastCommandHost {
  /** 커서가 있는 논리 줄(접힌 행을 이어 붙인 것). 모르면 null. */
  cursorLineText?: (terminalId: string) => string | null;
  /** 전체 화면 프로그램이 대체 버퍼를 쓰는 중인지. */
  isAlternateBuffer?: (terminalId: string) => boolean;
}

let host: LastCommandHost | null = null;

export function setLastCommandHost(next: LastCommandHost | null) {
  host = next;
}

/** 대기 글 상한(코드포인트). 넘으면 앞부분만 남기고 더 붙이지 않는다. */
const MAX_PENDING = 4000;
/** 에이전트 탭의 대기 글 상한(코드포인트). 요청 기록이 원문을 저장하므로 더 길다(표시는 MAX_PENDING). */
export const MAX_PROMPT_TEXT = 20_000;
/** 에코가 아직 도착하지 않았을 수 있는 마지막 키 수. */
const ECHO_LAG = 3;
const SECRET_PROMPT = /password|passphrase|암호|비밀번호/i;

const squash = (s: string) => s.normalize('NFC').replace(/\s+/g, ' ');

/**
 * 친 글이 커서 줄에 찍혔는지. Enter 직전에는 마지막 몇 키의 에코가 아직 오지 않았을 수 있어,
 * 앞쪽 max(3, 길이-3) 글자(3 글자 이하면 전부)가 커서 줄에 그대로 있으면 에코된 것으로 본다.
 * 공백은 한 칸으로 접어 비교한다.
 */
export function isEchoedOnRow(text: string, row: string): boolean {
  const t = Array.from(squash(text).trim());
  if (t.length === 0) return true;
  const need = t.length <= ECHO_LAG ? t.length : Math.max(ECHO_LAG, t.length - ECHO_LAG);
  return squash(row).includes(t.slice(0, need).join('').trimEnd());
}

/** 셸 줄이 실제로 화면에 찍힌 명령인지(비밀번호 프롬프트가 아니고 에코됐는지). */
const shellLineVisible = (id: string, raw: string): boolean => {
  const row = host?.cursorLineText?.(id);
  if (row == null) return true;
  if (SECRET_PROMPT.test(row)) return false;
  const lines = raw.split('\n').map((l) => l.trim()).filter(Boolean);
  return isEchoedOnRow(lines[lines.length - 1] || '', row);
};

/** 셸 탭에서 `/` 뒤 첫 토큰에 `/` 가 더 없으면 슬래시 명령, `!` 로 시작하면 셸 명령. */
const isInstantCommand = (text: string) => text.startsWith('!') || /^\/[^\s/]*(?:\s|$)/.test(text);

interface Pending {
  chars: string[];
  cursor: number;
  /** 히스토리 호출·Tab 완성처럼 줄 내용을 알 수 없게 된 상태. */
  unknown: boolean;
  inPaste: boolean;
  /** Text past the limit was left out. */
  truncated: boolean;
  /**
   * The agent's input box may hold text that is not in `chars`, or `chars` text that did not go
   * to the agent: the next submit is not stored. 'esc': one Esc on a draft (Claude Code clears
   * the box on the second one).
   */
  tainted: boolean | 'esc';
}

const pendings = new Map<string, Pending>();
const lastCommands = new Map<string, string>();
const modes = new Map<string, LastCommandMode>();
const agentStates = new Map<string, AgentTabState>();
let version = 0;
const listeners = new Set<() => void>();

// ── What may be stored (request history) ──────────────────────────────────────────────────
// The last command above is a display hint and may guess. Stored text may not: a shell line or
// a password typed "in an agent tab" must never reach the disk. So `CommittedCommandInfo.prompt`
// fails closed and is set only when all of this holds:
//  - a live (not replayed) OSC 7501 report says an agent runs in the tab, and nothing since
//    says otherwise (clear, exit, release, stale, Ctrl+Z, a new shell prompt);
//  - all of the text was typed while that was so, and none of it was lost track of;
//  - it ended with the key that submits in Claude Code (claudeSubmitKey), which is kept in the
//    buffer as '\r' (every other Enter variant is '\n').
// Submitted while idle: confirmed by the next `working` report. Submitted while working (the
// agent queues it): its own entry, handed out at the next live report, so an agent that was
// killed without a word never confirms what was typed at the shell after it. When two pieces of
// text have a submit key between them but nothing confirmed the first one (a file picked with
// Enter from the @ menu), there is no telling what was sent: null.

/** Tabs where a live 7501 report says an agent is running now. */
const liveAgents = new Set<string>();
/** Ctrl+Z or a new shell prompt since the last report: typed text goes to the shell. */
const suspendedAgents = new Set<string>();

export interface CommittedCommandInfo {
  /** The prompt with its line breaks, or null when it is not certain that an agent got exactly this. Store nothing else. */
  prompt: string | null;
  /** The text was longer than MAX_PROMPT_TEXT and `prompt` is only its beginning. */
  truncated: boolean;
  /** When it was submitted (ms). */
  at: number;
}
type CommitListener = (terminalId: string, cmd: string, info: CommittedCommandInfo) => void;
const commitListeners = new Set<CommitListener>();
/** Submitted while the agent worked, waiting for the next live report. */
const queuedPrompts = new Map<string, { cmd: string; info: CommittedCommandInfo }[]>();

/**
 * Every committed agent-tab command, also when it repeats the last one (lastCommandOf does not
 * change then). Only human input and clicked buttons reach this tracker, so a listener sees what
 * a person submitted (the model limit fallback watches for `/model`, terminal/requestHistory.ts
 * keeps the request history).
 */
export function subscribeCommittedCommands(fn: CommitListener): () => void {
  commitListeners.add(fn);
  return () => { commitListeners.delete(fn); };
}

/** The Enter variant that submits in Claude Code; null when it is a key the app does not know. */
const submitKey = (): string | null => {
  const pick = claudeSubmitKey();
  return pick.reason ? null : pick.key;
};

const hasText = (chars: string[]) => chars.some((ch) => ch.trim() !== '');

const pendingOf = (id: string): Pending => {
  let p = pendings.get(id);
  if (!p) {
    p = { chars: [], cursor: 0, unknown: false, inPaste: false, truncated: false, tainted: false };
    pendings.set(id, p);
  }
  return p;
};

const resetPending = (p: Pending) => {
  p.chars = [];
  p.cursor = 0;
  p.unknown = false;
  p.truncated = false;
  p.tainted = false;
};

const isAgent = (id: string) => modes.get(id) === 'agent' || agentStates.has(id);

const notify = () => {
  version++;
  listeners.forEach((fn) => fn());
};

const foldLine = (raw: string) => Array.from(raw.replace(/\s+/g, ' ').trim()).slice(0, MAX_PENDING).join('');

const tellCommitted = (id: string, cmd: string, info: CommittedCommandInfo) => {
  commitListeners.forEach((fn) => { try { fn(id, cmd, info); } catch { /* listener errors stay out of input */ } });
};

/** The storable prompt in `raw` (see "What may be stored"), taken before the buffer is reset. */
const promptInfo = (id: string, p: Pending, raw: string): CommittedCommandInfo => {
  const certain = liveAgents.has(id) && !p.tainted && !p.unknown && raw.includes('\r') && agentStates.get(id) !== 'blocked';
  const parts = certain ? raw.split('\r').map((s) => s.trim()).filter(Boolean) : [];
  return { prompt: parts.length === 1 ? parts[0] : null, truncated: p.truncated, at: Date.now() };
};

/** Submitted while the agent works: an entry of its own, never joined with a later prompt. */
const queueSubmitted = (id: string, p: Pending) => {
  const raw = p.chars.join('').normalize('NFC');
  const cmd = p.unknown ? '' : foldLine(raw);
  if (cmd) queuedPrompts.set(id, [...(queuedPrompts.get(id) ?? []), { cmd, info: promptInfo(id, p, raw) }]);
  resetPending(p);
};

/** A live report confirms the agent that took the queued prompts is still there. */
const flushQueued = (id: string): boolean => {
  const queued = queuedPrompts.get(id);
  if (!queued) return false;
  queuedPrompts.delete(id);
  for (const { cmd, info } of queued) {
    lastCommands.set(id, cmd);
    tellCommitted(id, cmd, info);
  }
  return true;
};

/** 대기 중인 글을 커밋한다. 바뀌었으면 true. */
const commit = (id: string, p: Pending): boolean => {
  const unknown = p.unknown;
  // Text after the last submit key is already the next draft.
  const cut = liveAgents.has(id) ? p.chars.lastIndexOf('\r') + 1 : 0;
  const draft = cut > 0 ? p.chars.slice(cut) : [];
  const draftCursor = Math.max(0, p.cursor - cut);
  const raw = (cut > 0 ? p.chars.slice(0, cut) : p.chars).join('').normalize('NFC');
  const info = promptInfo(id, p, raw);
  // Work started without a submit key: the text may still be in the input box.
  const unsent = liveAgents.has(id) && cut === 0 && raw.trim() !== '';
  resetPending(p);
  if (unsent || (unknown && hasText(draft))) p.tainted = true;
  else if (draft.length > 0) { p.chars = draft; p.cursor = draftCursor; }
  if (!unknown && !isAgent(id) && !shellLineVisible(id, raw)) return false;
  let cmd: string;
  if (isAgent(id)) {
    cmd = foldLine(raw);
  } else {
    const lines = raw.split('\n').map((l) => l.trim()).filter(Boolean);
    cmd = lines.length > 1 ? `${lines[0]} …` : (lines[0] || '');
  }
  if (unknown) {
    if (!lastCommands.has(id)) return false;
    lastCommands.delete(id);
    return true;
  }
  if (cmd && isAgent(id)) tellCommitted(id, cmd, info);
  if (!cmd || lastCommands.get(id) === cmd) return false;
  lastCommands.set(id, cmd);
  return true;
};

const insert = (p: Pending, ch: string, limit: number) => {
  if (p.chars.length >= limit) { p.truncated = true; return; }
  p.chars.splice(p.cursor, 0, ch);
  p.cursor++;
};

const deleteBefore = (p: Pending, n = 1) => {
  const from = Math.max(0, p.cursor - n);
  p.chars.splice(from, p.cursor - from);
  p.cursor = from;
};

const wordStartBefore = (p: Pending): number => {
  let i = p.cursor;
  while (i > 0 && /\s/.test(p.chars[i - 1])) i--;
  while (i > 0 && !/\s/.test(p.chars[i - 1])) i--;
  return i;
};

const wordEndAfter = (p: Pending): number => {
  let i = p.cursor;
  while (i < p.chars.length && /\s/.test(p.chars[i])) i++;
  while (i < p.chars.length && !/\s/.test(p.chars[i])) i++;
  return i;
};

/** 제출 키는 커서 위치와 상관없이 글 끝에 남긴다(상한과도 무관). */
const markSubmit = (p: Pending) => {
  p.chars.push('\r');
  p.cursor = p.chars.length;
};

/** Enter 변형 하나. `key` 는 받은 바이트, CSI-u 이면 `csiU`. 커밋했으면 true. */
const enter = (id: string, p: Pending, csiU: boolean, key: string): boolean => {
  if (isAgent(id)) {
    const submits = !p.inPaste && liveAgents.has(id) && key === submitKey();
    const text = p.chars.join('').trimStart();
    if (isInstantCommand(text)) {
      if (submits) markSubmit(p);
      return commit(id, p);
    }
    // 7501 을 아직 보고하지 않은 에이전트: 일반 Enter 가 제출.
    if (!csiU && !p.inPaste && !agentStates.has(id)) return commit(id, p);
    if (submits && p.chars[p.cursor - 1] === '\\') {
      // Claude Code: a backslash before Enter makes it a line break.
      deleteBefore(p);
      insert(p, '\n', MAX_PROMPT_TEXT);
    } else if (submits) {
      markSubmit(p);
      // Enter after an @mention may only pick a file from the menu: wait for what follows.
      if (agentStates.get(id) === 'working' && !/(?:^|\s)@\S*$/.test(text)) queueSubmitted(id, p);
    } else {
      // Unknown whether an agent runs: never stored, but the box is empty again after this key.
      insert(p, !p.inPaste && key === submitKey() ? '\r' : '\n', MAX_PROMPT_TEXT);
    }
    return false;
  }
  if (csiU) return false;
  if (p.inPaste) { insert(p, '\n', MAX_PENDING); return false; }
  return commit(id, p);
};

/** Nothing says an agent is running any more: what is typed from here on is not stored. */
const forgetLiveAgent = (id: string) => {
  liveAgents.delete(id);
  queuedPrompts.delete(id);
};

/** The keyboard went back to the shell while the agent's last report still stands. */
const suspendAgent = (id: string, p: Pending) => {
  forgetLiveAgent(id);
  resetPending(p);
  if (agentStates.has(id)) suspendedAgents.add(id);
};

/** 사람 입력 또는 사용자가 누른 버튼 입력을 PTY 에 쓰는 순서대로 넣는다. */
export function feedTerminalInput(terminalId: string, data: string) {
  const p = pendingOf(terminalId);
  const agent = isAgent(terminalId);
  if (!agent && host?.isAlternateBuffer?.(terminalId)) {
    // vim·less·htop 같은 전체 화면 프로그램의 키는 셸 명령이 아니다.
    resetPending(p);
    p.inPaste = false;
    return;
  }
  let changed = false;
  const chars = Array.from(data);
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (ch === '\x1b') {
      const next = chars[i + 1];
      if (next === undefined || next === '\x1b') {
        // Esc 단독: 에이전트 TUI 에서는 입력 취소.
        if (agent) {
          // The box itself is empty only after the second Esc (see Pending.tainted).
          const tainted = hasText(p.chars) ? 'esc' : p.tainted === 'esc' ? false : p.tainted;
          resetPending(p);
          p.tainted = tainted;
        }
        continue;
      }
      if (next === '[') {
        // CSI: 매개변수(0x30–0x3f)·중간(0x20–0x2f) 다음 마지막 바이트(0x40–0x7e).
        let j = i + 2;
        let params = '';
        while (j < chars.length && /[\x20-\x3f]/.test(chars[j])) params += chars[j++];
        const final = chars[j] ?? '';
        i = j;
        if (final === 'M' && params === '') { i += 3; continue; } // X10 마우스: ESC [ M b x y
        if (final === '~') {
          if (params === '200') p.inPaste = true;
          else if (params === '201') p.inPaste = false;
          else if (params === '3') p.chars.splice(p.cursor, 1);
          continue;
        }
        if (final === 'u' && /^13(;|$)/.test(params)) {
          changed = enter(terminalId, p, true, /^13(;1)?$/.test(params) ? '\r' : `\x1b[${params}u`) || changed;
          continue;
        }
        if (final === 'u' && params === '122;5') { if (agent) suspendAgent(terminalId, p); continue; } // Ctrl+Z
        if (params === '' || /^1;\d+$/.test(params)) {
          const word = params !== '';
          if (final === 'A' || final === 'B') p.unknown = true;
          else if (final === 'D') p.cursor = word ? wordStartBefore(p) : Math.max(0, p.cursor - 1);
          else if (final === 'C') p.cursor = word ? wordEndAfter(p) : Math.min(p.chars.length, p.cursor + 1);
          else if (final === 'H') p.cursor = 0;
          else if (final === 'F') p.cursor = p.chars.length;
        }
        continue;
      }
      if (next === ']' || next === 'P') {
        // OSC(예: 7501 질의 응답)·DCS(예: DECRQSS 응답)는 BEL 또는 ST(ESC \) 까지 건너뛴다.
        let j = i + 2;
        while (j < chars.length && chars[j] !== '\x07' && !(chars[j] === '\x1b' && chars[j + 1] === '\\')) j++;
        i = chars[j] === '\x1b' ? j + 1 : j;
        continue;
      }
      if (next === 'O') {
        const k = chars[i + 2];
        if (k === 'A' || k === 'B') p.unknown = true;
        else if (k === 'D') p.cursor = Math.max(0, p.cursor - 1);
        else if (k === 'C') p.cursor = Math.min(p.chars.length, p.cursor + 1);
        else if (k === 'H') p.cursor = 0;
        else if (k === 'F') p.cursor = p.chars.length;
        i += 2;
        continue;
      }
      // Option+Enter(ESC CR): 다른 Enter 변형과 같다(에이전트는 줄바꿈, 셸은 실행 안 함).
      if (next === '\r') { changed = enter(terminalId, p, true, '\x1b\r') || changed; i += 1; continue; }
      // Alt+키: ESC + 글자.
      if (next === '\x7f' || next === '\b') deleteBefore(p, p.cursor - wordStartBefore(p));
      else if (next === 'b') p.cursor = wordStartBefore(p);
      else if (next === 'f') p.cursor = wordEndAfter(p);
      else if (next === 'd') p.chars.splice(p.cursor, wordEndAfter(p) - p.cursor);
      i += 1;
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      // CRLF 는 Enter 한 번.
      if (ch === '\r' && chars[i + 1] === '\n') i++;
      changed = enter(terminalId, p, false, ch) || changed;
      continue;
    }
    switch (ch) {
      case '\x7f': case '\b': deleteBefore(p); continue;
      case '\x03': resetPending(p); continue; // Ctrl+C
      case '\x15': // Ctrl+U: 셸은 줄 앞까지, 에이전트는 입력 전체를 버린 것으로 본다.
        if (agent) {
          // Claude Code clears one line: the other lines of a draft stay in its box.
          const leftover = p.chars.includes('\n') || !!p.tainted;
          resetPending(p);
          p.tainted = leftover;
        } else deleteBefore(p, p.cursor);
        continue;
      case '\x1a': if (agent) suspendAgent(terminalId, p); continue; // Ctrl+Z: 셸로 나감
      case '\x17': deleteBefore(p, p.cursor - wordStartBefore(p)); continue; // Ctrl+W
      case '\x0b': p.chars.splice(p.cursor); continue; // Ctrl+K
      case '\x01': p.cursor = 0; continue; // Ctrl+A
      case '\x05': p.cursor = p.chars.length; continue; // Ctrl+E
      case '\x02': p.cursor = Math.max(0, p.cursor - 1); continue; // Ctrl+B
      case '\x06': p.cursor = Math.min(p.chars.length, p.cursor + 1); continue; // Ctrl+F
      case '\x04': p.chars.splice(p.cursor, 1); continue; // Ctrl+D
      case '\x10': case '\x0e': if (!agent) p.unknown = true; continue; // Ctrl+P/N: 히스토리
      case '\x12': if (!agent) p.unknown = true; continue; // Ctrl+R: 히스토리 검색
      case '\t': if (!agent) p.unknown = true; continue; // 셸: Tab 완성
      default:
        if (ch >= ' ') insert(p, ch, agent ? MAX_PROMPT_TEXT : MAX_PENDING);
    }
  }
  if (changed) notify();
}

/** 이 탭이 셸인지 에이전트 TUI 인지. XTerminal 이 cliType 으로 정한다. */
export function setLastCommandMode(terminalId: string, mode: LastCommandMode) {
  modes.set(terminalId, mode);
}

/**
 * OSC 7501 상태 전환. working 으로 바뀌면 대기 글을 커밋하고, 승인 대기(blocked)에서 벗어나면
 * 커밋되지 않은 글(승인 답)을 버린다. idle/done 에서는 버리지 않는다 — 작업 중에 미리 친 글은
 * 입력창에 남아 다음 제출에 쓰인다. 재생(replay) 중인 보고는 넘기지 않는다.
 *
 * `live`: the program itself just reported this (not a replay, and not the app dropping the
 * state because the tab was released, went stale or its process ended). Only that allows text
 * to be stored; anything else means "unknown" until the next live report.
 */
export function noteAgentStatus(terminalId: string, state: AgentTabState, opts?: { cleared?: boolean; live?: boolean }) {
  const live = !!opts?.live && !opts.cleared;
  if (!live) forgetLiveAgent(terminalId);
  if (opts?.cleared) {
    // 프로그램이 상태를 지웠다(에이전트 종료 → 셸로 복귀): 탭의 원래 모드로 돌아간다.
    agentStates.delete(terminalId);
    suspendedAgents.delete(terminalId);
    clearPendingCommand(terminalId);
    return;
  }
  const p = pendingOf(terminalId);
  const prev = agentStates.get(terminalId);
  agentStates.set(terminalId, state);
  if (suspendedAgents.has(terminalId)) {
    // Everything typed since went to the shell (`sudo …`, a password, `fg`): not even shown.
    if (!live) return;
    suspendedAgents.delete(terminalId);
    liveAgents.add(terminalId);
    resetPending(p);
    return;
  }
  let changed = false;
  if (live) {
    if (!liveAgents.has(terminalId) && p.chars.length > 0) p.tainted = true; // typed while unknown
    liveAgents.add(terminalId);
    changed = flushQueued(terminalId);
  }
  if (prev !== state) {
    if (prev === 'blocked') {
      const tainted = p.tainted;
      resetPending(p);
      p.tainted = tainted;
    } else if (state === 'blocked') {
      // The dialog's answers are dropped with this draft, which stays in the input box.
      if (hasText(p.chars)) p.tainted = true;
    } else if (state === 'working') {
      changed = commit(terminalId, p) || changed;
    }
  }
  if (changed) notify();
}

/** OSC 133 A (not replayed): a shell prompt is on screen, so no agent has the keyboard. */
export function noteShellPrompt(terminalId: string) {
  if (agentStates.has(terminalId)) suspendAgent(terminalId, pendingOf(terminalId));
}

/** Saved output is being replayed or the process ended: whether an agent runs is unknown. */
export function noteAgentUnknown(terminalId: string) {
  forgetLiveAgent(terminalId);
}

/** A person has typed text in this tab that is not submitted yet (automatic input must wait). */
export function hasPendingInput(terminalId: string): boolean {
  const p = pendings.get(terminalId);
  return !!p && (p.chars.some((ch) => ch.trim() !== '') || p.unknown);
}

/** 입력 지우기 버튼 등 — 대기 중인 글을 버린다. */
export function clearPendingCommand(terminalId: string) {
  const p = pendings.get(terminalId);
  if (p) resetPending(p);
}

export function lastCommandOf(terminalId: string): string {
  return lastCommands.get(terminalId) || '';
}

export function subscribeLastCommands(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

export function lastCommandsVersion(): number {
  return version;
}

export function dropLastCommand(terminalId: string) {
  pendings.delete(terminalId);
  modes.delete(terminalId);
  agentStates.delete(terminalId);
  suspendedAgents.delete(terminalId);
  forgetLiveAgent(terminalId);
  if (lastCommands.delete(terminalId)) notify();
}
