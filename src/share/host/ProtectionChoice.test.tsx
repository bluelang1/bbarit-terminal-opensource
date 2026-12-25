// HTTPS for a share in the private network: the three choices in the dialog, and that the one in use
// goes along with every start.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ writeText: vi.fn(async () => {}), open: vi.fn<(options: unknown) => Promise<string | null>>() }));
vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({ writeText: h.writeText }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: h.open }));

import { setAgentPresenceHost } from '../../terminal/agentPresence';
import { CollabBar } from './CollabBar';
import { CERT_ENDS, createFakeShareApi, fakeInvite, fakeShare, FINGERPRINT, LAN, VPN, type FakeOptions } from './fakeShareApi';
import type { CustomTls, PrivateTls, SharedTab } from './shareApi';
import { ShareDialog, SHARE_WARNING_SEEN_KEY } from './ShareDialog';
import { createShareStore } from './shareStore';
import { fill, SHARE_STRINGS } from './strings';

setAgentPresenceHost(() => 'running');
const s = SHARE_STRINGS.ko;
const VPN2 = { address: '10.8.0.2', interface: 'utun5', kind: 'vpn' } as const;
const OWN: CustomTls = { certPath: '/certs/cert.pem', keyPath: '/certs/key.pem', hostName: 'mac.example.test' };

async function setup(shares: SharedTab[] = [], options: FakeOptions = {}) {
  const api = createFakeShareApi({ shares }, options);
  const calls = {
    create: vi.spyOn(api, 'inviteCreate'), resume: vi.spyOn(api, 'resume'), setTls: vi.spyOn(api, 'setCustomTls'), clearTls: vi.spyOn(api, 'clearCustomTls'),
  };
  const store = createShareStore(api);
  render(
    <ShareDialog
      terminalId="t1" tabName="Claude" cliType="claude" language="ko" hostName="" store={store}
      onClose={() => {}} onHostNameChange={() => {}}
    />,
  );
  await act(async () => {});
  return { api, calls, store };
}

const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;
const click = (name: string) => act(async () => { fireEvent.click(button(name)); });
const radio = (name: string) => screen.getByRole('radio', { name }) as HTMLInputElement;
const choose = (name: string) => act(async () => { fireEvent.click(radio(name)); });
const pick = (address: string) => { fireEvent.change(screen.getByRole('combobox', { name: s.addressChoice }), { target: { value: address } }); };
const question = () => screen.queryByRole('alertdialog');
const answer = (label: string) => act(async () => { fireEvent.click(within(question()!).getByText(label)); });
async function invite(name: string) {
  fireEvent.change(screen.getByLabelText(s.invite), { target: { value: name } });
  await click(s.inviteCreate);
}
const field = (label: string) => screen.getByLabelText(label) as HTMLInputElement;
const type = (label: string, value: string) => { fireEvent.change(field(label), { target: { value } }); };
const privately = (privateTls: PrivateTls, more: Partial<SharedTab> = {}) =>
  fakeShare({ invites: [fakeInvite('민수')], reach: 'private', privateAddress: VPN.address, privateTls, ...more });
const validUntil = fill(s.certFine, { date: new Intl.DateTimeFormat('ko', { dateStyle: 'long' }).format(CERT_ENDS) });

beforeEach(() => {
  localStorage.setItem(SHARE_WARNING_SEEN_KEY, '1');
  h.writeText.mockClear();
  h.open.mockReset();
});
afterEach(cleanup);

describe('the choice', () => {
  it('is off for a VPN and on for a local network until the host picks one', async () => {
    const { calls } = await setup();
    expect(screen.queryByRole('radio', { name: s.protectOff })).toBeNull();
    await choose(s.reachPrivate);
    expect(radio(s.protectOff).checked).toBe(true);
    pick(LAN.address);
    expect(radio(s.protectSelf).checked).toBe(true);
    pick(VPN.address);
    expect(radio(s.protectOff).checked).toBe(true);
    // From here on it is the host's own, at every address.
    await choose(s.protectSelf);
    pick(LAN.address);
    await choose(s.protectCustom);
    pick(VPN.address);
    expect(radio(s.protectCustom).checked).toBe(true);
    await choose(s.protectSelf);
    await click(s.addressRefresh);
    await invite('민수');
    expect(calls.create.mock.calls[0][0]).toMatchObject({ reach: 'private', privateAddress: VPN.address, privateTls: 'self' });
    expect(screen.getByText('https://100.64.0.7:19996/share/share-t1')).toBeTruthy();
  });

  it('goes away with the private network, and is not sent with another way', async () => {
    const { calls } = await setup();
    await choose(s.reachPrivate);
    await choose(s.protectSelf);
    await choose(s.reachLocal);
    expect(screen.queryByRole('radio', { name: s.protectSelf })).toBeNull();
    await invite('민수');
    expect(calls.create.mock.calls[0][0]).not.toHaveProperty('privateTls');
  });

  it('warns only about a local network without HTTPS', async () => {
    await setup();
    await choose(s.reachPrivate);
    const warned = () => !!screen.queryByText(s.lanWarning);
    expect(warned()).toBe(false);
    pick(LAN.address);
    expect(warned()).toBe(false);
    await choose(s.protectOff);
    expect(warned()).toBe(true);
    await choose(s.protectCustom);
    expect(warned()).toBe(false);
  });
});

