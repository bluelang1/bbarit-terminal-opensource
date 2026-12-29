// The requests that wait for their turn in a shared terminal, below its bar: in their order, why the first
// one has not gone yet, and a button that takes one out. The line itself is in collabQueue.ts. What the
// host can do about text in the input box is in the bar right above (CollabHoldNotice).
import { useState } from 'react';
import { ChevronDown, ChevronRight, X } from 'lucide-react';
import { useTranslation } from '../../i18n';
import { cancelRequest, useRequestRows } from './collabQueueHost';
import type { SharedTab } from './shareApi';
import { shareStore, useShareForTerminal, type ShareStore } from './shareStore';
import { fill, shownName, useShareStrings } from './strings';
import './share-host.css';

export interface RequestWindowProps {
  terminalId: string;
  store?: ShareStore;
}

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
  const toggle = () => {
    if (isFolded) folded.delete(terminalId); else folded.add(terminalId);
    setFolded(!isFolded);
  };
  // A name that a guest chose is marked as such everywhere.
  const nameOf = (id: string, name: string) => shownName(name, participants.find((p) => p.id === id)?.invite === 'common', s);
  const Fold = isFolded ? ChevronRight : ChevronDown;
  return (
    <div className="request-window" data-guide="request-window">
      <button type="button" className="request-window-title" aria-expanded={!isFolded} onClick={toggle}>
        <Fold size={12} aria-hidden="true" /> {isFolded ? fill(t('share.queue.waiting'), { n: rows.length }) : t('share.queue.title')}
      </button>
      {!isFolded && rows.length > 0 && (
        <ol className="request-window-rows">
          {rows.map(({ id, author, text, state, why }, i) => (
            <li key={id} data-state={state}>
              <span className="request-window-place">{i === 0 ? '▶' : i + 1}</span>
              <span className="request-window-author">{nameOf(author.id, author.name)}</span>
              <span className="request-window-text" title={text}>{text}</span>
              {state !== 'writing' && (
                <button type="button" aria-label={t('share.queue.cancel')} title={t('share.queue.cancel')} onClick={() => cancelRequest(terminalId, id)}>
                  <X size={12} aria-hidden="true" />
                </button>
              )}
              {why && <span className="request-window-why">{t(`share.queue.why.${why}`)}</span>}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
