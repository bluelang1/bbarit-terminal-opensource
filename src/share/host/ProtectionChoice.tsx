// How a share in the private network is encrypted: not at all, with a certificate the app makes, or
// with one of the host's own. Part of ReachChoice.
import { useId, useState } from 'react';
import { copyText } from './copyText';
import type { PrivateAddress, PrivateTls, SharedTab } from './shareApi';
import { fill, type ShareStrings } from './strings';
import { useBriefly } from './useShareAction';

const COPIED_MS = 2_000;

/**
 * What is picked in the dialog, else what the share has, else what suits the address: a VPN encrypts
 * by itself, a local network does not. That a share was without HTTPS at one address says nothing
 * about another one.
 */
export function protectionToUse(
  picked: PrivateTls | undefined,
  share: Pick<SharedTab, 'privateAddress' | 'privateTls'> | undefined,
  { address, kind }: PrivateAddress,
): PrivateTls {
  if (picked) return picked;
  const had = share?.privateTls;
  if (had && (had !== 'off' || share.privateAddress === address)) return had;
  return kind === 'vpn' ? 'off' : 'self';
}

const nameOf = (tls: PrivateTls, s: ShareStrings) => ({ off: s.protectOff, self: s.protectSelf, custom: s.protectCustom })[tls];

interface ProtectionChoiceProps {
  s: ShareStrings;
  value: PrivateTls;
  /** Of the address chosen. */
  kind: PrivateAddress['kind'];
  disabled: boolean;
  /** The settings of the host's own certificate. */
  ownCertificate: React.ReactNode;
  onPick(value: PrivateTls): void;
}

export function ProtectionChoice({ s, value, kind, disabled, ownCertificate, onPick }: ProtectionChoiceProps) {
  const id = useId();
  const option = (tls: PrivateTls, hint: string) => (
    <label className="share-host-check">
      <input
        type="radio"
        name={id}
        checked={value === tls}
        disabled={disabled}
        aria-label={nameOf(tls, s)}
        aria-describedby={`${id}-${tls}`}
        onChange={() => onPick(tls)}
      />
      <span>{nameOf(tls, s)}<small id={`${id}-${tls}`}>{hint}</small></span>
    </label>
  );
  return (
    <div className="share-host-section share-host-under" role="radiogroup" aria-labelledby={`${id}-label`}>
      <span id={`${id}-label`} className="share-host-label">{s.protection}</span>
      {option('off', s.protectOffHint)}
      {value === 'off' && kind === 'lan' && <p className="share-host-note share-host-warn share-host-under" role="status">{s.lanWarning}</p>}
      {option('self', s.protectSelfHint)}
      {option('custom', s.protectCustomHint)}
      {value === 'custom' && ownCertificate}
    </div>
  );
}

/** Of a live share, which keeps the one it has. */
export function ProtectionNow({ s, tls, fingerprint }: { s: ShareStrings; tls: PrivateTls; fingerprint: string | null }) {
  const [copied, setCopied] = useBriefly<true>(COPIED_MS);
  const [failed, setFailed] = useState(false);
  const copy = async (text: string) => {
    const done = await copyText(text);
    setFailed(!done);
    if (done) setCopied(true);
  };
  return (
    <div className="share-host-section share-host-under">
      <p className="share-host-note">{fill(s.protectionNow, { protection: nameOf(tls, s) })}</p>
      {tls === 'self' && <p className="share-host-note">{s.protectSelfHint}</p>}
      {tls === 'self' && fingerprint && (
        <>
          <dl className="share-host-secret share-host-fingerprint"><dt>{s.fingerprint}</dt><dd>{fingerprint}</dd></dl>
          <div className="share-host-row">
            <p className="share-host-note share-host-grow">{s.fingerprintHint}</p>
            <button type="button" className="ui-button" onClick={() => { void copy(fingerprint); }}>
              {copied ? s.copied : s.fingerprintCopy}
            </button>
          </div>
          {failed && <p className="share-host-note share-host-bad" role="alert">{s.copyFailed}</p>}
        </>
      )}
    </div>
  );
}
