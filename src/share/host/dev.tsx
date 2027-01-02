// Development only (share-host-dev.html): the bar, the row about guests, the chat, the tab mark and
// the dialog in every state, on a made-up share server. The page is not an input of any build. To
// look at it:
//   npx vite --config vite.share.config.ts   then http://127.0.0.1:5176/share-host-dev.html
// ?state=<a key of STATES>  ?dialog=1 opens the dialog  ?chat=1 opens the chat  ?lang=ko|en
// ?theme=dark|light  ?warning=1  ?emoji=open opens the emoji panel of the chat
import { useEffect, useState, type CSSProperties } from 'react';
import { createRoot } from 'react-dom/client';
import '../../index.css';
import '../../App.css';
import { ChatPanel } from './ChatPanel';
import { CollabBar } from './CollabBar';
import { setCollabHold } from './collabHold';
import {
  createFakeShareApi, fakeCommon, fakeInvite, fakeParticipant, fakeShare, VPN, type FakeOptions, type FakeShareApi,
} from './fakeShareApi';
import type { HostChatItem, SharedTab, ShareHostView } from './shareApi';
import { SHARE_WARNING_SEEN_KEY, ShareDialog } from './ShareDialog';
import { ShareMark } from './ShareMark';
import { createShareStore, useShareForTerminal } from './shareStore';
import { useGuestCalls } from './guestCalls';
import { useShareStrings } from './strings';
import { setShareTabs, type Approvals } from './shareUi';
import { setAgentPresenceHost, type AgentPresence } from '../../terminal/agentPresence';
import { dropInputBox, markInputBox, markLeftover } from '../../terminal/inputBox';

// ?agent=shell|unknown: nothing starts then.
setAgentPresenceHost(() => (new URLSearchParams(window.location.search).get('agent') ?? 'running') as AgentPresence);

const guests = [
  fakeInvite('민수', { connected: true, createdAt: 3 }),
  fakeInvite('지영', { createdAt: 2 }),
  fakeInvite('철수', { revokedAt: 4, createdAt: 1 }),
];
const away = guests.map((g) => ({ ...g, connected: false }));
const live = [fakeShare({ invites: guests })];
const local = [fakeShare({ invites: guests, reach: 'local' })];
const paused = [fakeShare({ invites: away, state: 'paused' })];
const OWN = { certPath: '/Users/me/certs/fullchain.pem', keyPath: '/Users/me/certs/privkey.pem', hostName: 'mac.example.test' };
const pausedWithOwn = fakeShare({ invites: away, state: 'paused', reach: 'private', privateAddress: VPN.address, privateTls: 'custom' });

const minsu = fakeParticipant('민수');
const jiyoung = fakeParticipant('지영', { invite: 'common' });
const LONG_NAME = '아주 긴 이름을 스스로 적은 손님입니다';
/** One with a personal invite, and those of the common one: here, blocked, and away. */
const people = [
  minsu,
  jiyoung,
  fakeParticipant('Alex', { invite: 'common', chatMuted: true }),
  fakeParticipant(LONG_NAME, { invite: 'common', connected: false }),
];
/** With guests of both kinds. */
const withPeople = (more: Partial<SharedTab> = {}): SharedTab[] =>
  [fakeShare({ invites: guests, participants: people, common: fakeCommon(), ...more })];
const pausedWithPeople = withPeople({
  invites: away, participants: people.map((p) => ({ ...p, connected: false })), state: 'paused', pausedBy: 'host',
});

