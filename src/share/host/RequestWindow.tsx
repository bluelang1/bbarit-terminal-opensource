// The requests that wait for their turn in a shared terminal, below its bar: in their order, why the first
// one has not gone yet, a button that sends that one now, and one that takes a request out. The line itself
// is in collabQueue.ts. What else the host can do about text in the input box is in the bar right above
// (CollabHoldNotice).
// Its height is the same for any number of requests (share-host.css): another height would resize the
// terminal, maybe between the text of a request and its Enter.
import { useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, X } from 'lucide-react';
import { useTranslation } from '../../i18n';
import type { QueueRow } from './collabQueue';
import { cancelRequest, sendRequestNow, useRequestRows } from './collabQueueHost';
import type { SharedTab } from './shareApi';
import { shareStore, useShareForTerminal, type ShareStore } from './shareStore';
import { fill, shownName, useShareStrings } from './strings';
import './share-host.css';

export interface RequestWindowProps {
  terminalId: string;
  store?: ShareStore;
}

/** How long a row says that it was too late to cancel it. */
export const TOO_LATE_MS = 3_000;
const TITLE_MAX = 200;
const titleOf = (text: string) => [...text.split('\n', 1)[0]].slice(0, TITLE_MAX).join('');

/** The terminals whose window is folded. Until the app quits. */
const folded = new Set<string>();

/** Nothing while guests may not send requests. */
export function RequestWindow({ terminalId, store = shareStore }: RequestWindowProps) {
  const share = useShareForTerminal(terminalId, store);
  if (share?.state !== 'live' || !share.allowRequests) return null;
  return <Line key={terminalId} share={share} />;
}

function Line({ share: { terminalId, participants } }: { share: SharedTab }) {
  const { t, locale } = useTranslation();
  const s = useShareStrings(locale);
  const rows = useRequestRows(terminalId);
  const [isFolded, setFolded] = useState(() => folded.has(terminalId));
  const [late, setLate] = useState<QueueRow | null>(null);
  useEffect(() => {
    if (!late) return;
    const timer = setTimeout(() => setLate(null), TOO_LATE_MS);
    return () => clearTimeout(timer);
  }, [late]);
  const toggle = () => {
    if (isFolded) folded.delete(terminalId); else folded.add(terminalId);
    setFolded(!isFolded);
  };
  // A name that a guest chose is marked as such everywhere.
  const nameOf = (id: string, name: string) => shownName(name, participants.find((p) => p.id === id)?.invite === 'common', s);
  const Fold = isFolded ? ChevronRight : ChevronDown;
  // One that went in is out of the line. Without a word it would look like a cancelled one.
  const isGone = late !== null && !rows.some(({ id }) => id === late.id);
  const shown = isGone ? [{ ...late, why: undefined }, ...rows] : rows;
  const placeOf = (at: number) => (at < 0 ? '' : at === 0 ? '▶' : at + 1);
  return (
    <div className={`request-window${isFolded ? ' is-folded' : ''}`} data-guide="request-window">
      <button type="button" className="request-window-title" aria-expanded={!isFolded} onClick={toggle}>
        <Fold size={12} aria-hidden="true" /> {isFolded ? fill(t('share.queue.waiting'), { n: rows.length }) : t('share.queue.title')}
      </button>
      {!isFolded && (
        // It scrolls, so the keyboard has to get there.
        <div className="request-window-body" role="region" aria-label={t('share.queue.title')} tabIndex={0}>
          {shown.length === 0 ? <p className="request-window-empty">{t('share.queue.empty')}</p> : (
            <ol className="request-window-rows">
              {shown.map((row, i) => (
                <li key={row.id} data-state={row.state}>
                  <span className="request-window-place">{placeOf(isGone ? i - 1 : i)}</span>
                  <span className="request-window-author">{nameOf(row.author.id, row.author.name)}</span>
                  <span className="request-window-text" title={titleOf(row.text)}>{row.text}</span>
                  {/* Whatever comes of the click: the row says by itself what goes on. */}
                  {row.id === rows[0]?.id && (
                    <button type="button" disabled={!row.canSend} onClick={() => { sendRequestNow(terminalId, row.id); }}>
                      {t('share.queue.send')}
                    </button>
                  )}
                  {row.id === late?.id ? <span className="request-window-late" role="status">{t('share.queue.tooLate')}</span> : row.state !== 'writing' && (
                    <button
                      type="button"
                      aria-label={t('share.queue.cancel')}
                      title={t('share.queue.cancel')}
                      onClick={() => { if (cancelRequest(terminalId, row.id) === 'tooLate') setLate(row); }}
                    >
                      <X size={12} aria-hidden="true" />
                    </button>
                  )}
                  {row.why && <span className="request-window-why">{t(`share.queue.why.${row.why}`)}</span>}
                </li>
              ))}
            </ol>
          )}
        </div>
      )}
    </div>
  );
}
