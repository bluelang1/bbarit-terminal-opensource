// Development only (share-host-dev.html): the bar, the tab mark and the dialog in every state, on
// a made-up share server. The page is not an input of any build. To look at it:
//   npx vite --config vite.share.config.ts   then http://127.0.0.1:5176/share-host-dev.html
// ?state=<a key of STATES>  ?dialog=1 opens the dialog  ?lang=ko|en  ?theme=dark|light  ?warning=1
import { useEffect, useState, type CSSProperties } from 'react';
import { createRoot } from 'react-dom/client';
import '../../index.css';
import '../../App.css';
import { CollabBar } from './CollabBar';
import { createFakeShareApi, fakeInvite, fakeShare, VPN, type FakeOptions } from './fakeShareApi';
import type { ShareHostView } from './shareApi';
import { SHARE_WARNING_SEEN_KEY, ShareDialog } from './ShareDialog';
import { ShareMark } from './ShareMark';
import { createShareStore } from './shareStore';
import { setAgentPresenceHost, type AgentPresence } from '../../terminal/agentPresence';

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

const STATES: Record<string, FakeOptions & { view?: Partial<ShareHostView> }> = {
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
};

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
  const make = (name: string) => {
    const { view, ...options } = STATES[name] ?? {};
    const api = createFakeShareApi(view, { ...options, delayMs: 1_000 });
    return { api, store: createShareStore(api) };
  };
  const [{ api, store }, setHost] = useState(() => make(state));
  const { bg, text, accent } = THEMES[theme];
  const style = { '--bg-color': bg, '--text-color': text, '--accent-color': accent, height: '100vh', background: bg, color: text } as CSSProperties;

  useEffect(() => { document.body.style.margin = '0'; }, []);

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
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '6px 12px' }}>
        Claude <ShareMark terminalId="t1" language={language} store={store} />
      </div>
      <pre style={{ flex: 1, margin: 0, padding: 12 }}>{'> _'}</pre>
      <CollabBar terminalId="t1" tabName="Claude" cliType="claude" language={language} store={store} onManage={() => setOpen(true)} />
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
