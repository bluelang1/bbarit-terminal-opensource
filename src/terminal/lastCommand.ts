// 터미널별 "마지막으로 실행한 명령" — 하단 상태 막대 왼쪽, 터미널 탭·하단 pill 배지가 읽는다.
//
// 입력원: 사람이 친 입력(inputGate.writeHumanInput)과 사용자가 누른 버튼 입력(source 'button')
// 만 들어온다. 시작 명령 주입·릴레이 알림·스케줄러 같은 자동 입력은 명령이 아니다.
//
// 셸 탭: 커서 위치까지 따라가는 한 줄 버퍼를 Enter(CR/LF)에서 커밋한다. CSI-u Enter
// (Shift/Cmd+Enter, `ESC[13;<mod>u`)는 셸이 실행하지 않으므로 커밋하지 않는다. 히스토리 호출
// (↑/↓)과 Tab 완성은 줄 내용을 알 수 없게 만들어, 그 줄은 아무것도 기록하지 않는다(틀린 명령보다
// 빈 표시가 낫다). bracketed paste 안의 줄바꿈은 줄 안에 남아 "첫 줄 …"로 보인다.
// 에코 확인(호스트가 있을 때, lineWatch.ts·echoCheck.ts): 줄의 첫 키를 쓰기 전에 커서 줄을 적어 두고,
// Enter 때 그 줄이 친 글만큼 정확히 늘어났는지 본다. 늘어나지 않았으면(비밀번호 입력처럼 에코가
// 꺼진 줄) 버리고 이전 명령을 유지한다. 에코가 오는 중이면 최대 4초 동안 다시 본다. 대체 버퍼(vim·less·htop 같은 전체 화면 프로그램)가 켜져 있는 동안의
// 키 입력은 명령이 아니므로 기록하지 않고 대기 글을 버린다.
//
// 에이전트 탭(cliType 이 셸이 아니거나 OSC 7501 을 보고한 탭): 어떤 Enter 변형이 제출인지는
// 사용자 키 설정에 달렸으므로 Enter 는 모두 줄바꿈이고, 7501 상태가 working 으로 바뀌는 순간
// 대기 중인 글을 한 줄로 접어 커밋한다. `/`·`!` 로 시작하는 글은 working 전환이 없으니 Enter 에서
// 바로 커밋한다(첫 토큰에 `/` 가 더 없을 때만 슬래시 명령이다 — `/Users/foo` 는 경로). Option+Enter
// (ESC CR)도 다른 Enter 변형처럼 줄바꿈이다. 커밋되지 않은 글은 Ctrl+C·Ctrl+U·Esc·입력 지우기
// 버튼과 승인 대기(blocked)에서 벗어날 때만 버린다. 작업 중에 미리 쳐 둔 글은 입력창에 남아
// 있으므로 idle/done 전환에서 버리지 않는다. 7501 을 아직 보고하지 않은 에이전트 탭은 일반
// Enter 에서 커밋한다(7501 없는 CLI 의 기본 제출 키). 에이전트가 상태를 지우지 못하고 죽어 셸만 남은
// 탭일 수 있으므로, 7501 보고가 살아 있어도 Enter 마다 그때까지 친 글을 에코 확인한다(checkShown).
// 모든 줄이 화면에 보였을 때만 커밋하고, 에이전트가 늦게 그리면 최대 4초 뒤에 커밋한다. 대기 글은
// MAX_PENDING 글자에서 멈춘다.
//
// 한국어 IME: XTerminal 의 IME 브리지는 조합 중에는 아무것도 보내지 않고 compositionend 마다
// 확정된 글자(NFC)만 한 번 보낸다. 그래서 여기서는 확정 글자만 보이고, Backspace 는 코드포인트
// 하나(완성형 음절 하나)를 지운다.

import type { Terminal } from 'xterm';
import type { LineInput } from './libraryCapture';
import { beforeInput, dropLineWatch, endLine, whenShown } from './lineWatch';
import type { AgentTabState } from './programStatus';

export type LastCommandMode = 'shell' | 'agent';

/** XTerminal 이 주는 화면 상태. 없으면 에코 확인·대체 버퍼 무시를 하지 않는다. */
export interface LastCommandHost {
  /** The tab's xterm. While it is missing no line counts as shown. */
  term: (terminalId: string) => Terminal | null | undefined;
  /** The tab's agent reported its exit (OSC 7501 clear): the tab is a shell now. */
  agentExited?: (terminalId: string) => boolean;
  /**
   * Plain Enter on a line that is not empty, whatever the tab records of it: also a recalled command
   * and one that was not shown. Not told what the line says.
   */
  lineEntered?: (terminalId: string) => void;
}