const said = (minutesAgo: number, from: HostChatItem['from'], text: string, peer?: string): HostChatItem => ({
  id: `m-${minutesAgo}`, at: Date.now() - minutesAgo * 60_000, room: peer ? 'direct' : 'all', ...(peer ? { peer } : {}), from, text,
});
const HOST = { id: 'host', name: '희성', host: true as const };
const MINSU = { id: minsu.id, name: minsu.name };
const JIYOUNG = { id: jiyoung.id, name: jiyoung.name, common: true as const };
const chats = [
  said(50, HOST, '잠시 뒤에 시작합니다'),
  said(48, MINSU, '네, 보고 있어요'),
  said(45, JIYOUNG, '문서는 여기 있습니다: https://docs.example.com/guide?page=2 (3장부터 보세요)'),
  said(30, MINSU, '로그인 테스트가 두 번 실패했는데 원인은 만료된 토큰이었습니다.\n다음 요청에서 같이 고칠게요.'),
  said(20, JIYOUNG, `긴단어${'가나다라'.repeat(40)}`),
  said(19, JIYOUNG, '한 줄 더'),
  said(18, JIYOUNG, 'ok'),
  said(3, HOST, '좋아요. 토큰 만료 시간을 테스트에서 고정해 주세요.\n스냅샷은 쓰지 않습니다.'),
  said(2, HOST, '곧 끝냅니다'),
  said(12, MINSU, '이건 둘이서만 볼 수 있나요?', minsu.id),
  said(10, HOST, '네, 여기는 다른 손님에게 보이지 않습니다', minsu.id),
  // Of somebody who was removed since.
  said(5, { id: 'p-gone', name: '서준', common: true }, '먼저 나가겠습니다', 'p-gone'),
];

const LONG = { id: people[3].id, name: LONG_NAME, common: true as const };
/** By the id of the message. */
const reactedTo: Record<string, [emoji: string, ...by: HostChatItem['from'][]][]> = {
  'm-50': [['👍', MINSU]],
  'm-48': [['👍', HOST, MINSU], ['❤️', JIYOUNG]],
  'm-45': [['😂', HOST, MINSU, LONG, JIYOUNG], ['🎉', MINSU]],
  'm-30': [['😮', LONG, JIYOUNG]],
  'm-18': [['👍', MINSU, JIYOUNG, LONG]],
  // Twelve people on the first.
  'm-3': [['👍', MINSU, JIYOUNG, LONG, ...Array.from({ length: 8 }, (_, i) => ({ id: `p-more${i}`, name: `손님 ${i + 1}` })), HOST], ['😂', MINSU], ['🙏', HOST]],
  'm-2': [['❤️', MINSU]],
};

interface State extends FakeOptions {
  view?: Partial<ShareHostView>;
  /** What the start of the tab tells about approvals. Left out: unknown. */
  approvals?: Approvals;
  /** The page believes that it runs there. */
  windows?: true;
  /** What happens once the page is there. */
  after?(api: FakeShareApi): void;
}

