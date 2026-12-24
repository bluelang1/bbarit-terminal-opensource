// "Share this tab": invite people to watch one terminal, and end that again. View only.
// Tokens are in this component's state while it is open, and nowhere else in the window.
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { X } from 'lucide-react';
import { useDialogFocus } from '../../a11y/dialogFocus';
import { copyText } from './copyText';
import { cleanName, guestNameProblem, NAME_MAX, nameLength } from './guestName';
import { linkWithToken, shareLink, type ShareApi, type ShareInviteView, type ShareStateView } from './shareApi';
import { needsReconnect, shareStore, useShareForTerminal, type ShareStore } from './shareStore';
import { ShareConfirm } from './ShareConfirm';
import { fill, useShareStrings, type ShareStringKey, type ShareStrings } from './strings';
import { useBriefly, useShareAction, type ShareProblem } from './useShareAction';
import './share-host.css';

/** localStorage, like the other notices that are shown once per installed app. */
export const SHARE_WARNING_SEEN_KEY = 'bbarit-share-warning-seen';
const COPIED_MS = 2_000;
const CLOUDFLARED_DOWNLOADS = 'https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/';

function warningSeen(): boolean {
  try { return localStorage.getItem(SHARE_WARNING_SEEN_KEY) === '1'; } catch { return false; }
}

function markWarningSeen(): void {
  try { localStorage.setItem(SHARE_WARNING_SEEN_KEY, '1'); } catch { /* shown again next time */ }
}

export interface ShareDialogProps {
  terminalId: string;
  tabName: string;
  /** `claude`, `codex` …; the Rust side refuses a plain shell. */
  cliType: string;
  /** The app's language setting. */
  language: string;
  /** The saved display name; empty until the user has set one. */
  hostName: string;
  /** To save it. The dialog itself tells the Rust side. */
  onHostNameChange(name: string): void;
  onClose(): void;
  store?: ShareStore;
}

export function ShareDialog(props: ShareDialogProps) {
  const { tabName, language, onClose } = props;
  const s = useShareStrings(language);
  const [warned, setWarned] = useState(warningSeen);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const guestNameRef = useRef<HTMLInputElement | null>(null);
  const beforeConfirm = useRef<Element | null>(null);
  const id = useId();

  const close = () => {
    // Escape does not leave the field first, which is what saves a name that was being typed.
    if (document.activeElement instanceof HTMLElement && rootRef.current?.contains(document.activeElement)) {
      document.activeElement.blur();
    }
    onClose();
  };
  const ask = (next: Confirm) => {
    beforeConfirm.current = document.activeElement;
    setConfirm(next);
  };

  // One keyboard owner for the dialog and the question on top of it: what is under the question is
  // inert, so Tab does not go there.
  const firstField = () => guestNameRef.current ?? closeRef.current;
  useDialogFocus(rootRef, true, {
    initialFocus: () => (warned ? firstField() : cancelRef.current),
    onEscape: () => { if (confirm) setConfirm(null); else close(); },
  });
  useEffect(() => {
    if (confirm || !beforeConfirm.current) return;
    const back = beforeConfirm.current;
    beforeConfirm.current = null;
    (back instanceof HTMLElement && back.isConnected ? back : closeRef.current)?.focus();
  }, [confirm]);

  const accept = () => { markWarningSeen(); setWarned(true); };
  const wasWarned = useRef(warned);
  useEffect(() => {
    if (warned && !wasWarned.current) firstField()?.focus();
    wasWarned.current = warned;
  }, [warned]);

  return (
    <div
      ref={rootRef}
      className="panel-modal-overlay share-host-overlay"
      data-kbd-region="panel"
      onMouseDown={(e) => { if (e.target === e.currentTarget) close(); }}
    >
      <div
        className="panel-modal-container share-host-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${id}-title`}
        inert={!!confirm}
      >
        <div className="panel-modal-header">
          <div className="share-host-heading">
            <span id={`${id}-title`} className="panel-modal-title">{s.title}</span>
            <span className="share-host-tab">{tabName}</span>
          </div>
          <button ref={closeRef} type="button" className="modal-close-btn" onClick={close} title={`${s.close} (Esc)`} aria-label={s.close}>
            <X size={16} />
          </button>
        </div>
        {warned
          ? <ShareSettings {...props} s={s} guestNameRef={guestNameRef} onAsk={ask} />
          : (
            <div className="share-host-body">
              <h3>{s.warningTitle}</h3>
              <ul className="share-host-warning">
                <li>{s.warningAll}</li>
                <li>{s.warningPast}</li>
                <li>{s.warningViewOnly}</li>
              </ul>
              <div className="share-host-row share-host-end">
                <button ref={cancelRef} type="button" className="ui-button" onClick={close}>{s.cancel}</button>
                <button type="button" className="ui-button ui-button-primary" onClick={accept}>{s.warningContinue}</button>
              </div>
            </div>
          )}
      </div>
      {confirm && (
        <ShareConfirm
          {...confirm}
          cancelLabel={s.cancel}
          onCancel={() => setConfirm(null)}
          onConfirm={() => { setConfirm(null); confirm.onConfirm(); }}
        />
      )}
    </div>
  );
}

