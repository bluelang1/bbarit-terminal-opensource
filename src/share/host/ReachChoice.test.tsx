// The three ways to share in the dialog, and the address of the private one.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ writeText: vi.fn(async () => {}) }));
vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({ writeText: h.writeText }));

import { setAgentPresenceHost } from '../../terminal/agentPresence';
import { createFakeShareApi, fakeInvite, fakeShare, LAN, VPN, type FakeOptions } from './fakeShareApi';
import type { SharedTab } from './shareApi';
import { ShareDialog, SHARE_WARNING_SEEN_KEY } from './ShareDialog';
import { createShareStore } from './shareStore';
import { fill, SHARE_STRINGS } from './strings';

setAgentPresenceHost(() => 'running');
const s = SHARE_STRINGS.ko;
const GONE = '10.9.8.7';

async function setup(shares: SharedTab[] = [], options: FakeOptions = {}) {
  const api = createFakeShareApi({ shares }, options);
  const calls = { create: vi.spyOn(api, 'inviteCreate'), resume: vi.spyOn(api, 'resume'), addresses: vi.spyOn(api, 'privateAddresses') };
  render(
    <ShareDialog
      terminalId="t1" tabName="Claude" cliType="claude" language="ko" hostName="" store={createShareStore(api)}
      onClose={() => {}} onHostNameChange={() => {}}
    />,
  );
  await act(async () => {});
  return { api, calls };
}

const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;
const click = (name: string) => act(async () => { fireEvent.click(button(name)); });
const radio = (name: string) => screen.getByRole('radio', { name }) as HTMLInputElement;
const choose = (name: string) => act(async () => { fireEvent.click(radio(name)); });
const addresses = () => screen.getByRole('combobox', { name: s.addressChoice }) as HTMLSelectElement;
const pick = (address: string) => { fireEvent.change(addresses(), { target: { value: address } }); };
const answer = (label: string) => act(async () => { fireEvent.click(within(screen.getByRole('alertdialog')).getByText(label)); });
async function invite(name: string) {
  fireEvent.change(screen.getByLabelText(s.invite), { target: { value: name } });
  await click(s.inviteCreate);
}
const shared = (more: Partial<SharedTab>) => fakeShare({ invites: [fakeInvite('민수')], ...more });
const privately = (more: Partial<SharedTab> = {}) => shared({ reach: 'private', privateAddress: VPN.address, ...more });

beforeEach(() => { localStorage.setItem(SHARE_WARNING_SEEN_KEY, '1'); });
afterEach(cleanup);