const STATES: Record<string, State> = {
  'not shared': {},
  'loading': { view: { ready: false } },
  'not shared, tunnel on for another tab': { view: { shares: [fakeShare({ terminalId: 't2', shareId: 'share-t2' })] } },
  'cloudflared missing': { fails: 'tunnelMissing' },
  'no address in time': { fails: 'tunnelTimeout' },
  'guest page missing': { fails: 'guestPageMissing' },
  'live, tunnel': { view: { shares: live } },
  'live, this computer only': { view: { shares: local } },
  'live, this computer only, tunnel lost for another tab': {
    view: { shares: [...local, fakeShare({ terminalId: 't2', shareId: 'share-t2', state: 'lost' })] },
  },
  'live, one invite left': { view: { shares: [fakeShare({ invites: guests.slice(1) })] } },
  'paused, this computer only': { view: { shares: [fakeShare({ invites: away, state: 'paused', reach: 'local' })] } },
  'live, private network': { view: { shares: [fakeShare({ invites: guests, reach: 'private', privateAddress: VPN.address })] } },
  'live, private network, certificate of the app': {
    view: { shares: [fakeShare({ invites: guests, reach: 'private', privateAddress: VPN.address, privateTls: 'self' })] },
  },
  'live, private network, own certificate': {
    view: { shares: [fakeShare({ invites: guests, reach: 'private', privateAddress: VPN.address, privateTls: 'custom' })] },
    customTls: OWN,
  },
  // Off and the app's certificate can be chosen in "not shared" too: pick "Private network".
  'paused, own certificate saved': { view: { shares: [pausedWithOwn] }, customTls: OWN },
  'paused, own certificate has expired': { view: { shares: [pausedWithOwn] }, customTls: OWN, tlsFails: 'tlsExpired' },
  'paused, own certificate not saved': { view: { shares: [pausedWithOwn] } },
  'paused, another tab at the address without HTTPS': {
    view: { shares: [
      fakeShare({ invites: away, state: 'paused', reach: 'private', privateAddress: VPN.address, privateTls: 'self' }),
      fakeShare({ terminalId: 't2', shareId: 'share-t2', reach: 'private', privateAddress: VPN.address }),
    ] },
  },
  // Or press "Pause" in the bar of a live one.
  'paused by the host': { view: { shares: [fakeShare({ invites: away, state: 'paused', pausedBy: 'host' })] } },
  'paused by the host, private network': {
    view: { shares: [
      fakeShare({ invites: away, state: 'paused', pausedBy: 'host', reach: 'private', privateAddress: VPN.address, privateTls: 'self' }),
    ] },
  },
  'paused, private address gone': {
    view: { shares: [fakeShare({ invites: away, state: 'paused', pausedBy: 'addressGone', reach: 'private', privateAddress: '10.9.8.7' })] },
  },
  'not shared, no private address': { addresses: [] },
  'paused, stopped while starting': { view: { shares: paused }, fails: 'cancelled' },
  'paused, a shell by now': { view: { shares: paused }, fails: 'shell' },
  'live, invites from before a restart': { view: { shares: [fakeShare({ invites: away })] }, restarted: true },
  'paused after a restart': { view: { shares: paused }, restarted: true },
  'paused, tab not running': { view: { shares: paused }, restarted: true, fails: 'terminalGone' },
  'tunnel lost': { view: { shares: [fakeShare({ invites: away, state: 'lost' })], tunnel: 'lost' } },
  'not saved': { view: { shares: live, unsaved: true } },
  'many invites': {
    view: {
      shares: [fakeShare({
        invites: Array.from({ length: 20 }, (_, i) =>
          fakeInvite(i === 18 ? '이름이 아주 긴 손님 '.repeat(5) : `손님 ${i + 1}`, { connected: i % 3 === 0, createdAt: i })),
      })],
    },
  },

  // The switch for requests: press it to see the question.
  'requests off, the agent asks': { view: { shares: withPeople() }, approvals: 'asks' },
  'requests off, the agent does not ask': { view: { shares: withPeople() }, approvals: 'off' },
  'requests off, approvals unknown': { view: { shares: withPeople() } },
  'requests off, on Windows': { view: { shares: withPeople() }, windows: true },
  'requests on, personal invites': { view: { shares: withPeople({ allowRequests: true }) }, approvals: 'asks' },
  'requests on, everybody, some wait and two write': {
    view: { shares: withPeople({ allowRequests: true, requestsFrom: 'all' }) },
    approvals: 'asks',
    after(api) {
      api.request('share-t1', minsu.id, '커버리지도 같이 봐줘');
      api.request('share-t1', minsu.id, 'README 도 고쳐줘');
      api.request('share-t1', jiyoung.id, '커밋해줘');
      api.typing('share-t1', [minsu.id, jiyoung.id]);
    },
  },

  // The common invite, in the dialog. None: any state above "requests off".
  'common invite': { view: { shares: withPeople() } },
  'common invite only, nobody yet': { view: { shares: [fakeShare({ common: fakeCommon() })] } },
  'common invite, closed to new people': { view: { shares: withPeople({ common: fakeCommon({ open: false }) }) } },
  'common invite, from before a restart': { view: { shares: withPeople() }, restarted: true },
  'common invite, paused': { view: { shares: pausedWithPeople } },

  // The chat: the button in the row under the terminal.
  'chat, earlier messages': { view: { shares: withPeople() }, chats },
  // What was there at the start counts as read.
  'chat, messages not read yet': {
    view: { shares: withPeople() },
    chats,
    after(api) {
      api.chat('share-t1', minsu.id, '방금 올린 것도 봐 주세요');
      api.chat('share-t1', jiyoung.id, '저도 봤어요');
      api.chat('share-t1', jiyoung.id, '하나 물어봐도 될까요?', 'direct');
    },
  },
  // A reaction to the first message is refused: the server does not keep it any more.
  'chat, reactions': {
    view: { shares: withPeople() },
    chats: chats.map((item) => (reactedTo[item.id] ? { ...item, reactions: reactedTo[item.id].map(([emoji, ...by]) => ({ emoji, by })) } : item)),
    after: (api) => api.forget('share-t1', 'm-50'),
  },
  'chat, reactions, paused': {
    view: { shares: pausedWithPeople },
    chats: chats.map((item) => ({ ...item, reactions: [{ emoji: '👍', by: [MINSU, HOST] }] })),
  },
  'chat, turned off': { view: { shares: withPeople({ allowChat: false }) }, chats },
  'chat, paused': { view: { shares: pausedWithPeople }, chats },

  // Why requests stand still. The button that clears the box needs a real terminal.
  'bar, guests called': {
    view: { shares: withPeople({ allowRequests: true, question: 1 }) },
    // After the first state is there: a call about a share that is not known yet is dropped.
    after: (api) => { setTimeout(() => [minsu, jiyoung].forEach(({ id }) => api.nudge('share-t1', id)), 1_500); },
  },
  'bar, text of a guest left in the input box': {
    view: { shares: withPeople({ allowRequests: true }) },
    after: () => markLeftover('t1', jiyoung.name, Date.now()),
  },
  'bar, text of a guest left, not shared any more': { after: () => markLeftover('t1', LONG_NAME, Date.now()) },
  'bar, own text may be in the input box': {
    view: { shares: withPeople({ allowRequests: true }) },
    after() { markInputBox('t1'); setCollabHold('t1', { kind: 'box' }); },
  },
  'bar, the agent did not react': {
    view: { shares: withPeople({ allowRequests: true }) },
    after: () => setCollabHold('t1', { kind: 'noReaction', goOn: () => setCollabHold('t1', null) }),
  },
};