interface Confirm {
  title: string;
  message: string;
  confirmLabel: string;
  onConfirm(): void;
}

interface ShareSettingsProps extends ShareDialogProps {
  s: ShareStrings;
  guestNameRef: React.RefObject<HTMLInputElement | null>;
  onAsk(confirm: Confirm): void;
}

/** The invite made last, with its token. The store hears about the invite on its own. */
interface MadeInvite extends ShareInviteView {
  link: string;
  token: string;
}

function ShareSettings({
  terminalId, tabName, cliType, hostName, onHostNameChange, onClose, store = shareStore, s, guestNameRef, onAsk,
}: ShareSettingsProps) {
  const { api } = store;
  const share = useShareForTerminal(terminalId, store);
  const [made, setMade] = useState<MadeInvite | null>(null);
  const [guestName, setGuestName] = useState('');
  const [nameProblem, setNameProblem] = useState<ShareStringKey | null>(null);
  const [localChoice, setLocalChoice] = useState<boolean | null>(null);
  // Getting a tunnel takes seconds; cutting somebody off must not wait for it.
  const opening = useShareAction();
  const cutting = useShareAction();
  const id = useId();

  // The share ended somewhere else (the bar, the tab): its last invite is worth nothing now.
  const shareId = share?.shareId;
  const lastShareId = useRef(shareId);
  useEffect(() => {
    if (lastShareId.current && lastShareId.current !== shareId) setMade(null);
    lastShareId.current = shareId;
  }, [shareId]);

  const live = share?.state === 'live';
  const liveWithTunnel = live && share.tunnel !== 'off';
  const localOnly = !liveWithTunnel && (localChoice ?? live);
  const canInvite = !share || live;

  const listed = share?.invites ?? [];
  const invites = [...listed, ...(made && !listed.some((i) => i.inviteId === made.inviteId) ? [made] : [])]
    .sort((a, b) => Number(a.revoked) - Number(b.revoked) || b.createdAt - a.createdAt);

  const create = async (e: FormEvent) => {
    e.preventDefault();
    const name = cleanName(guestName);
    const problem = guestNameProblem(name, invites);
    setNameProblem(problem);
    if (problem || !canInvite) return;
    const done = await opening.run(() => api.inviteCreate({ terminalId, tabName, cliType, guestName: name, tunnel: !localOnly }));
    if (!done) return;
    const { inviteId, link, token } = done.value;
    setMade({ inviteId, name, link, token, createdAt: Date.now(), revoked: false, connected: false, secretAvailable: true });
    setGuestName('');
  };

  const resume = () => {
    if (share) void opening.run(() => api.resume({ shareId: share.shareId, tunnel: !localOnly }));
  };

  const revoke = (invite: ShareInviteView, shareId: string) => onAsk({
    title: fill(s.revokeConfirm, { name: invite.name }),
    message: s.revokeConfirmText,
    confirmLabel: s.revoke,
    onConfirm: () => {
      void cutting.run(() => api.inviteRevoke({ shareId, inviteId: invite.inviteId })).then((done) => {
        if (done) setMade((m) => (m?.inviteId === invite.inviteId ? null : m));
      });
    },
  });

  const end = (shareId: string) => onAsk({
    title: s.endConfirm,
    message: s.endConfirmText,
    confirmLabel: s.end,
    onConfirm: () => { void cutting.run(() => api.end({ shareId })).then((done) => { if (done) onClose(); }); },
  });

  return (
    <div className="share-host-body">
      {share && <StateLine share={share} s={s} busy={opening.busy} onResume={resume} />}
      {share?.unsaved && <p className="share-host-note share-host-warn" role="status">{s.unsaved}</p>}
      <Problem problem={cutting.problem} s={s} />

      <HostName s={s} saved={hostName} onSave={(name) => {
        onHostNameChange(name);
        void api.setHostName({ name: name || s.hostFallback }).catch(() => { console.error('[Share] share_set_host_name failed'); });
      }} />

      <form className="share-host-section" onSubmit={(e) => { void create(e); }}>
        <label className="share-host-label" htmlFor={`${id}-guest`}>{s.invite}</label>
        <div className="share-host-row">
          <input
            ref={guestNameRef}
            id={`${id}-guest`}
            type="text"
            className="share-host-input"
            value={guestName}
            placeholder={s.guestName}
            autoComplete="off"
            spellCheck={false}
            disabled={!canInvite}
            aria-invalid={!!nameProblem}
            aria-describedby={`${id}-guest-hint`}
            onChange={(e) => { setGuestName(e.target.value); setNameProblem(null); }}
          />
          <button type="submit" className="ui-button ui-button-primary" disabled={!canInvite || opening.busy}>{s.inviteCreate}</button>
        </div>
        <p id={`${id}-guest-hint`} className={`share-host-note ${nameProblem ? 'share-host-bad' : ''}`} role={nameProblem ? 'alert' : undefined}>
          {nameProblem ? fill(s[nameProblem], { max: NAME_MAX })
            : !canInvite ? s.inviteNeedsLive
              : opening.busy ? s.inviteCreating : s.guestNameHint}
        </p>
        {!liveWithTunnel && (
          <label className="share-host-check">
            <input type="checkbox" checked={localOnly} disabled={opening.busy} onChange={(e) => { setLocalChoice(e.target.checked); opening.clearProblem(); }} />
            <span>{s.localOnly}<small>{s.localOnlyHint}</small></span>
          </label>
        )}
        {opening.problem?.cloudflaredMissing
          ? <CloudflaredHelp s={s} api={api} />
          : <Problem problem={opening.problem} s={s} />}
      </form>

      <section className="share-host-section" aria-labelledby={`${id}-invites`}>
        <h3 id={`${id}-invites`} className="share-host-label">{s.invites}</h3>
        {invites.length === 0 ? <p className="share-host-note">{s.invitesEmpty}</p> : (
          <>
            <ul className="share-host-invites">
              {invites.map((invite) => {
                const mine = made?.inviteId === invite.inviteId ? made : null;
                return (
                  <InviteRow
                    key={invite.inviteId}
                    s={s}
                    api={api}
                    invite={invite}
                    // A new address after a restart of the tunnel replaces the one it was made with.
                    link={share ? shareLink(share) : mine?.link ?? null}
                    token={mine?.token ?? null}
                    busy={cutting.busy || !share}
                    onRevoke={() => { if (share) revoke(invite, share.shareId); }}
                  />
                );
              })}
            </ul>
            <p className="share-host-note">{s.copyHint}</p>
          </>
        )}
      </section>

      {share && (
        <div className="share-host-row share-host-end">
          <button type="button" className="ui-button ui-button-danger" disabled={cutting.busy} onClick={() => end(share.shareId)}>{s.end}</button>
        </div>
      )}
    </div>
  );
}