describe('the private network', () => {
  it('starts with an internet link, and looks for addresses only when asked to', async () => {
    const { calls } = await setup();
    expect(radio(s.reachTunnel).checked).toBe(true);
    expect(calls.addresses).not.toHaveBeenCalled();
    await choose(s.reachPrivate);
    expect(calls.addresses).toHaveBeenCalledTimes(1);
  });

  it('offers the addresses, the VPN first', async () => {
    const { calls } = await setup();
    await choose(s.reachPrivate);
    expect([...addresses().options].map((o) => o.text)).toEqual(['100.64.0.7 — utun4', '192.168.0.5 — en0']);
    expect(addresses().value).toBe(VPN.address);
    pick(LAN.address);
    await invite('민수');
    expect(calls.create.mock.calls[0][0]).toMatchObject({ reach: 'private', privateAddress: LAN.address });
    expect(screen.getByText('https://192.168.0.5:19996/share/share-t1')).toBeTruthy();
    // From here on it is fixed.
    expect(screen.getAllByRole<HTMLInputElement>('radio').map((r) => [r.checked, r.disabled])).toEqual([[false, true], [true, true], [false, true]]);
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.getByText(fill(s.alreadyPrivate, { address: LAN.address }))).toBeTruthy();
  });

  it('takes a hotspot whose address looks like one of Tailscale for a local network', async () => {
    await setup([], { addresses: [{ address: '100.64.0.9', interface: 'en0', kind: 'lan' }] });
    await choose(s.reachPrivate);
    expect(addresses().value).toBe('100.64.0.9');
    expect(radio(s.protectSelf).checked).toBe(true);
    await choose(s.protectOff);
    expect(screen.getByText(s.lanWarning)).toBeTruthy();
  });

  it('cannot start without an address, until a refresh finds one', async () => {
    const options: FakeOptions = { addresses: [] };
    const { calls } = await setup([], options);
    await choose(s.reachPrivate);
    expect(screen.getByText(s.addressNone)).toBeTruthy();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(button(s.inviteCreate).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(s.invite), { target: { value: '민수' } });
    await act(async () => { fireEvent.submit(screen.getByLabelText(s.invite)); });
    expect(calls.create).not.toHaveBeenCalled();
    options.addresses = [VPN];
    await click(s.addressRefresh);
    expect(addresses().value).toBe(VPN.address);
    expect(button(s.inviteCreate).disabled).toBe(false);
    // The other ways need none.
    options.addresses = [];
    await click(s.addressRefresh);
    await choose(s.reachLocal);
    expect(button(s.inviteCreate).disabled).toBe(false);
  });

  it('says when the addresses cannot be read', async () => {
    const { calls } = await setup();
    calls.addresses.mockRejectedValueOnce(new Error('no'));
    await choose(s.reachPrivate);
    expect(screen.getByRole('alert').textContent).toBe(s.addressFailed);
    expect(button(s.inviteCreate).disabled).toBe(true);
    await click(s.addressRefresh);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(addresses().value).toBe(VPN.address);
  });

  it('never moves to another address by itself when the one it showed is gone', async () => {
    const options: FakeOptions = {};
    const { calls } = await setup([], options);
    await choose(s.reachPrivate);
    expect(addresses().value).toBe(VPN.address);
    options.addresses = [LAN];
    await click(s.addressRefresh);
    expect(addresses().value).toBe('');
    expect(button(s.inviteCreate).disabled).toBe(true);
    expect(calls.create).not.toHaveBeenCalled();
  });
});

describe('a paused share', () => {
  it('whose address is gone wants a new pick', async () => {
    const { calls } = await setup([privately({ state: 'paused', pausedBy: 'addressGone', privateAddress: GONE })]);
    expect(addresses().value).toBe('');
    expect(addresses().selectedOptions[0].text).toBe(fill(s.addressNotNow, { address: GONE }));
    expect(button(s.resume).disabled).toBe(true);
    pick(LAN.address);
    expect(button(s.resume).disabled).toBe(false);
    // The invites made before will work at the new address: only after a yes.
    await click(s.resume);
    const question = screen.getByRole('alertdialog');
    expect(question.textContent).toContain(s.movePrivate);
    expect(question.textContent).toContain(fill(s.movePrivateText, { old: GONE, address: LAN.address }));
    expect(calls.resume).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(within(question).getAllByRole('button')[0]); });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(calls.resume).not.toHaveBeenCalled();
    await click(s.resume);
    await answer(s.movePrivateOk);
    // It was without HTTPS at the VPN's address, which does not count here.
    expect(calls.resume.mock.calls).toEqual([[
      { shareId: 'share-t1', tabName: 'Claude', cliType: 'claude', reach: 'private', privateAddress: LAN.address, privateTls: 'self' },
    ]]);
  });

  it('whose address is there keeps it, although another one comes first', async () => {
    const { calls } = await setup([privately({ state: 'paused', privateAddress: LAN.address })]);
    expect(addresses().value).toBe(LAN.address);
    await click(s.resume);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(calls.resume.mock.calls[0][0]).toMatchObject({ reach: 'private', privateAddress: LAN.address });
  });

  it.each([
    ['local', 'private', s.goPrivate, fill(s.goPrivateText, { address: VPN.address }), s.goPrivateOk],
    ['local', 'tunnel', s.goPublic, s.goPublicText, s.goPublicOk],
    ['private', 'tunnel', s.goPublic, s.goPublicPrivateText, s.goPublicOk],
  ] as const)('asks before it opens wider: %s to %s', async (from, to, title, text, ok) => {
    const { calls } = await setup([from === 'local' ? shared({ reach: from, state: 'paused' }) : privately({ state: 'paused' })]);
    await choose(to === 'tunnel' ? s.reachTunnel : s.reachPrivate);
    await click(s.resume);
    expect(calls.resume).not.toHaveBeenCalled();
    expect(screen.getByRole('alertdialog').textContent).toContain(title);
    expect(screen.getByRole('alertdialog').textContent).toContain(text);
    await answer(ok);
    expect(calls.resume.mock.calls[0][0].reach).toBe(to);
  });

  it.each([
    ['tunnel', 'private'], ['tunnel', 'local'], ['private', 'local'],
  ] as const)('does not ask before a narrower way: %s to %s', async (from, to) => {
    const { calls } = await setup([from === 'tunnel' ? shared({ state: 'paused' }) : privately({ state: 'paused' })]);
    await choose(to === 'local' ? s.reachLocal : s.reachPrivate);
    await click(s.resume);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(calls.resume.mock.calls[0][0].reach).toBe(to);
  });
});

