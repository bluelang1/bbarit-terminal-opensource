// History tab of the prompt panel: prompts Claude received in the terminal in view, newest
// first (terminal/requestHistory.ts). Clicking a row sends that text again, except a row that
// holds only the beginning of a very long text: sending half a prompt would be worse than none.
import { useTranslation } from '../i18n';
import type { SharedRequest } from '../terminal/requestHistory';

interface RequestHistoryListProps {
  /** Newest first. */
  items: readonly SharedRequest[];
  onSend: (text: string) => void;
  /** Shown for the owner's own requests, which carry no name yet. */
  meLabel: string;
  locale: string;
}

const pad = (n: number) => String(n).padStart(2, '0');

function clock(at: number): string {
  const d = new Date(at);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function RequestHistoryList({ items, onSend, meLabel, locale }: RequestHistoryListProps) {
  const { t } = useTranslation();
  return (
    <>
      {items.map(item => (
        <div
          key={item.id}
          data-request-id={item.id}
          aria-disabled={item.truncated || undefined}
          title={item.truncated ? t('promptLib.history.truncatedHint') : undefined}
          style={{
            padding: '5px 6px', borderRadius: 'var(--brutal-radius)',
            background: 'rgba(255,255,255,0.03)',
            cursor: item.truncated ? 'not-allowed' : 'pointer', transition: 'background 0.04s',
            borderBottom: '1px solid rgba(255,255,255,0.07)',
          }}
          onMouseEnter={e => { if (!item.truncated) e.currentTarget.style.background = 'rgba(255,255,255,0.1)'; }}
          onMouseLeave={e => { e.currentTarget.style.background = 'rgba(255,255,255,0.03)'; }}
          onClick={item.truncated ? undefined : () => onSend(item.text)}
        >
          <div style={{ display: 'flex', gap: 6, fontSize: 9, color: 'rgba(255,255,255,0.45)', marginBottom: 2 }}>
            {/* The row shows only the time of day; the tooltip has the date (a cut row has its own). */}
            <span title={item.truncated ? undefined : new Date(item.at).toLocaleString(locale)}>{clock(item.at)}</span>
            <span style={{ minWidth: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {item.author.name || meLabel}
            </span>
            {item.automatic && <span style={{ whiteSpace: 'nowrap' }}>· {t('promptLib.history.automatic')}</span>}
            {item.truncated && (
              <span style={{ color: '#f59e0b', whiteSpace: 'nowrap' }}>{t('promptLib.history.truncated')}</span>
            )}
          </div>
          <div style={{
            fontSize: 11, lineHeight: '1.4', whiteSpace: 'pre-wrap', wordBreak: 'break-word',
            display: '-webkit-box', WebkitLineClamp: 3, WebkitBoxOrient: 'vertical', overflow: 'hidden',
          }}>
            {item.text}
          </div>
        </div>
      ))}
    </>
  );
}
