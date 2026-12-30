import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { invoke, tauri } = vi.hoisted(() => ({ invoke: vi.fn(async (..._args: unknown[]) => {}), tauri: { on: true } }));
vi.mock('@tauri-apps/api/core', async (original) => ({
  ...await original<typeof import('@tauri-apps/api/core')>(), invoke, isTauri: () => tauri.on,
}));

import { ChatText } from './ChatText';
import { SHARE_STRINGS } from './strings';

const s = SHARE_STRINGS.ko;
const KEY = 'bbarit-share-link-hosts';
const show = (text: string, sender = '민수') => render(<div className="terminal-app"><ChatText text={text} sender={sender} s={s} /></div>);
const links = () => screen.queryAllByRole('link');
const dialog = () => screen.queryByRole('alertdialog');
const press = (name: string) => act(async () => { fireEvent.click(screen.getByRole('button', { name })); });
const stored = () => JSON.parse(localStorage.getItem(KEY) ?? 'null') as string[] | null;

let windowOpen: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  localStorage.clear();
  invoke.mockReset().mockResolvedValue(undefined);
  windowOpen = vi.spyOn(window, 'open').mockReturnValue(null);
});
afterEach(() => { cleanup(); expect(windowOpen).not.toHaveBeenCalled(); vi.restoreAllMocks(); });

// Another host in each test: what was opened is also known until the app quits.
describe('a link in the chat of the host', () => {
  it('shows the whole address, and has none that the WebView could open by itself', () => {
    const url = `https://a1.example/${'long/'.repeat(60)}`;
    const { container } = show(`보세요 ${url}.`);
    expect(links().map((link) => link.textContent)).toEqual([url]);
    expect([links()[0].hasAttribute('href'), links()[0].hasAttribute('target'), links()[0].tabIndex]).toEqual([false, false, 0]);
    expect(container.textContent).toBe(`보세요 ${url}.`);
    fireEvent(links()[0], new MouseEvent('auxclick', { bubbles: true, button: 1 }));
    expect([dialog(), invoke.mock.calls.length]).toEqual([null, 0]);
  });

  it('asks before the first one to a site, with the address and who sent it, and opens the next at once', async () => {
    show('https://A2.example:8443/x?y=1 https://a2.example:8443/z');
    fireEvent.click(links()[0]);
    expect(invoke).not.toHaveBeenCalled();
    expect(dialog()!.textContent).toContain('https://a2.example:8443/x?y=1');
    expect(dialog()!.querySelector('strong')!.textContent).toBe('a2.example:8443');
    expect(dialog()!.textContent).toContain('보낸 사람: 민수');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: s.cancel }));
    await press(s.cancel);
    expect([dialog(), invoke.mock.calls.length, stored()]).toEqual([null, 0, null]);

    fireEvent.click(links()[0]);
    await press(s.chatLinkOpen);
    expect(invoke.mock.calls).toEqual([['plugin:shell|open', { path: 'https://a2.example:8443/x?y=1' }]]);
    expect(stored()).toEqual(['a2.example:8443']);
    await act(async () => { fireEvent.click(links()[1]); });
    expect([dialog(), invoke.mock.calls.length]).toEqual([null, 2]);
  });

  it('does the same with Enter', async () => {
    show('https://a3.example/');
    // `false`: the key does nothing else, such as press the button that gets the focus.
    expect(fireEvent.keyDown(links()[0], { key: 'Enter' })).toBe(false);
    await press(s.chatLinkOpen);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('shows a look-alike host as what it is, and as what it looks like', () => {
    show('https://xn--80ak6aa92e.example/ https://bücher.example/ https://한국.example/');
    for (const [i, host] of ['xn--80ak6aa92e.example (аррӏе.example)', 'xn--bcher-kva.example (bücher.example)', 'xn--3e0b707e.example (한국.example)'].entries()) {
      fireEvent.click(links()[i]);
      expect(dialog()!.textContent).toContain(`사이트: ${host}`);
      fireEvent.click(screen.getByRole('button', { name: s.cancel }));
    }
  });

  it('keeps 200 sites, and works with a store that is broken or full', async () => {
    localStorage.setItem(KEY, JSON.stringify(Array.from({ length: 200 }, (_, i) => `h${i}.example`)));
    show('https://a5.example/ https://a6.example/ https://h1.example/');
    fireEvent.click(links()[0]);
    await press(s.chatLinkOpen);
    expect([stored()!.length, stored()![0], stored()!.at(-1)]).toEqual([200, 'h1.example', 'a5.example']);
    localStorage.setItem(KEY, '{broken');
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('full'); });
    fireEvent.click(links()[1]);
    await press(s.chatLinkOpen);
    await act(async () => { fireEvent.click(links()[1]); });
    expect([dialog(), invoke.mock.calls.length]).toEqual([null, 3]);
  });

  it('says when it could not be opened, and asks again', async () => {
    invoke.mockRejectedValue('not allowed');
    show('https://a7.example/');
    fireEvent.click(links()[0]);
    await press(s.chatLinkOpen);
    expect(screen.getByRole('alert').textContent).toBe(s.chatLinkFailed);
    fireEvent.click(links()[0]);
    expect(dialog()).not.toBeNull();
  });
});