let host: LastCommandHost | null = null;

export function setLastCommandHost(next: LastCommandHost | null) {
  host = next;
}

/** 대기 글 상한(코드포인트). 넘으면 앞부분만 남기고 더 붙이지 않는다. */
const MAX_PENDING = 4000;

const inAlternateBuffer = (id: string): boolean => {
  try { return host?.term(id)?.buffer.active.type === 'alternate'; } catch { return false; }
};

/** 셸 탭에서 `/` 뒤 첫 토큰에 `/` 가 더 없으면 슬래시 명령, `!` 로 시작하면 셸 명령. */
const isInstantCommand = (text: string) => text.startsWith('!') || /^\/[^\s/]*(?:\s|$)/.test(text);

interface Pending {
  chars: string[];
  cursor: number;
  /** 히스토리 호출·Tab 완성처럼 줄 내용을 알 수 없게 된 상태. */
  unknown: boolean;
  /** A history key since the last Enter, also in an agent tab: it may be a shell again. */
  recalled: boolean;
  inPaste: boolean;
  /** Part of the line came in the write being fed now, so its echo cannot be on screen yet. */
  inWrite: boolean;
  /** Agent tab: where in `chars` the text begins that no Enter has checked yet. */
  uncheckedFrom: number;
  /** Agent tab: the lines of `chars` that were seen on screen. */
  shown: ShownLines;
}

interface ShownLines {
  lines: Set<string>;
  /** Set by a commit that still waits for a line. */
  onShown?: () => void;
}

const pendings = new Map<string, Pending>();
const lastCommands = new Map<string, string>();
const modes = new Map<string, LastCommandMode>();
const agentStates = new Map<string, AgentTabState>();
let version = 0;
const listeners = new Set<() => void>();
const commitListeners = new Set<(terminalId: string, cmd: string) => void>();

/**
 * Every committed agent-tab command, also when it repeats the last one (lastCommandOf does not
 * change then). Only human input and clicked buttons reach this tracker, so a listener sees what
 * a person submitted (the model limit fallback watches for `/model`).
 */
export function subscribeCommittedCommands(fn: (terminalId: string, cmd: string) => void): () => void {
  commitListeners.add(fn);
  return () => { commitListeners.delete(fn); };
}

const pendingOf = (id: string): Pending => {
  let p = pendings.get(id);
  if (!p) {
    p = { chars: [], cursor: 0, unknown: false, recalled: false, inPaste: false, inWrite: false, uncheckedFrom: 0, shown: { lines: new Set() } };
    pendings.set(id, p);
  }
  return p;
};

const resetPending = (p: Pending) => {
  p.chars = [];
  p.cursor = 0;
  p.unknown = false;
  p.recalled = false;
  p.uncheckedFrom = 0;
  p.shown = { lines: new Set() };
};

const isAgent = (id: string) => modes.get(id) === 'agent' || agentStates.has(id);

const notify = () => {
  version++;
  listeners.forEach((fn) => fn());
};

/**
 * Agent tab: looks whether the text since the last Enter is on screen, now or a moment later. Also
 * with a live 7501 report: an agent that died without clearing it leaves a shell behind, and there
 * the text can be a password.
 */
const checkShown = (id: string, p: Pending) => {
  if (!host) return;
  const from = Math.min(p.uncheckedFrom, p.chars.slice(0, p.cursor).lastIndexOf('\n') + 1);
  const text = p.chars.slice(from).join('').normalize('NFC');
  const cursor = p.chars.slice(from, p.cursor).join('').normalize('NFC').length;
  const multiline = text.trim().includes('\n');
  const { shown } = p;
  whenShown(id, [{ text, cursor: multiline ? undefined : cursor, oneWrite: p.inWrite, multiline, agent: !host.agentExited?.(id) }], () => {
    // An Enter in the middle of a line splits it in `chars`: both halves count as well.
    for (const line of `${text}\n${text.slice(0, cursor)}\n${text.slice(cursor)}`.split('\n')) shown.lines.add(line.trim());
    shown.onShown?.();
  });
};

