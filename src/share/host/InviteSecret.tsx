// The link and the token of an invite, personal or common: as text right after it was made, and as
// buttons that copy them. The token is asked for each time it is copied and not kept here.
import { useEffect, useState } from 'react';
import { copyText } from './copyText';
import { linkWithToken, type ShareSecret } from './shareApi';
import type { ShareStrings } from './strings';
import { useBriefly } from './useShareAction';

const COPIED_MS = 2_000;

export interface InviteSecretProps {
  s: ShareStrings;
  /** Whose invite it is, for the group of buttons. */
  label: string;
  /** null while the share has no working address. */
  link: string | null;
  /** Shown as text for the invite that was just made; any other is asked for when it is copied. */
  token: string | null;
  /** null: nobody has the token any more but the guests. The same function while the invite is the same. */
  ask(): Promise<ShareSecret | null>;
  goneText: string;
}

export function InviteSecret({ s, label, link, token, ask, goneText }: InviteSecretProps) {
  const [copied, setCopied] = useBriefly<'link' | 'token' | 'both'>(COPIED_MS);
  const [copyFailed, setCopyFailed] = useState(false);

  // Is its token still there? Only the answer is kept: the token is asked for again when copied.
  const [isGone, setGone] = useState(false);
  const secretGone = isGone && !token;
  useEffect(() => {
    if (token) return;
    let left = false;
    // Without an answer the buttons stay, and copying says what is wrong.
    ask().then((secret) => { if (!left) setGone(!secret); }).catch(() => {});
    return () => { left = true; };
  }, [ask, token]);

  const copy = async (what: 'link' | 'token' | 'both') => {
    setCopyFailed(false);
    let text = link ?? '';
    if (what !== 'link') {
      let secret = token;
      if (!secret) {
        try {
          const answer = await ask();
          if (!answer) { setGone(true); return; }
          secret = answer.token;
        } catch { setCopyFailed(true); return; }
      }
      text = what === 'token' ? secret : linkWithToken(text, secret);
    }
    if (await copyText(text)) setCopied(what); else setCopyFailed(true);
  };
  const button = (what: 'link' | 'token' | 'both', text: string) => (
    <button
      type="button"
      className="ui-button"
      disabled={what !== 'token' && !link}
      onClick={() => { void copy(what); }}
    >
      {copied === what ? s.copied : text}
    </button>
  );

  return (
    <>
      {token && (
        <dl className="share-host-secret">
          {link && <><dt>{s.link}</dt><dd>{link}</dd></>}
          <dt>{s.token}</dt><dd>{token}</dd>
        </dl>
      )}
      <div className="share-host-row share-host-copy" role="group" aria-label={label}>
        {button('link', s.copyLink)}
        {!secretGone && button('token', s.copyToken)}
        {!secretGone && button('both', s.copyBoth)}
      </div>
      {secretGone && <p className="share-host-note">{goneText}</p>}
      {copyFailed && <p className="share-host-note share-host-bad" role="alert">{s.copyFailed}</p>}
    </>
  );
}
