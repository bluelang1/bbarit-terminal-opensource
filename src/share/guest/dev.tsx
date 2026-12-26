// Development only (share-dev.html): the guest view with made-up output, no server needed.
// ?state=token|refused|revoked|connecting|waiting|reconnecting|ended|replaced|closing|slow|busy  ?lang=ko|en
// ?output=claude (a full-screen agent, still) | log (200 lines of scrollback, one more per second)
// ?cols=160&rows=45  size of the host's terminal     ?status=working|blocked|done|idle
// ?history=40        number of requests              ?host=…&tab=…  names in the header
// ?w=390&h=844       size of the page itself, to see a phone's layout in a desktop browser

import { createRoot } from 'react-dom/client';
import './page.css';
import fixture from '../protocolFixture.json';
import { parseServerMsg } from '../protocol';
import { GuestShareView } from './GuestShareView';
import { GUEST_STRINGS, guestLanguage } from './strings';
import { applyPageTheme, WEB_GUEST_THEME } from './theme';
import type { ShareListener, ShareState, ShareTransport } from './transport';

const params = new URLSearchParams(window.location.search);
const numberParam = (name: string): number | undefined => {
  const value = Number(params.get(name) ?? NaN);
  return Number.isInteger(value) && value >= 0 ? value : undefined;
};
const cols = numberParam('cols') || fixture.server.snapshot.cols;
const rows = numberParam('rows') || fixture.server.snapshot.rows;
/** ?every=50  ms between two pieces of output of `claude` and `log`, 0 = none */
const every = numberParam('every');

function wantedState(name: string | null): ShareState {
  switch (name) {
    case 'token': return { phase: 'token' };
    case 'refused': case 'revoked': return { phase: 'token', reason: name };
    case 'name': return { phase: 'name' };
    case 'name-refused': return { phase: 'name', refused: '희성' };
    case 'connecting': case 'waiting': case 'reconnecting': return { phase: name };
    case 'ended': case 'replaced': case 'closing': case 'slow': case 'busy': return { phase: 'ended', reason: name };
    default: return { phase: 'live' };
  }
}

const cellWidth = (text: string) =>
  [...text].reduce((n, c) => n + (/[\u1100-\u115f\u3000-\u9fff\uac00-\ud7a3\uff00-\uff60]/.test(c) ? 2 : 1), 0);

/** Cuts a line into pieces that fit the terminal, each with the given colours. */
function wrap(text: string, sgr = ''): string[] {
  const lines: string[] = [];
  let line = '';
  const flush = () => { lines.push(sgr ? `\u001b[${sgr}m${line}\u001b[0m` : line); line = ''; };
  for (const c of text) {
    if (cellWidth(line + c) > cols) flush();
    line += c;
  }
  flush();
  return lines;
}

/** A screen like the one of a coding agent. */
function claudeScreen(): string {
  const talk = [
    ['> 로그인 API 테스트 추가해줘. 만료된 토큰이랑 잘못된 비밀번호 케이스도 같이 넣어줘', '48;5;237'], [''],
    ['⏺ 먼저 기존 테스트를 확인한 뒤 만료 토큰과 비밀번호 오류 케이스를 추가하겠습니다. The login handler already returns 401 for both, so the tests only need to cover the error body and the retry header.'], [''],
    ['⏺ Read(src/auth/login.test.ts)', '1'], ['  ⎿  Read 148 lines', '2'], [''],
    ['⏺ Update(src/auth/login.test.ts)', '1'], ['  ⎿  Updated src/auth/login.test.ts with 6 additions and 1 removal', '2'],
    ['     42    describe("POST /api/v2/login", () => {'],
    ['     43 -    it("rejects a wrong password", async () => {', '48;5;52'],
    ['     43 +    it("rejects a wrong password with the error body the client expects", async () => {', '48;5;22'],
    ['     44 +      const res = await request(app).post("/api/v2/login").send({ email: "mina@example.com", password: "test" });', '48;5;22'],
    ['     45 +      expect(res.status).toBe(401);', '48;5;22'],
    ['     46 +      expect(res.body).toEqual({ code: "INVALID_CREDENTIALS", message: "이메일 또는 비밀번호가 맞지 않습니다." });', '48;5;22'],
    ['     47 +    });', '48;5;22'], [''],
    ['⏺ Bash(npm run test:run -- src/auth/login.test.ts)', '1'], ['  ⎿  ✓ src/auth/login.test.ts (14 tests) 312ms', '32'],
    ['     Test Files  1 passed (1)'], ['     Tests  14 passed (14)'], [''],
  ].flatMap(([text, sgr]) => wrap(text, sgr));
  const room = Math.max(0, rows - 6);
  const body = talk.slice(-room || talk.length);
  while (body.length < room) body.push('');
  const side = '─'.repeat(Math.max(0, cols - 2));
  return [
    ...body,
    '\u001b[35m✻ Testing… (38s · ↓ 2.1k tokens · esc to interrupt)\u001b[0m', '',
    `╭${side}╮`, `│ >${' '.repeat(Math.max(0, cols - 4))}│`, `╰${side}╯`,
    `\u001b[2m  ? for shortcuts${' '.repeat(Math.max(1, cols - 50))}Context left: 62%\u001b[0m`,
  ].join('\r\n');
}