/** Records `cmd` once every line of it was shown; until then the previous command stays. */
const recordWhenShown = (id: string, cmd: string, raw: string, shown: ShownLines): boolean => {
  const lines = raw.split('\n').map((l) => l.trim()).filter(Boolean);
  const all = () => lines.every((l) => shown.lines.has(l));
  if (all()) return record(id, cmd);
  shown.onShown = () => {
    if (!all()) return;
    shown.onShown = undefined;
    if (record(id, cmd)) notify();
  };
  return false;
};

/** 대기 중인 글을 커밋한다. 바뀌었으면 true. */
const commit = (id: string, p: Pending): boolean => {
  if (isAgent(id) && !p.unknown) checkShown(id, p);
  const { unknown, inWrite, shown } = p;
  const raw = p.chars.join('').normalize('NFC');
  const cursor = p.chars.slice(0, p.cursor).join('').normalize('NFC').length;
  resetPending(p);
  let cmd: string;
  let text = raw;
  if (isAgent(id)) {
    cmd = raw.replace(/\s+/g, ' ').trim();
  } else {
    const lines = raw.split('\n').map((l) => l.trim()).filter(Boolean);
    cmd = lines.length > 1 ? `${lines[0]} …` : (lines[0] || '');
    if (lines.length > 1) text = lines[0];
  }
  if (unknown) {
    if (!lastCommands.has(id)) return false;
    lastCommands.delete(id);
    return true;
  }
  if (!cmd || !host) return record(id, cmd);
  if (isAgent(id)) return recordWhenShown(id, cmd, raw, shown);
  whenShown(id, [{ text, cursor: text === raw ? cursor : undefined, oneWrite: inWrite, agent: false }], () => {
    if (record(id, cmd)) notify();
  });
  return false;
};

/** Makes `cmd` the last command. True when that changes what is shown. */
const record = (id: string, cmd: string): boolean => {
  if (cmd && isAgent(id)) commitListeners.forEach((fn) => { try { fn(id, cmd); } catch { /* listener errors stay out of input */ } });
  if (!cmd || lastCommands.get(id) === cmd) return false;
  lastCommands.set(id, cmd);
  return true;
};

