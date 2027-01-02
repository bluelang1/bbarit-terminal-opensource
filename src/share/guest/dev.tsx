// Development only (share-dev.html): the guest view with made-up output, no server needed.
// ?state=token|refused|revoked|connecting|waiting|reconnecting|ended|replaced|closing|slow|busy  ?lang=ko|en
// ?output=claude (a full-screen agent, still) | log (200 lines of scrollback, one more per second)
// ?cols=160&rows=45  size of the host's terminal     ?status=working|blocked|done|idle
// ?resize=1          without ?output: after 12 s the host's terminal gets 80 x 24, which wraps the box in it
// ?history=40        number of requests              ?host=…&tab=…  names in the header
// ?w=390&h=844       size of the page itself, to see a phone's layout in a desktop browser
// ?state=name | name-refused   the form for the name
//
// Requests and chat. Without the first two the page is like with a server that knows neither.
// ?requests=on|off   ?chat=on|off   what the host allows
// ?mine=waiting,sent,refused,refused-now   requests of this guest, sent one after the other (a refused
//                    one goes with the next: put it last; waiting,waiting,waiting fills the queue)
// ?draft=3990        that many characters in the request box
// ?typing=1|2|3      others who write a request    ?people=12  guests who are here
// ?name=민수 (2)      this guest's name, self-chosen
// ?chats=40|sample   number of messages (0 = none), or one of each kind   ?unread=3  more that come after them
// ?say=sent,failed,sending   messages this guest writes, and what becomes of them (with ?panel=chat)
// ?react=row|panel|names   ?at=s5   what is open at that message of ?chats=sample; a reaction to s0 is refused.
//                    In the console: shareSend({ t: 'reaction', ref: 's1', emoji: '👍', on: true, by: { id: 'p3', name: '서준' } })
// ?panel=chat|history|closed  ?room=host   what is open at first   ?emoji=open  its panel (with ?panel=chat)
// ?theme=system|light|dark   ?style=calm|comic   ?terminal=match|dark|light   stored like a choice of the guest
// ?menu=settings

import { createRoot } from 'react-dom/client';
import './page.css';
import { loadPrefs, savePrefs, type GuestPrefs } from './layout';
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
    // Those of the guests, once requests are a thing.
    ...(i % 3 || !params.has('requests') ? {} : [
      { from: 'p1', status: 'sent' },
      { from: 'p2', name: '지영', common: true, status: 'refused', reason: 'typing' },
      { from: 'p2', name: '지영', common: true, status: 'queued' },
    ][(i / 3) % 3]),
  }));
}

function messages(count: number) {
  const texts = [
    '잠시 뒤에 시작합니다', '네, 보고 있어요', '문서는 여기 있습니다: https://docs.example.com/guide?page=2 (3장부터 보세요)',
    '로그인 테스트가 두 번 실패했는데 원인은 만료된 토큰이었습니다.\n다음 요청에서 같이 고칠게요.', `긴단어${'가나다라'.repeat(30)}`,
  ];
  const people = [{ id: 'host', name: params.get('host') ?? '희성', host: true }, { id: 'p1', name: '민수' }, { id: 'p2', name: '지영', common: true }];
  return Array.from({ length: count }, (_, i) => {
    const room = i % 4 === 3 ? 'host' : 'all';
    return { id: `m${i}`, at: Date.now() - (count - i) * 60_000, room, from: people[room === 'host' ? (i >> 2) % 2 : i % 3], text: texts[i % 5] };
  });
}