const realPlatform = navigator.platform;
let onWindows = false;
Object.defineProperty(navigator, 'platform', { configurable: true, get: () => (onWindows ? 'Win32' : realPlatform) });

const THEMES = {
  dark: { bg: '#1e1e2e', text: '#cdd6f4', accent: '#89b4fa' },
  light: { bg: '#fafafa', text: '#24292f', accent: '#0969da' },
};

const params = new URLSearchParams(window.location.search);

function Preview() {
  const [state, setState] = useState(params.get('state') ?? 'live, tunnel');
  const [language, setLanguage] = useState(params.get('lang') ?? 'ko');
  const [theme, setTheme] = useState<keyof typeof THEMES>(params.get('theme') === 'light' ? 'light' : 'dark');
  const [open, setOpen] = useState(params.has('dialog'));
  const [hostName, setHostName] = useState('');
  // 0: closed. Another number for each time it was asked for, like in the prompt panel.
  const [chat, setChat] = useState(params.has('chat') ? 1 : 0);
  const make = (name: string) => {
    const { view, approvals, windows = false, after: _after, ...options } = STATES[name] ?? {};
    onWindows = windows;
    setShareTabs([{ id: 't1', name: 'Claude', cliType: 'claude', approvals }]);
    const api = createFakeShareApi(view, { ...options, delayMs: 1_000 });
    return { api, store: createShareStore(api) };
  };
  const [{ api, store }, setHost] = useState(() => make(state));
  useGuestCalls(store, useShareStrings(language), { toast() {}, notify() {} });
  const { bg, text, accent } = THEMES[theme];
  const style = { '--bg-color': bg, '--text-color': text, '--accent-color': accent, height: '100vh', background: bg, color: text } as CSSProperties;

  const share = useShareForTerminal('t1', store);
  const isLive = share?.state === 'live';
  const here = isLive ? share.participants.filter((p) => p.connected) : [];
  const gone = isLive ? share.participants.find((p) => !p.connected) : undefined;
  /** What guests do, as far as somebody is there who can. */
  const deeds: [label: string, work: (() => void) | false | undefined][] = [
    ['A guest writes to all', here.length > 0 && (() => { api.chat(share!.shareId, here[0].id, '모두에게 쓴 글입니다'); })],
    ['A guest writes to you', here.length > 0 && (() => { api.chat(share!.shareId, here[here.length - 1].id, '둘만 보는 글입니다', 'direct'); })],
    ['A guest comes', (gone || (isLive && share.common?.open)) && (() => { api.join(share!.shareId, gone?.name ?? `하은 ${share!.participants.length}`); })],
    ['A guest leaves', here.length > 0 && (() => { api.leave(share!.shareId, here[here.length - 1].id); })],
  ];

  useEffect(() => { document.body.style.margin = '0'; }, []);
  useEffect(() => {
    if (params.get('emoji') === 'open') setTimeout(() => document.querySelector<HTMLElement>('.share-emoji-toggle')?.click(), 1_500);
  }, []);
  // ?links=1 (with ?chat=1): messages with links come in. ?links=ask: one is pressed, too.
  useEffect(() => {
    if (!params.has('links')) return;
    const timer = setTimeout(() => {
      api.chat('share-t1', minsu.id, '둘 다 봐 주세요: https://docs.example.com/guide?page=2 그리고 (https://en.example.org/wiki/Rust_(language)).');
      api.chat('share-t1', jiyoung.id, `https://한국.example/reports/${'2026-12-login-api/'.repeat(5)}index.html?tab=summary&sort=desc#top`);
      if (params.get('links') === 'ask') setTimeout(() => [...document.querySelectorAll<HTMLElement>('.share-chat-link')].at(-1)?.click(), 700);
    }, 1_500);
    return () => clearTimeout(timer);
  }, [api]);
  useEffect(() => {
    // Not at once: the earlier messages count as read, and are to be there first.
    const timer = setTimeout(() => STATES[state]?.after?.(api), 500);
    return () => {
      clearTimeout(timer);
      dropInputBox('t1');
      setCollabHold('t1', null);
    };
  }, [state, api]);

  return (
    <div className={`terminal-app ${theme === 'light' ? 'light-theme' : ''}`} style={{ ...style, display: 'flex', flexDirection: 'column' }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, padding: 12 }}>
        <select value={state} onChange={(e) => { setState(e.target.value); setHost(make(e.target.value)); }}>
          {Object.keys(STATES).map((name) => <option key={name}>{name}</option>)}
        </select>
        <select value={language} onChange={(e) => setLanguage(e.target.value)}><option>ko</option><option>en</option></select>
        <select value={theme} onChange={(e) => setTheme(e.target.value as keyof typeof THEMES)}><option>dark</option><option>light</option></select>
        <button className="ui-button" onClick={() => setOpen(true)}>Open the dialog</button>
        <button className="ui-button" onClick={() => localStorage.removeItem(SHARE_WARNING_SEEN_KEY)}>Show the warning again</button>
        {(['connected', 'disconnected', 'replaced'] as const).map((kind) => (
          <button
            key={kind}
            className="ui-button"
            onClick={() => {
              const guest = { terminalId: 't1', shareId: 'share-t1', inviteId: 'inv-민수', name: '민수' };
              api.notify(kind === 'disconnected' ? { kind, guest, reason: null } : { kind, guest });
            }}
          >{kind}</button>
        ))}
        {deeds.map(([label, work]) => (
          <button key={label} className="ui-button" disabled={!work} onClick={() => { if (work) work(); }}>{label}</button>
        ))}
        {chat > 0 && <button className="ui-button" onClick={() => setChat(0)}>Close the chat</button>}
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '6px 12px' }}>
        Claude <ShareMark terminalId="t1" language={language} store={store} />
      </div>
      <div style={{ flex: 1, display: 'flex', minHeight: 0 }}>
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0 }}>
          <pre style={{ flex: 1, margin: 0, padding: 12 }}>{'> _'}</pre>
          <CollabBar
            key={state}
            terminalId="t1"
            tabName="Claude"
            cliType="claude"
            language={language}
            store={store}
            onManage={() => setOpen(true)}
            onChat={() => setChat((n) => n + 1)}
          />
        </div>
        {/* As wide as the prompt panel, which holds it in the app, and black like it in every theme. */}
        {chat > 0 && share && (
          <div style={{ width: Number(params.get('width') ?? 300), flex: 'none', boxSizing: 'border-box', background: '#000', overflowY: 'auto', padding: '3px 5px', borderLeft: '1px solid' }}>
            <ChatPanel key={`${state} ${share.shareId}`} share={share} store={store} language={language} focus={chat} />
          </div>
        )}
      </div>
      {open && (
        <ShareDialog
          key={state}
          terminalId="t1"
          tabName="Claude"
          cliType="claude"
          language={language}
          hostName={hostName}
          onHostNameChange={setHostName}
          onClose={() => setOpen(false)}
          installer={{ run: async () => 'opened', openPage: () => {} }}
          store={store}
        />
      )}
    </div>
  );
}

if (params.has('warning')) localStorage.removeItem(SHARE_WARNING_SEEN_KEY);
else if (params.has('dialog')) localStorage.setItem(SHARE_WARNING_SEEN_KEY, '1');
createRoot(document.getElementById('root')!).render(<Preview />);