const insert = (p: Pending, ch: string) => {
  if (p.chars.length >= MAX_PENDING) return;
  p.chars.splice(p.cursor, 0, ch);
  p.cursor++;
  p.inWrite = true;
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

/** Enter 변형 하나. CSI-u 이면 `csiU`. 커밋했으면 true. */
const enter = (id: string, p: Pending, csiU: boolean): boolean => {
  const plain = !csiU && !p.inPaste;
  // `chars` may still hold earlier lines of an agent's input. A line break that came in a paste is
  // part of this line: a pasted command that ends in one leaves nothing after it.
  const from = Math.min(p.uncheckedFrom, p.chars.lastIndexOf('\n') + 1);
  const entered = plain && (p.recalled || p.chars.slice(from).some((ch) => ch.trim() !== ''));
  if (plain) p.recalled = false;
  const changed = enterKey(id, p, csiU);
  if (entered) host?.lineEntered?.(id);
  // The next key starts a new line, except inside a paste and for keys a shell does not run.
  if (!p.inPaste && (isAgent(id) || !csiU)) endLine(id);
  return changed;
};

const enterKey = (id: string, p: Pending, csiU: boolean): boolean => {
  if (isAgent(id)) {
    const text = p.chars.join('').trimStart();
    if (isInstantCommand(text)) return commit(id, p);
    // 7501 을 아직 보고하지 않은 에이전트: 일반 Enter 가 제출.
    if (!csiU && !p.inPaste && !agentStates.has(id)) return commit(id, p);
    if (!p.inPaste) checkShown(id, p);
    insert(p, '\n');
    if (!p.inPaste) p.uncheckedFrom = p.cursor;
    return false;
  }
  if (csiU) return false;
  if (p.inPaste) { insert(p, '\n'); return false; }
  return commit(id, p);
};

/**
 * 사람 입력 또는 사용자가 누른 버튼 입력을 PTY 에 쓰는 순서대로 넣는다. `tap` sees the line as it is
 * before this input (prompt library and chat mirrors, terminal/libraryCapture.ts).
 */
export function feedTerminalInput(terminalId: string, data: string, tap?: (line: LineInput) => void) {
  const p = pendingOf(terminalId);
  const agent = isAgent(terminalId);
  const alternateBuffer = inAlternateBuffer(terminalId);
  const agentRuns = agent && !host?.agentExited?.(terminalId);
  let text = p.chars.join('');
  let cursor = p.chars.slice(0, p.cursor).join('').length;
  const startsOver = !!host
    && beforeInput(terminalId, host.term(terminalId), p.unknown || cursor < text.length ? null : text, !agentRuns);
  if (startsOver) { resetPending(p); text = ''; cursor = 0; }
  try {
    tap?.({ agent: agentRuns, alternateBuffer, text, cursor, unknown: p.unknown, startsOver });
  } catch { /* an error there must not stop the input */ }
  if (!agent && alternateBuffer) {
    // vim·less·htop 같은 전체 화면 프로그램의 키는 셸 명령이 아니다.
    resetPending(p);
    p.inPaste = false;
    endLine(terminalId);
    return;
  }
  p.inWrite = false;
  let changed = false;
  const chars = Array.from(data);
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (ch === '\x1b') {
      const next = chars[i + 1];
      if (next === undefined || next === '\x1b') {
        // Esc 단독: 에이전트 TUI 에서는 입력 취소.
        if (agent) resetPending(p);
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
        if (final === 'u' && /^13(;|$)/.test(params)) { changed = enter(terminalId, p, true) || changed; continue; }
        if (params === '' || /^1;\d+$/.test(params)) {
          const word = params !== '';
          if (final === 'A' || final === 'B') p.unknown = p.recalled = true;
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
        if (k === 'A' || k === 'B') p.unknown = p.recalled = true;
        else if (k === 'D') p.cursor = Math.max(0, p.cursor - 1);
        else if (k === 'C') p.cursor = Math.min(p.chars.length, p.cursor + 1);
        else if (k === 'H') p.cursor = 0;
        else if (k === 'F') p.cursor = p.chars.length;
        i += 2;
        continue;
      }
      // Option+Enter(ESC CR): 다른 Enter 변형과 같다(에이전트는 줄바꿈, 셸은 실행 안 함).
      if (next === '\r') { changed = enter(terminalId, p, true) || changed; i += 1; continue; }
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
      changed = enter(terminalId, p, false) || changed;
      continue;
    }
    switch (ch) {
      case '\x7f': case '\b': deleteBefore(p); continue;
      case '\x03': resetPending(p); endLine(terminalId); continue; // Ctrl+C
      case '\x15': // Ctrl+U: 셸은 줄 앞까지, 에이전트는 입력 전체를 버린 것으로 본다.
        if (agent) { resetPending(p); endLine(terminalId); } else deleteBefore(p, p.cursor);
        continue;
      case '\x17': deleteBefore(p, p.cursor - wordStartBefore(p)); continue; // Ctrl+W
      case '\x0b': p.chars.splice(p.cursor); continue; // Ctrl+K
      case '\x01': p.cursor = 0; continue; // Ctrl+A
      case '\x05': p.cursor = p.chars.length; continue; // Ctrl+E
      case '\x02': p.cursor = Math.max(0, p.cursor - 1); continue; // Ctrl+B
      case '\x06': p.cursor = Math.min(p.chars.length, p.cursor + 1); continue; // Ctrl+F
      case '\x04': p.chars.splice(p.cursor, 1); continue; // Ctrl+D
      case '\x10': case '\x0e': p.recalled = true; if (!agent) p.unknown = true; continue; // Ctrl+P/N: 히스토리
      case '\x12': p.recalled = true; if (!agent) p.unknown = true; continue; // Ctrl+R: 히스토리 검색
      case '\t': if (!agent) p.unknown = true; continue; // 셸: Tab 완성
      default:
        if (ch >= ' ') insert(p, ch);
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
 */
export function noteAgentStatus(terminalId: string, state: AgentTabState, opts?: { cleared?: boolean }) {
  if (opts?.cleared) {
    // 프로그램이 상태를 지웠다(에이전트 종료 → 셸로 복귀): 탭의 원래 모드로 돌아간다.
    agentStates.delete(terminalId);
    clearPendingCommand(terminalId);
    return;
  }
  const prev = agentStates.get(terminalId);
  agentStates.set(terminalId, state);
  if (prev === state) return;
  const p = pendingOf(terminalId);
  if (prev === 'blocked') { resetPending(p); return; }
  if (state === 'working' && commit(terminalId, p)) notify();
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
  endLine(terminalId);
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
  dropLineWatch(terminalId);
  pendings.delete(terminalId);
  modes.delete(terminalId);
  agentStates.delete(terminalId);
  if (lastCommands.delete(terminalId)) notify();
}