/** Two others and this guest: a group of three, a pause, another day, a long message, a long word. */
function sampleMessages() {
  const host = { id: 'host', name: params.get('host') ?? '희성', host: true };
  const jiyoung = { id: 'p2', name: '지영', common: true };
  const me = { id: 'p1', name: params.get('name') ?? '민수' };
  const lines: [minutesAgo: number, from: object, text: string][] = [
    [1_500, host, '내일 이 탭에서 로그인 API 를 같이 봅시다'],
    [42, host, '잠시 뒤에 시작합니다'],
    [41, me, '네, 보고 있어요'],
    [40, jiyoung, '안녕하세요'],
    [39, jiyoung, '문서는 여기 있습니다: https://docs.example.com/guide?page=2 (3장부터 보세요)'],
    [38, jiyoung, '먼저 읽고 있을게요'],
    [12, me, '로그인 테스트가 두 번 실패했는데 원인은 만료된 토큰이었습니다.\n다음 요청에서 같이 고칠게요.'],
    [11, me, '이 두 개요: https://a.example.com/login?case=expired, https://en.example.org/wiki/Rust_(language)'],
    [10, jiyoung, `https://한국.example/reports/${'2026-12-login-api/'.repeat(5)}index.html?tab=summary&sort=desc#top`],
    [9, host, '좋아요. 토큰 만료 시간을 테스트에서 고정하고, 비밀번호가 틀렸을 때의 응답 본문도 같이 확인해 주세요. 스냅샷은 쓰지 말고 값으로 비교하는 편이 나중에 읽기 쉽습니다.'],
    [8, jiyoung, `긴단어${'가나다라'.repeat(12)}`],
    [7, host, Array.from({ length: 24 }, (_, i) => `${i + 1}. 확인할 것 ${'이 있습니다 '.repeat(i % 4)}`).join('\n')],
    [2, me, '네, 순서대로 볼게요'],
  ];
  const seojun = { id: 'p3', name: '서준' };
  const long = [{ id: 'p4', name: '아주 긴 이름을 스스로 적은 손님입니다', common: true }, { id: 'p5', name: 'Bartholomew Featherstonehaugh', common: true }];
  /** By the number of the message: one name, two, five people, own ones, long names, many kinds, a long message. */
  const reactions: Record<number, [emoji: string, by: object[]][]> = {
    1: [['👍', [jiyoung]]],
    2: [['❤️', [host, jiyoung]]],
    3: [['👍', [host, seojun, me, ...long]], ['😂', [seojun]]],
    4: [['🙏', [me]]],
    5: [['😮', [host, me]]],
    6: [['👍', long]],
    9: [...'👍 😂 😮 😢 🙏 🎉 🔥 👀 💯 🚀 ✅ 🤔 👏 🙌 😎'.split(' ')].map((emoji, i) => [emoji, i % 5 === 0 ? [me, seojun, host] : [seojun]]),
    11: [['👀', [jiyoung, me]], ['✅', [seojun]]],
    12: [['👍', [host]]],
  };
  return lines.map(([minutesAgo, from, text], i) => ({
    id: `s${i}`, at: Date.now() - minutesAgo * 60_000, room: 'all', from, text,
    ...(reactions[i] ? { reactions: reactions[i].map(([emoji, by]) => ({ emoji, by })) } : {}),
  }));
}

/** What a server would send about requests, chat and people. */
function collabMessages(): unknown[] {
  if (!params.has('requests') && !params.has('chat')) return [];
  const { people, typing, chats } = fixture.server;
  const name = params.get('name');
  const names = ['지영', '아주 긴 이름을 스스로 적은 손님입니다', 'Alex', '서준', '하은'];
  const others = Array.from({ length: Math.max(1, (numberParam('people') ?? 2) - 1) }, (_, i) => (
    { id: `p${i + 2}`, name: `${names[i % 5]}${i < 5 ? '' : ` (${Math.floor(i / 5) + 1})`}`, ...(i % 2 ? {} : { common: true }) }
  ));
  const writers = numberParam('typing') ?? 0;
  while (others.length < writers) others.push({ id: `p${others.length + 2}`, name: names[others.length % 5] });
  const count = numberParam('chats');
  return [
    // ?calls=off (with ?status=blocked): the host does not want to be called
    { t: 'perm', request: params.get('requests') === 'on', chat: params.get('chat') !== 'off', nudge: params.get('calls') !== 'off' },
    { ...people, list: [name ? { id: 'p1', name, common: true } : people.list[0], ...others] },
    { ...typing, ids: others.slice(0, writers).map(({ id }) => id) },
    params.get('chats') === 'sample' ? { t: 'chats', items: sampleMessages() } : count === undefined ? chats :{ t: 'chats', items: messages(count) },
  ];
}

/** Does by hand what a parameter asks for, once the page is there. */
async function operate() {
  const pause = () => new Promise(resolve => { setTimeout(resolve, 60); });
  const find = (selector: string) => document.querySelector<HTMLElement>(selector);
  const write = (text: string, field = '.share-ask textarea') => {
    const box = find(field);
    if (!(box instanceof HTMLTextAreaElement)) return;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, text);
    box.dispatchEvent(new Event('input', { bubbles: true }));
  };
  await pause();
  const panel = params.get('panel');
  const closed = () => !!find('.share-history')?.hidden;
  if (panel === 'closed' && !closed()) find('.share-close')?.click();
  if ((panel === 'chat' || panel === 'history') && closed()) find('.share-history-toggle, .share-header > button')?.click();
  await pause();
  if (panel === 'chat') find('[role=tab][aria-selected=false]')?.click();
  await pause();
  if (params.get('room') === 'host') find('.share-rooms button[aria-pressed=false]')?.click();
  const texts = ['커버리지도 같이 봐줘', '에러 메시지는 한국어로 바꾸고 문서에도 적어줘. 그리고 스냅샷은 쓰지 마', 'README 도 고쳐줘', '커밋해줘'];
  for (const [i] of (params.get('mine')?.split(',') ?? []).entries()) {
    write(texts[i % 4]);
    await pause();
    find('.share-ask .share-send')?.click();
    await pause();
  }
  for (const [i] of (params.get('say')?.split(',') ?? []).entries()) {
    write(['이 글은 가지 못했습니다', '이건 가는 중입니다', '하나 더'][i % 3], '.share-chat-foot textarea');
    await pause();
    find('.share-chat-foot .share-send')?.click();
    await pause();
  }
  if (params.get('emoji') === 'open') find('.share-emoji-toggle')?.click();
  const react = params.get('react');
  if (react) {
    const message = `.share-react[data-ref="${params.get('at') ?? 's5'}"]`;
    find(message)?.scrollIntoView({ block: 'center' });
    await pause();
    if (react === 'names') find(`${message} .share-pill`)?.focus();
    else find(`${message} .share-react-button`)?.click();
    await pause();
    if (react === 'panel') find('.share-react-more')?.click();
  }
  // ?call=1 (with ?status=blocked): the host is called, once the banner is there
  if (params.has('call')) setTimeout(() => find('.share-needed button')?.click(), 2_000);
  const draft = numberParam('draft');
  if (draft) write('가나다 '.repeat(draft).slice(0, draft));
}