function Problem({ problem, s }: { problem: ShareProblem | null; s: ShareStrings }) {
  if (!problem) return null;
  return (
    <p className="share-host-note share-host-bad" role="alert">
      {s.failed}{problem.message && <small>{problem.message}</small>}
    </p>
  );
}

function StateLine({ share, s, busy, onResume }: { share: ShareStateView; s: ShareStrings; busy: boolean; onResume(): void }) {
  const lost = needsReconnect(share);
  const { state, tunnel, linkBase } = share;
  const label = lost ? s.stateLost : state === 'paused' ? s.statePaused : s.stateLive;
  const detail = lost ? s.lostText
    : state === 'paused' ? s.pausedText
      : tunnel === 'starting' ? s.addressStarting
        : tunnel === 'off' ? s.addressLocal
          : fill(s.addressUp, { address: linkBase ?? '' });
  return (
    <div className="share-host-state" data-state={lost ? 'lost' : state}>
      <div role="status">
        <strong>{label}</strong>
        <span>{detail}</span>
      </div>
      {(lost || state === 'paused') && (
        <button type="button" className="ui-button ui-button-primary" disabled={busy} onClick={onResume}>
          {busy ? s.working : lost ? s.reconnect : s.resume}
        </button>
      )}
    </div>
  );
}