describe('a paused share', () => {
  it.each(['off', 'self', 'custom'] as const)('starts again as it was: %s', async (privateTls) => {
    const { calls } = await setup([privately(privateTls, { state: 'paused' })], { customTls: OWN });
    await click(s.resume);
    expect(question()).toBeNull();
    expect(calls.resume.mock.calls[0][0]).toMatchObject({ reach: 'private', privateAddress: VPN.address, privateTls });
  });

  it.each(['self', 'custom'] as const)('keeps HTTPS at another address, whatever suits that one: %s', async (privateTls) => {
    const { calls } = await setup([privately(privateTls, { state: 'paused' })], { addresses: [VPN, VPN2], customTls: OWN });
    pick(VPN2.address);
    await click(s.resume);
    expect(question()!.textContent).not.toContain(s.goUnprotectedText);
    // The link has the address in it, or the name of the host's own certificate.
    const [said, not] = privateTls === 'custom' ? [s.movePrivateOwnNameText, s.movePrivateText] : [s.movePrivateText, s.movePrivateOwnNameText];
    const at = { old: VPN.address, address: VPN2.address };
    expect(question()!.textContent).toContain(fill(said, at));
    expect(question()!.textContent).not.toContain(fill(not, at));
    await answer(s.movePrivateOk);
    expect(calls.resume.mock.calls[0][0]).toMatchObject({ privateAddress: VPN2.address, privateTls });
  });

  it('says that the link is a new one when its own certificate gives way to the one of the app', async () => {
    const { calls } = await setup([privately('custom', { state: 'paused' })], { addresses: [VPN, VPN2], customTls: OWN });
    pick(VPN2.address);
    await choose(s.protectSelf);
    await click(s.resume);
    expect(question()!.textContent).toContain(fill(s.movePrivateText, { old: VPN.address, address: VPN2.address }));
    await answer(s.movePrivateOk);
    expect(calls.resume.mock.calls[0][0]).toMatchObject({ privateAddress: VPN2.address, privateTls: 'self' });
  });

  it('asks before it goes on without HTTPS', async () => {
    const { calls } = await setup([privately('self', { state: 'paused' })]);
    await choose(s.protectOff);
    await click(s.resume);
    expect(question()!.textContent).toContain(s.goUnprotected);
    expect(question()!.textContent).toContain(s.goUnprotectedText);
    await answer(s.cancel);
    expect(calls.resume).not.toHaveBeenCalled();
    await click(s.resume);
    await answer(s.goUnprotectedOk);
    expect(calls.resume.mock.calls[0][0]).toMatchObject({ privateAddress: VPN.address, privateTls: 'off' });
  });

  it('asks once about another address without HTTPS, and says both', async () => {
    const { calls } = await setup([privately('custom', { state: 'paused' })]);
    pick(LAN.address);
    await choose(s.protectOff);
    await click(s.resume);
    expect(question()!.textContent).toContain(fill(s.movePrivateText, { old: VPN.address, address: LAN.address }));
    expect(question()!.textContent).toContain(s.goUnprotectedText);
    await answer(s.movePrivateOk);
    expect(calls.resume.mock.calls[0][0]).toMatchObject({ privateAddress: LAN.address, privateTls: 'off' });
  });

  it('does not ask before it gets HTTPS', async () => {
    const { calls } = await setup([privately('off', { state: 'paused' })]);
    await choose(s.protectSelf);
    await click(s.resume);
    expect(question()).toBeNull();
    expect(calls.resume.mock.calls[0][0].privateTls).toBe('self');
  });

  it('says that another tab is in the way at the same address, in the dialog and in the bar', async () => {
    const other = privately('off', { terminalId: 't2', shareId: 'share-t2' });
    const { store } = await setup([privately('self', { state: 'paused' }), other]);
    await click(s.resume);
    expect(screen.getByRole('alert').textContent).toBe(s.errorAddressOtherWay);
    cleanup();
    render(<CollabBar terminalId="t1" tabName="Claude" cliType="claude" language="ko" onManage={() => {}} store={store} />);
    await act(async () => {});
    await click(s.resume);
    expect(screen.getByText(s.errorAddressOtherWay)).toBeTruthy();
  });
});

