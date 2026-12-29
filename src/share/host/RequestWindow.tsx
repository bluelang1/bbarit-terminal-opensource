// The requests that wait for their turn in a shared terminal, below its bar: in their order, why the first
// one has not gone yet, a button that sends that one now, and one that takes a request out. Below them the
// host writes his own into the same line. The line itself is in collabQueue.ts. What else the host can do
// about text in the input box is in the bar right above (CollabHoldNotice).
// Its height is the same for any number of requests and whatever is written (share-host.css): another height
// would resize the terminal, maybe between the text of a request and its Enter.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, X } from 'lucide-react';
import { useTranslation } from '../../i18n';
import type { OwnAnswer, QueueRow } from './collabQueue';
import { addOwnRequest, cancelRequest, sendRequestNow, useRequestRows } from './collabQueueHost';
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
/** What is written and not added yet, for each terminal. */
const drafts = new Map<string, string>();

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
  const nameOf = ({ id, name, kind }: QueueRow['author']) => (
    kind === 'host' ? s.chatMe : shownName(name, participants.find((p) => p.id === id)?.invite === 'common', s));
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
                  <span className="request-window-author">{nameOf(row.author)}</span>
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
      {!isFolded && <Composer terminalId={terminalId} />}
    </div>
  );
}

/** A text of the host's own for the line. More rows of it lie over the list, so nothing changes its height. */
function Composer({ terminalId }: { terminalId: string }) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(() => drafts.get(terminalId) ?? '');
  const [problem, setProblem] = useState<Exclude<OwnAnswer, 'added'> | null>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = field.current;
    if (!el) return;
    // From one row up. The most is in the CSS.
    el.style.height = '';
    if (draft) el.style.height = `${el.scrollHeight + 2}px`;
  }, [draft]);
  const write = (text: string) => {
    if (text) drafts.set(terminalId, text); else drafts.delete(terminalId);
    setDraft(text);
    setProblem(null);
  };
  const add = () => {
    if (!draft.trim()) return;
    const answer = addOwnRequest(terminalId, draft);
    // What was not taken stays, to be changed or added later.
    if (answer === 'added') write(''); else setProblem(answer);
  };
  return (
    <form className="request-window-composer" onSubmit={(e) => { e.preventDefault(); add(); }}>
      <textarea
        ref={field}
        rows={1}
        aria-label={t('share.queue.compose')}
        placeholder={t('share.queue.compose')}
        value={draft}
        onChange={(e) => write(e.target.value)}
        onKeyDown={(e) => {
          // 229: the Enter that ends a Hangul syllable, in a WebView that does not say so otherwise.
          if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing || e.keyCode === 229) return;
          e.preventDefault();
          add();
        }}
      />
      <button type="submit" disabled={!draft.trim()}>{t('share.queue.add')}</button>
      {problem && <span className="request-window-problem" role="alert">{t(`share.queue.problem.${problem}`)}</span>}
    </form>
  );
}
