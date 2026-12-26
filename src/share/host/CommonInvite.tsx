// "Common invite" in the ShareDialog: one link and token for several people, how many of them may
// be there at once, and whether people who were never here still get in.
import { useCallback, useEffect, useId, useState, type ReactNode } from 'react';
import { InviteSecret } from './InviteSecret';
import { COMMON_MAX, type NewCommonInvite, type ShareApi, type SharedTab } from './shareApi';
import type { ShareConfirmProps } from './ShareConfirm';
import { fill, type ShareStrings } from './strings';
import type { useShareAction } from './useShareAction';

export interface CommonInviteProps {
  s: ShareStrings;
  api: ShareApi;
  share: SharedTab | undefined;
  /** Another usable invite is left, so the share goes on without this one. */
  hasOthers: boolean;
  canCreate: boolean;
  /** Why not, when it is the share that has to go on first. */
  needsLive: boolean;
  /** For everything but making one: that can take seconds, and cutting off must not wait for it. */
  cutting: ReturnType<typeof useShareAction>;
  /** What went wrong when one was made here. */
  problem: ReactNode;
  /** Makes one, or a new token for the one there is. */
  onCreate(max: number, onMade: (made: NewCommonInvite) => void): void;
  onAsk(question: Pick<ShareConfirmProps, 'title' | 'message' | 'confirmLabel' | 'onConfirm'>): void;
}

export function CommonInvite({ s, api, share, hasOthers, canCreate, needsLive, cutting, problem, onCreate, onAsk }: CommonInviteProps) {
  const id = useId();
  const common = share?.common ?? null;
  const shareId = share?.shareId ?? '';
  // With its token, for as long as the dialog is open.
  const [made, setMade] = useState<NewCommonInvite | null>(null);
  const token = made?.shareId === shareId ? made.token : null;

  const savedMax = common?.max;
  const [draft, setDraft] = useState(String(savedMax ?? COMMON_MAX.usual));
  useEffect(() => { if (savedMax) setDraft(String(savedMax)); }, [savedMax]);
  const max = Number(draft);
  const isMaxFine = Number.isInteger(max) && max >= COMMON_MAX.min && max <= COMMON_MAX.max;
  const saveMax = () => {
    if (common && isMaxFine && max !== common.max) void cutting.run(() => api.commonSetMax({ shareId, max }));
  };

  const ask = useCallback(() => api.commonSecret({ shareId }), [api, shareId]);
  const renew = () => onAsk({
    title: s.commonNewTokenConfirm,
    message: s.commonNewTokenText,
    confirmLabel: s.commonNewToken,
    onConfirm: () => onCreate(common?.max ?? max, setMade),
  });
  const turnOff = () => onAsk({
    title: s.commonOffConfirm,
    message: hasOthers ? s.commonOffText : s.commonOffLastText,
    confirmLabel: s.commonOff,
    onConfirm: () => { void cutting.run(() => api.commonOff({ shareId })).then((done) => { if (done) setMade(null); }); },
  });

  return (
    <section className="share-host-section" aria-labelledby={`${id}-title`}>
      <h3 id={`${id}-title`} className="share-host-label">{s.commonTitle}</h3>
      <p className="share-host-note">{s.commonText}</p>
      <p className="share-host-note">{s.commonNames}</p>
      {common && !common.open && (
        <div className="share-host-missing" role="status">
          <p>{s.commonClosed}</p>
          <div className="share-host-row">
            <button
              type="button"
              className="ui-button"
              disabled={cutting.busy}
              // With a new token: the one shown here would let nobody in.
              onClick={() => { void cutting.run(() => api.commonOpen({ shareId, open: true })).then((done) => { if (done) setMade(null); }); }}
            >
              {s.commonReopen}
            </button>
          </div>
        </div>
      )}
      {common && (
        <div className="share-host-invite" data-state={common.connected > 0 ? 'connected' : 'waiting'}>
          <span className="share-host-chip">{fill(s.commonPeople, { count: common.connected, max: common.max })}</span>
          <InviteSecret s={s} label={s.commonTitle} link={share?.link ?? null} token={token} ask={ask} goneText={s.commonSecretGone} />
        </div>
      )}
      <form
        className="share-host-section"
        onSubmit={(e) => {
          e.preventDefault();
          if (common) saveMax();
          else if (isMaxFine && canCreate) onCreate(max, setMade);
        }}
      >
        <label className="share-host-label" htmlFor={`${id}-max`}>{s.commonPeopleMax}</label>
        <div className="share-host-row">
          <input
            id={`${id}-max`}
            type="number"
            className="share-host-input share-host-number"
            min={COMMON_MAX.min}
            max={COMMON_MAX.max}
            value={draft}
            aria-invalid={!isMaxFine}
            aria-describedby={`${id}-max-hint`}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={saveMax}
          />
          {!common && (
            <button type="submit" className="ui-button ui-button-primary" disabled={!canCreate || !isMaxFine} title={needsLive ? s.inviteNeedsLive : undefined}>
              {s.commonCreate}
            </button>
          )}
          {common && (
            <>
              <button type="button" className="ui-button" disabled={!canCreate} title={needsLive ? s.inviteNeedsLive : undefined} onClick={renew}>
                {s.commonNewToken}
              </button>
              <button type="button" className="ui-button ui-button-danger" disabled={cutting.busy} onClick={turnOff}>{s.commonOff}</button>
            </>
          )}
        </div>
        <p id={`${id}-max-hint`} className={`share-host-note ${isMaxFine ? '' : 'share-host-bad'}`}>
          {fill(s.commonPeopleMaxHint, { min: COMMON_MAX.min, max: COMMON_MAX.max })}
        </p>
      </form>
      {problem}
    </section>
  );
}