describe('a share that the host pauses', () => {
  const pause = (api: { pause(args: { shareId: string }): Promise<void> }) => act(async () => { await api.pause({ shareId: 'share-t1' }); });

  it.each([
    ['tunnel', shared({}), { reach: 'tunnel' }, s.pausedNewLink],
    ['private', privately({ privateTls: 'self' }), { reach: 'private', privateAddress: VPN.address, privateTls: 'self' }, s.pausedSameLink],
    // The name of the certificate is in the link, and can be changed meanwhile.
    ['own certificate', privately({ privateTls: 'custom' }), { reach: 'private', privateAddress: VPN.address, privateTls: 'custom' }, s.pausedOwnNameLink],
    ['local', shared({ reach: 'local' }), { reach: 'local' }, s.pausedSameLink],
  ] as const)('says whether the link stays, and starts again as it was without a question: %s', async (_, share, way, link) => {
    const { api, calls } = await setup([share], { customTls: { certPath: '/a/cert.pem', keyPath: '/a/key.pem', hostName: 'mac.example.test' } });
    await pause(api);
    expect(screen.getByText(`${s.pausedHostText} ${link}`)).toBeTruthy();
    await click(s.resume);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(calls.resume.mock.calls).toEqual([[{ shareId: 'share-t1', tabName: 'Claude', cliType: 'claude', ...way }]]);
  });

  it('can change its way and its protection from then on, with the usual questions', async () => {
    const { api, calls } = await setup([privately({ privateTls: 'self' })]);
    const disabled = () => [s.reachTunnel, s.reachPrivate, s.reachLocal].map((name) => radio(name).disabled);
    expect(disabled()).toEqual([true, true, true]);
    expect(screen.queryByRole('radio', { name: s.protectOff })).toBeNull();
    await pause(api);
    expect(disabled()).toEqual([false, false, false]);
    expect(screen.queryByText(fill(s.alreadyPrivate, { address: VPN.address }))).toBeNull();
    await choose(s.protectOff);
    await click(s.resume);
    expect(calls.resume).not.toHaveBeenCalled();
    await answer(s.goUnprotectedOk);
    expect(calls.resume.mock.calls[0][0]).toMatchObject({ reach: 'private', privateAddress: VPN.address, privateTls: 'off' });
    await pause(api);
    await choose(s.reachTunnel);
    await click(s.resume);
    expect(calls.resume).toHaveBeenCalledTimes(1);
    await answer(s.goPublicOk);
    expect(calls.resume.mock.calls[1][0].reach).toBe('tunnel');
    expect(disabled()).toEqual([true, true, true]);
  });
});

it('a live private share shows its address, and its link can be copied like any other', async () => {
  await setup([privately()]);
  expect(screen.getByText(s.reachPrivate, { selector: '.share-host-badge' })).toBeTruthy();
  expect(screen.getByText('사설망 주소: 100.64.0.7')).toBeTruthy();
  await click(s.copyLink);
  await click(s.copyBoth);
  const link = 'http://100.64.0.7:19996/share/share-t1';
  expect(h.writeText.mock.calls.flat()).toEqual([link, `${link}#token=tok-of-inv-민수`]);
});

it('a live local share can be opened to the private network, after a question', async () => {
  const { calls } = await setup([shared({ reach: 'local' })]);
  await choose(s.reachPrivate);
  await invite('지영');
  expect(calls.create).not.toHaveBeenCalled();
  await answer(s.goPrivateOk);
  expect(calls.create.mock.calls[0][0]).toMatchObject({ reach: 'private', privateAddress: VPN.address });
  expect(radio(s.reachPrivate).disabled).toBe(true);
});