function fakeTransport(): ShareTransport {
  let listener: ShareListener | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;
  let items: ({ id: string } & Record<string, unknown>)[] = [];
  let sent = 0;
  const outcomes = params.get('mine')?.split(',') ?? [];
  const fates = params.get('say')?.split(',') ?? [];
  const send =(value: unknown) => {
    const msg = parseServerMsg(JSON.stringify(value));
    if (msg && msg.t !== 'end') listener?.onMessage(msg);
  };
  Object.assign(window, { shareSend: send });
  const live = () => {
    clearInterval(timer);
    listener?.onState({ phase: 'live' });
    const { hello, snapshot, status, history } = fixture.server;
    const name = params.get('name');
    send({
      ...hello, host: params.get('host') ?? hello.host, tab: params.get('tab') ?? hello.tab,
      ...(name ? { guest: name, common: true } : {}),
    });
    const count = numberParam('history');
    items = count === undefined ? history.items : requests(count);
    send({ t: 'history', items });
    collabMessages().forEach(send);
    for (let i = 0; i < (numberParam('unread') ?? 0); i++) {
      setTimeout(() => send({ t: 'chat', item: { ...fixture.server.chat.item, id: `u${i}`, at: Date.now(), room: i % 3 === 2 ? 'host' : 'all' } }), 200 + i * 50);
    }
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
      if (n === 12 && params.has('resize')) send({ t: 'size', cols: 80, rows: 24 });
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
    sendRequest(text) {
      const id = `c${++sent}`;
      const ref = `rq-${id}`;
      const outcome = outcomes.shift() ?? 'sent';
      const record = (more: object) => {
        items = [{ id: ref, at: Date.now(), name: params.get('name') ?? '민수', host: false, text, from: 'p1', ...more }, ...items.filter(item => item.id !== ref)];
        send({ t: 'history', items });
      };
      setTimeout(() => {
        if (outcome === 'refused-now') {
          send({ t: 'result', id, ok: false, reason: 'rate' });
          return;
        }
        send({ t: 'result', id, ok: true, ref });
        record({ status: 'queued' });
        if (outcome === 'refused') record({ status: 'refused', reason: 'blocked' });
        if (outcome === 'sent') setTimeout(() => record({ status: 'sent' }), 2_000);
      }, 20);
      return id;
    },
    sendChat(room, text) {
      const id = `c${++sent}`;
      const fate = fates.shift();
      if (fate === 'sending') return id;
      setTimeout(() => {
        if (fate === 'failed') {
          send({ t: 'result', id, ok: false, reason: 'rate' });
          return;
        }
        send({ t: 'result', id, ok: true, ref: `own-${id}` });
        send({ t: 'chat', item: { id: `own-${id}`, at: Date.now(), room, text, from: { id: 'p1', name: params.get('name') ?? '민수' } } });
      }, 400);
      return id;
    },
    react(ref, emoji, on) {
      const id = `c${++sent}`;
      setTimeout(() => {
        // The first message of ?chats=sample is one the server has forgotten.
        if (ref === 's0') {
          send({ t: 'result', id, ok: false, reason: 'gone' });
          return;
        }
        const name = params.get('name');
        send({ t: 'reaction', ref, emoji, on, by: { id: 'p1', name: name ?? '민수', ...(name ? { common: true } : {}) } });
        send({ t: 'result', id, ok: true, ref });
      }, 400);
      return id;
    },
    setTyping() {},
    nudge() {
      setTimeout(() => send(fixture.server.nudge), 20);
      return true;
    },
  };
}

const root = document.getElementById('root')!;
const [width, height] = [numberParam('w'), numberParam('h')];
if (width) root.style.width = `${width}px`;
if (height) root.style.height = `${height}px`;
// loadPrefs() leaves out what it does not know.
const chosen = Object.fromEntries(['theme', 'style', 'terminal'].filter(name => params.has(name)).map(name => [name, params.get(name)]));
savePrefs({ ...loadPrefs(), ...(chosen as Partial<GuestPrefs>) });
if (params.get('menu') === 'settings') setTimeout(() => document.querySelector<HTMLElement>('.share-settings')?.click(), 500);

createRoot(root).render(
  <GuestShareView
    transport={fakeTransport()}
    strings={GUEST_STRINGS[guestLanguage(params.get('lang') ?? navigator.language)]}
    theme={WEB_GUEST_THEME}
    onColorTheme={applyPageTheme}
  />,
);
void operate();