function HostName({ s, saved, onSave }: { s: ShareStrings; saved: string; onSave(name: string): void }) {
  const [draft, setDraft] = useState(saved);
  const id = useId();
  const tooLong = nameLength(cleanName(draft)) > NAME_MAX;
  const save = () => {
    const name = cleanName(draft);
    if (tooLong) return;
    setDraft(name);
    if (name !== saved) onSave(name);
  };
  return (
    <form className="share-host-section" onSubmit={(e) => { e.preventDefault(); save(); }}>
      <label className="share-host-label" htmlFor={id}>{s.hostName}</label>
      <input
        id={id}
        type="text"
        className="share-host-input"
        value={draft}
        placeholder={s.hostFallback}
        autoComplete="off"
        spellCheck={false}
        aria-invalid={tooLong}
        aria-describedby={`${id}-hint`}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={save}
      />
      <p id={`${id}-hint`} className={`share-host-note ${tooLong ? 'share-host-bad' : ''}`} role={tooLong ? 'alert' : undefined}>
        {tooLong ? fill(s.nameTooLong, { max: NAME_MAX }) : s.hostNameHint}
      </p>
    </form>
  );
}

interface InviteRowProps {
  s: ShareStrings;
  api: ShareApi;
  invite: ShareInviteView;
  /** null while the share has no working address. */
  link: string | null;
  /** Shown as text for the invite that was just made; any other is asked for when it is copied. */
  token: string | null;
  busy: boolean;
  onRevoke(): void;
}

function InviteRow({ s, api, invite, link, token, busy, onRevoke }: InviteRowProps) {
  const [copied, setCopied] = useBriefly<'link' | 'token' | 'both'>(COPIED_MS);
  const [trouble, setTrouble] = useState<'copyFailed' | 'secretGone' | null>(null);
  const { inviteId, name, revoked, connected, secretAvailable } = invite;

  const copy = async (what: 'link' | 'token' | 'both') => {
    setTrouble(null);
    let text = link ?? '';
    if (what !== 'link') {
      let secret = token;
      if (!secret) {
        try {
          const answer = await api.inviteSecret({ inviteId });
          if (!answer) { setTrouble('secretGone'); return; }
          secret = answer.token;
        } catch { setTrouble('copyFailed'); return; }
      }
      text = what === 'token' ? secret : linkWithToken({ link: text, token: secret });
    }
    if (await copyText(text)) setCopied(what); else setTrouble('copyFailed');
  };
  const button = (what: 'link' | 'token' | 'both', label: string) => (
    <button
      type="button"
      className="ui-button"
      disabled={what !== 'token' && !link}
      onClick={() => { void copy(what); }}
    >
      {copied === what ? s.copied : label}
    </button>
  );

  return (
    <li className="share-host-invite" data-state={revoked ? 'revoked' : connected ? 'connected' : 'waiting'}>
      <div className="share-host-row">
        <span className="share-host-name">{name}</span>
        <span className="share-host-chip">{revoked ? s.revoked : connected ? s.connected : s.notConnected}</span>
        {!revoked && (
          <button type="button" className="ui-button ui-button-danger" disabled={busy} aria-label={`${name}: ${s.revoke}`} onClick={onRevoke}>{s.revoke}</button>
        )}
      </div>
      {!revoked && (
        <>
          {token && (
            <dl className="share-host-secret">
              {link && <><dt>{s.link}</dt><dd>{link}</dd></>}
              <dt>{s.token}</dt><dd>{token}</dd>
            </dl>
          )}
          <div className="share-host-row share-host-copy" role="group" aria-label={name}>
            {button('link', s.copyLink)}
            {secretAvailable && button('token', s.copyToken)}
            {secretAvailable && button('both', s.copyBoth)}
          </div>
          {!secretAvailable && <p className="share-host-note">{s.secretGone}</p>}
          {trouble && <p className="share-host-note share-host-bad" role="alert">{s[trouble]}</p>}
        </>
      )}
    </li>
  );
}

const isMac = () => /mac/i.test(navigator.platform);

function CloudflaredHelp({ s, api }: { s: ShareStrings; api: ShareApi }) {
  const [found, setFound] = useState<boolean | null>(null);
  const checking = useShareAction();
  const check = async () => {
    setFound(null);
    const done = await checking.run(() => api.tunnelCheck());
    setFound(done?.value.present ?? false);
  };
  return (
    <div className="share-host-missing" role="alert">
      <strong>{s.missingTitle}</strong>
      <p>{s.missingText}</p>
      <p>{isMac() ? s.missingMac : s.missingOther}</p>
      <code>{isMac() ? 'brew install cloudflared' : CLOUDFLARED_DOWNLOADS}</code>
      <div className="share-host-row">
        <button type="button" className="ui-button" disabled={checking.busy} onClick={() => { void check(); }}>
          {checking.busy ? s.working : s.missingCheck}
        </button>
        {found !== null && <span>{found ? s.missingFound : s.missingStill}</span>}
      </div>
    </div>
  );
}