function requests(count: number) {
  const long = 'npm run build 를 돌려서 타입 오류가 나는지 보고, 오류가 나면 파일별로 정리해서 알려줘.\n그다음 로그인 API 테스트에서 만료 토큰 케이스를 추가하고, 문서도 같이 고쳐줘.\n1) 테스트 이름은 한국어\n2) 스냅샷은 쓰지 말 것\n3) PR 은 드래프트로';
  const texts = ['로그인 API 테스트 추가해줘', long, '이 경고는 무시해도 돼?', '커밋해줘'];
  return Array.from({ length: count }, (_, i) => ({
    id: `h${i}`, at: Date.now() - i * 900_000, name: i % 3 ? '희성' : '민수', host: i % 3 !== 0,
    automatic: i % 7 === 3, text: texts[i % 4], truncated: i % 11 === 1,
  }));
}

function fakeTransport(): ShareTransport {
  let listener: ShareListener | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;
  const send = (value: unknown) => {
    const msg = parseServerMsg(JSON.stringify(value));
    if (msg && msg.t !== 'end') listener?.onMessage(msg);
  };
  const live = () => {
    clearInterval(timer);
    listener?.onState({ phase: 'live' });
    const { hello, snapshot, status, history } = fixture.server;
    send({ ...hello, host: params.get('host') ?? hello.host, tab: params.get('tab') ?? hello.tab });
    const count = numberParam('history');
    send(count === undefined ? history : { t: 'history', items: requests(count) });
    if (params.has('status')) send({ ...status, status: { state: params.get('status') } });

    const output = params.get('output');
    if (output === 'claude') {
      send({ ...snapshot, cols, rows, decset: [1049, 2004], data: claudeScreen() });
      if (!params.has('status')) send({ ...status, status: { state: 'working' } });
      // Like a busy agent, which draws its whole screen again and again.
      if (every) timer = setInterval(() => send({ t: 'out', data: `\u001b[H${claudeScreen()}` }), every);
      return;
    }
    let n = 0;
    if (output === 'log') {
      const old = Array.from({ length: 200 }, (_, i) => `old line ${i + 1}\r\n`).join('');
      send({ ...snapshot, cols, rows, decset: [], data: old });
      if (every !== 0) timer = setInterval(() => send({ t: 'out', data: `line ${++n}\r\n` }), every ?? 1_000);
      return;
    }
    const box = `┌${'─'.repeat(cols - 2)}┐\r\n│ 한글 폭 확인 ABC\u001b[${cols}G│\r\n└${'─'.repeat(cols - 2)}┘\r\n`;
    send({ ...snapshot, cols, rows, decset: [], data: `${box}\u001b[32mgreen\u001b[0m \u001b[38;2;255;120;0mtruecolor\u001b[0m\r\n` });
    const states = ['working', 'blocked', 'done', 'idle'];
    timer = setInterval(() => {
      send({ t: 'out', data: `line ${++n}\r\n` });
      if (n % 5 === 0 && !params.has('status')) send({ ...status, status: { state: states[(n / 5) % states.length] } });
      if (n === 12 && !params.has('cols') && !params.has('rows')) send({ t: 'size', cols: 80, rows: 24 });
    }, 1_000);
  };
  return {
    open(next) {
      listener = next;
      live();
      const state = wantedState(params.get('state'));
      if (state.phase !== 'live') {
        clearInterval(timer);
        next.onState(state);
      }
      return () => { clearInterval(timer); listener = null; };
    },
    submitToken: live,
    submitName: live,
    reconnect: live,
    sendRequest: () => null,
    sendChat: () => null,
    setTyping() {},
  };
}

const root = document.getElementById('root')!;
const [width, height] = [numberParam('w'), numberParam('h')];
if (width) root.style.width = `${width}px`;
if (height) root.style.height = `${height}px`;

createRoot(root).render(
  <GuestShareView
    transport={fakeTransport()}
    strings={GUEST_STRINGS[guestLanguage(params.get('lang') ?? navigator.language)]}
    theme={WEB_GUEST_THEME}
    onColorTheme={applyPageTheme}
  />,
);
