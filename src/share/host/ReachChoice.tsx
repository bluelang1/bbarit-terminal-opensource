// Who can open the link of a share: anybody with an internet link, a private network, or nobody but
// this computer. Part of the ShareDialog.
import { useEffect, useId, useState } from 'react';
import { ProtectionChoice, ProtectionNow } from './ProtectionChoice';
import type { PrivateAddress, PrivateTls, Reach, ShareApi, ShareWay } from './shareApi';
import { fill, type ShareStrings } from './strings';

export interface PrivateAddresses {
  /** null: no answer yet. */
  found: PrivateAddress[] | null;
  failed: boolean;
  busy: boolean;
  refresh(): void;
}

/** Asks each time `wanted` becomes true. */
export function usePrivateAddresses(api: ShareApi, wanted: boolean): PrivateAddresses {
  const [answer, setAnswer] = useState<Pick<PrivateAddresses, 'found' | 'failed'>>({ found: null, failed: false });
  const [busy, setBusy] = useState(false);
  const [round, setRound] = useState(0);
  useEffect(() => {
    if (!wanted) return;
    let left = false;
    const done = (next: Pick<PrivateAddresses, 'found' | 'failed'>) => {
      if (left) return;
      setAnswer(next);
      setBusy(false);
    };
    setBusy(true);
    api.privateAddresses().then((found) => done({ found, failed: false }), () => done({ found: null, failed: true }));
    return () => { left = true; };
  }, [api, wanted, round]);
  return { ...answer, busy, refresh: () => setRound((n) => n + 1) };
}

/**
 * The address a private share would open at. One that was chosen or that the share has is never
 * replaced by another: without it there is none until the host picks one.
 */
export function addressToUse(chosen: string | null, { found }: PrivateAddresses): string | null {
  if (!found) return null;
  if (chosen) return found.some((a) => a.address === chosen) ? chosen : null;
  return found[0]?.address ?? null;
}

export interface ReachChoiceProps {
  s: ShareStrings;
  way: ShareWay;
  /** The share is live and open to others: shown, but not to be changed. */
  fixed: boolean;
  disabled: boolean;
  addresses: PrivateAddresses;
  /** The address chosen before, which this computer may not have now. */
  chosen: string | null;
  /** The protection picked by hand, which goes along to another address. `way` has the one in use. */
  picked?: PrivateTls;
  /** Of the certificate that guests of the live share see. */
  fingerprint: string | null;
  /** What the internet link still needs on this computer. */
  tunnelNeeds?: React.ReactNode;
  /** The internet link option, which takes the focus when `tunnelNeeds` goes. */
  tunnelRef?: React.Ref<HTMLInputElement>;
  /** The settings of the host's own certificate. */
  ownCertificate?: React.ReactNode;
  onChange(way: ShareWay): void;
}

export function ReachChoice({
  s, way, fixed, disabled, addresses, chosen, picked, fingerprint, tunnelNeeds, tunnelRef, ownCertificate, onChange,
}: ReachChoiceProps) {
  const id = useId();
  const isPrivate = way.reach === 'private';
  /** None while the host has to pick one. */
  const at = addresses.found?.find((a) => a.address === way.privateAddress);
  const inPrivate = (privateAddress: string, privateTls?: PrivateTls) =>
    onChange({ reach: 'private', privateAddress, ...(privateTls ? { privateTls } : {}) });
  const option = (reach: Reach, label: string, hint: string) => (
    <label className="share-host-check">
      <input
        ref={reach === 'tunnel' ? tunnelRef : undefined}
        type="radio"
        name={id}
        checked={way.reach === reach}
        disabled={fixed || disabled}
        aria-label={label}
        aria-describedby={`${id}-${reach}`}
        onChange={() => onChange({ reach })}
      />
      <span>{label}<small id={`${id}-${reach}`}>{hint}</small></span>
    </label>
  );
  return (
    <>
      <div className="share-host-section" role="radiogroup" aria-labelledby={`${id}-label`}>
        <span id={`${id}-label`} className="share-host-label">{s.reach}</span>
        {option('tunnel', s.reachTunnel, s.reachTunnelHint)}
        {/* Each right under its own option, so it reads as that option's setting. */}
        {way.reach === 'tunnel' && !fixed && tunnelNeeds}
        {option('private', s.reachPrivate, s.reachPrivateHint)}
        {isPrivate && !fixed && (
          <AddressChoice s={s} addresses={addresses} chosen={chosen} disabled={disabled} onPick={(address) => inPrivate(address, picked)} />
        )}
        {isPrivate && !fixed && at && way.privateTls && (
          <ProtectionChoice
            s={s}
            value={way.privateTls}
            kind={at.kind}
            disabled={disabled}
            ownCertificate={ownCertificate}
            onPick={(tls) => inPrivate(at.address, tls)}
          />
        )}
        {isPrivate && fixed && way.privateTls && <ProtectionNow s={s} tls={way.privateTls} fingerprint={fingerprint} />}
        {option('local', s.reachLocal, s.reachLocalHint)}
      </div>
      {fixed && (
        <p className="share-host-note">
          {way.reach === 'tunnel' ? s.alreadyPublic : fill(s.alreadyPrivate, { address: way.privateAddress ?? '' })}
        </p>
      )}
    </>
  );
}

interface AddressChoiceProps extends Pick<ReachChoiceProps, 's' | 'addresses' | 'chosen' | 'disabled'> {
  onPick(address: string): void;
}

function AddressChoice({ s, addresses, chosen, disabled, onPick }: AddressChoiceProps) {
  const id = useId();
  const { found, failed, busy, refresh } = addresses;
  const address = addressToUse(chosen, addresses);
  return (
    <div className="share-host-section share-host-address">
      {!!found?.length && <label className="share-host-label" htmlFor={id}>{s.addressChoice}</label>}
      <div className="share-host-row">
        {found?.length ? (
          <select id={id} className="share-host-select" value={address ?? ''} disabled={disabled} onChange={(e) => onPick(e.target.value)}>
            {!address && <option value="" disabled>{fill(s.addressNotNow, { address: chosen ?? '' })}</option>}
            {found.map((a) => <option key={a.address} value={a.address}>{`${a.address} — ${a.interface}`}</option>)}
          </select>
        ) : (
          <p className={`share-host-note share-host-grow ${failed ? 'share-host-bad' : found ? 'share-host-warn' : ''}`} role={failed ? 'alert' : 'status'}>
            {failed ? s.addressFailed : found ? s.addressNone : s.addressLoading}
          </p>
        )}
        {/* Not disabled while it works, which would take the focus away. */}
        <button
          type="button"
          className="ui-button"
          onClick={() => {
            // What is shown as chosen stays chosen, also when the new list does not have it.
            if (address) onPick(address);
            refresh();
          }}
        >
          {busy ? s.working : s.addressRefresh}
        </button>
      </div>
    </div>
  );
}