describe('a live share', () => {
  it('keeps its protection for another invite, and shows the fingerprint', async () => {
    const { calls } = await setup([privately('self')]);
    expect(screen.queryByRole('radio', { name: s.protectSelf })).toBeNull();
    expect(screen.getByText(fill(s.protectionNow, { protection: s.protectSelf }))).toBeTruthy();
    expect(screen.getByText(FINGERPRINT)).toBeTruthy();
    expect(screen.getByText(s.fingerprintHint)).toBeTruthy();
    await click(s.fingerprintCopy);
    expect(h.writeText.mock.calls).toEqual([[FINGERPRINT]]);
    await invite('지영');
    expect(calls.create.mock.calls[0][0]).toMatchObject({ privateAddress: VPN.address, privateTls: 'self' });
  });

  it.each([['off', s.protectOff], ['custom', s.protectCustom]] as const)('has no fingerprint to compare: %s', async (tls, name) => {
    await setup([privately(tls)], { customTls: OWN });
    expect(screen.getByText(fill(s.protectionNow, { protection: name }))).toBeTruthy();
    expect(screen.queryByText(s.fingerprint)).toBeNull();
  });
});

describe('the own certificate', () => {
  const open = async (options: FakeOptions = {}) => {
    const all = await setup([], options);
    await choose(s.reachPrivate);
    await choose(s.protectCustom);
    return all;
  };

  it('is saved with paths that were chosen or typed, and used for the link', async () => {
    const { calls } = await open();
    expect(screen.getByText(fill(s.certHelp, { address: VPN.address }))).toBeTruthy();
    h.open.mockResolvedValueOnce(OWN.certPath);
    await click(`${s.certFile}: ${s.pickFile}`);
    expect(field(s.certFile).value).toBe(OWN.certPath);
    // Closed without a choice.
    h.open.mockResolvedValueOnce(null);
    await click(`${s.keyFile}: ${s.pickFile}`);
    expect(field(s.keyFile).value).toBe('');
    type(s.keyFile, OWN.keyPath);
    type(s.certHostName, 'Mac.Example.test');
    expect(screen.getByText(s.certUnsaved)).toBeTruthy();
    // Enter in a field sends its form, and that is not the one that makes an invite.
    expect(field(s.certHostName).form!.contains(field(s.invite))).toBe(false);
    expect(field(s.invite).form!.contains(field(s.certHostName))).toBe(false);
    await act(async () => { fireEvent.submit(field(s.certHostName).form!); });
    expect(calls.setTls.mock.calls).toEqual([[{ ...OWN, hostName: 'Mac.Example.test' }]]);
    expect(calls.create).not.toHaveBeenCalled();
    expect(screen.getByText(validUntil)).toBeTruthy();
    expect(screen.queryByText(s.certUnsaved)).toBeNull();
    expect(field(s.certHostName).value).toBe(OWN.hostName);
    await invite('민수');
    expect(screen.getByText('https://mac.example.test:19996/share/share-t1')).toBeTruthy();
  });

  it('says why it cannot be used, and keeps what was typed', async () => {
    const options: FakeOptions = { tlsFails: 'tlsKeyMismatch' };
    await open(options);
    type(s.certFile, OWN.certPath);
    await click(s.certSave);
    expect(screen.getByRole('alert').textContent).toBe(s.errorTlsKeyMismatch);
    expect(field(s.certFile).value).toBe(OWN.certPath);
    expect(screen.queryByRole('button', { name: s.certClear })).toBeNull();
    // The answer was about what is not there any more.
    type(s.certFile, '/certs/other.pem');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('comes with the saved values, and says at once when they do not work any more', async () => {
    await open({ customTls: OWN });
    expect([s.certFile, s.keyFile, s.certHostName].map((label) => field(label).value)).toEqual([OWN.certPath, OWN.keyPath, OWN.hostName]);
    expect(screen.getByText(validUntil)).toBeTruthy();
    cleanup();
    await open({ customTls: OWN, tlsFails: 'tlsExpired' });
    expect(screen.getByRole('alert').textContent).toBe(s.errorTlsExpired);
  });

  it('can be cleared', async () => {
    const { calls } = await open({ customTls: OWN });
    await click(s.certClear);
    expect(calls.clearTls).toHaveBeenCalledTimes(1);
    expect(field(s.certFile).value).toBe('');
    expect(document.activeElement).toBe(field(s.certFile));
    expect(screen.getByText(s.certCleared)).toBeTruthy();
    expect(screen.queryByRole('button', { name: s.certClear })).toBeNull();
  });

  it('can be chosen without being set: starting says what is missing until it is saved', async () => {
    await open();
    await invite('민수');
    expect(screen.getByRole('alert').textContent).toBe(s.errorTlsNotSet);
    type(s.certFile, OWN.certPath);
    type(s.keyFile, OWN.keyPath);
    type(s.certHostName, OWN.hostName);
    await click(s.certSave);
    expect(screen.queryByRole('alert')).toBeNull();
    await click(s.inviteCreate);
    expect(screen.getByText('https://mac.example.test:19996/share/share-t1')).toBeTruthy();
  });

  it('says so when no window for choosing a file opens', async () => {
    await open();
    h.open.mockRejectedValueOnce(new Error('no'));
    await click(`${s.certFile}: ${s.pickFile}`);
    expect(screen.getByRole('alert').textContent).toBe(s.pickFileFailed);
  });
});
