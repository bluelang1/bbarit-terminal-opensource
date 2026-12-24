// Development only (share-dev.html): the guest view with made-up output, no server needed.
// ?state=token|refused|revoked|connecting|waiting|reconnecting|ended|replaced|closing|slow|busy  ?lang=ko|en

import { createRoot } from 'react-dom/client';
import './page.css';
import fixture from '../protocolFixture.json';
import { parseServerMsg } from '../protocol';
import { GuestShareView } from './GuestShareView';
import { GUEST_STRINGS, guestLanguage } from './strings';
import { WEB_GUEST_THEME } from './theme';
import type { ShareListener, ShareState, ShareTransport } from './transport';

const params = new URLSearchParams(window.location.search);

function wantedState(name: string | null): ShareState {
  switch (name) {
    case 'token': return { phase: 'token' };
    case 'refused': case 'revoked': return { phase: 'token', reason: name };
    case 'connecting': case 'waiting': case 'reconnecting': return { phase: name };
    case 'ended': case 'replaced': case 'closing': case 'slow': case 'busy': return { phase: 'ended', reason: name };
    default: return { phase: 'live' };
  }
}

function fakeTransport(): ShareTransport {
  let listener: ShareListener | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;
  const send = (value: unknown) => {
    const msg = parseServerMsg(JSON.stringify(value));
    if (msg && msg.t !== 'end') listener?.onMessage(msg);
  };
  const live = () => {
    listener?.onState({ phase: 'live' });
    const { hello, snapshot, status, history } = fixture.server;
    send(hello);
    const box = `┌${'─'.repeat(snapshot.cols - 2)}┐\r\n│ 한글 폭 확인 ABC\u001b[${snapshot.cols}G│\r\n└${'─'.repeat(snapshot.cols - 2)}┘\r\n`;
    send({ ...snapshot, decset: [], data: `${box}\u001b[32mgreen\u001b[0m \u001b[38;2;255;120;0mtruecolor\u001b[0m\r\n` });
    send(history);
    const states = ['working', 'blocked', 'done', 'idle'];
    let n = 0;
    timer = setInterval(() => {
      send({ t: 'out', data: `line ${++n}\r\n` });
      if (n % 5 === 0) send({ ...status, status: { state: states[(n / 5) % states.length] } });
      if (n === 12) send({ t: 'size', cols: 80, rows: 24 });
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
    reconnect: live,
  };
}

createRoot(document.getElementById('root')!).render(
  <GuestShareView
    transport={fakeTransport()}
    strings={GUEST_STRINGS[guestLanguage(params.get('lang') ?? navigator.language)]}
    theme={WEB_GUEST_THEME}
  />,
);
