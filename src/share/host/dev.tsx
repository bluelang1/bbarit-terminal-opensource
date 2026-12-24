// Development only (share-host-dev.html): the bar, the tab mark and the dialog in every state, on
// a made-up share server. The page is not an input of any build. To look at it:
//   npx vite --config vite.share.config.ts   then http://127.0.0.1:5176/share-host-dev.html
// ?state=<a key of STATES>  ?dialog=1 opens the dialog  ?lang=ko|en  ?theme=dark|light  ?warning=1
import { useEffect, useState, type CSSProperties } from 'react';
import { createRoot } from 'react-dom/client';
import '../../index.css';
import '../../App.css';
import { CollabBar } from './CollabBar';
import { createFakeShareApi, fakeInvite, fakeShare } from './fakeShareApi';
import type { ShareStateView } from './shareApi';
import { SHARE_WARNING_SEEN_KEY, ShareDialog } from './ShareDialog';
import { ShareMark } from './ShareMark';
import { createShareStore } from './shareStore';

const guests = [
  fakeInvite('민수', { connected: true, createdAt: 3 }),
  fakeInvite('지영', { createdAt: 2 }),
  fakeInvite('철수', { revoked: true, createdAt: 1 }),
];
const afterRestart = guests.map((g) => ({ ...g, connected: false, secretAvailable: false }));
const stopped = { tunnel: 'off', linkBase: null, invites: afterRestart } as const;

const STATES: Record<string, { shares: ShareStateView[]; cloudflared?: boolean }> = {
  'not shared': { shares: [] },
  'cloudflared missing': { shares: [], cloudflared: false },
  'live, tunnel': { shares: [fakeShare({ invites: guests })] },
  'live, getting an address': { shares: [fakeShare({ invites: guests, tunnel: 'starting', linkBase: null })] },
  'live, this computer only': { shares: [fakeShare({ invites: guests, tunnel: 'off', linkBase: 'http://127.0.0.1:19996' })] },
  'live, invites from before a restart': { shares: [fakeShare({ invites: afterRestart })] },
  'paused after a restart': { shares: [fakeShare({ ...stopped, state: 'paused' })] },
  'tunnel lost': { shares: [fakeShare({ ...stopped, invites: guests, state: 'lost', tunnel: 'lost' })] },
  'not saved': { shares: [fakeShare({ invites: guests, unsaved: true })] },
  'many invites': {
    shares: [fakeShare({
      invites: Array.from({ length: 20 }, (_, i) =>
        fakeInvite(i === 7 ? '이름이 아주 긴 손님 '.repeat(5) : `손님 ${i + 1}`, { connected: i % 3 === 0, createdAt: i })),
    })],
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
    const { shares, cloudflared = true } = STATES[name] ?? STATES['not shared'];
    const api = createFakeShareApi(shares, { cloudflared, delayMs: 1_000 });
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
        {(['connected', 'disconnected', 'replaced', 'tunnel-lost'] as const).map((kind) => (
          <button key={kind} className="ui-button" onClick={() => api.notify({ kind, terminalId: 't1', name: '민수' })}>{kind}</button>
        ))}
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '6px 12px' }}>
        Claude <ShareMark terminalId="t1" language={language} store={store} />
      </div>
      <pre style={{ flex: 1, margin: 0, padding: 12 }}>{'> _'}</pre>
      <CollabBar terminalId="t1" language={language} store={store} onManage={() => setOpen(true)} />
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
          store={store}
        />
      )}
    </div>
  );
}

if (params.has('warning')) localStorage.removeItem(SHARE_WARNING_SEEN_KEY);
else if (params.has('dialog')) localStorage.setItem(SHARE_WARNING_SEEN_KEY, '1');
createRoot(document.getElementById('root')!).render(<Preview />);
