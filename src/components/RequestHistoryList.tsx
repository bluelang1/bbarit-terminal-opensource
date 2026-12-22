// History tab of the prompt panel: prompts Claude received in the terminal in view, newest
// first (terminal/requestHistory.ts). Clicking a row sends that text again, except a row that
// holds only the beginning of a very long text: sending half a prompt would be worse than none.
// While `block` is set no row can be sent and a line above the list says why.
import { useTranslation } from '../i18n';
import type { SharedRequest } from '../terminal/requestHistory';
import type { HistoryResendBlock } from '../terminal/requestHistoryRules';

export interface RequestHistoryListProps {
  /** Newest first. */
  items: readonly SharedRequest[];
  onSend: (text: string) => void;
  /** Why nothing can be sent to the terminal in view now (null = it can). */
  block: HistoryResendBlock;
  /** Shown for the owner's own requests, which carry no name yet. */
  meLabel: string;
  locale: string;
}

const pad = (n: number) => String(n).padStart(2, '0');

function clock(at: number): string {
  const d = new Date(at);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function RequestHistoryList({ items, onSend, block, meLabel, locale }: RequestHistoryListProps) {
  const { t } = useTranslation();
  return (
    <>
      {block && (
        <div data-history-block={block} role="status" style={{ padding: '4px 6px', fontSize: 10, color: '#f59e0b' }}>
          {/* TODO: move to i18n (promptLib.history.waiting / .notRunning, 8 locales). */}
          {block === 'waiting'
            ? (locale === 'ko' ? 'Claude가 답을 기다리고 있어요' : 'Claude is waiting for an answer')
            : (locale === 'ko' ? '이 탭에서 Claude가 실행 중이 아니에요' : 'Claude is not running in this tab')}
        </div>
      )}
      {items.map(item => {
        const disabled = !!block || !!item.truncated;
        return (
          <div
            key={item.id}
            data-request-id={item.id}
            aria-disabled={disabled || undefined}
            title={item.truncated ? t('promptLib.history.truncatedHint') : undefined}
            style={{
              padding: '5px 6px', borderRadius: 'var(--brutal-radius)',
              background: 'rgba(255,255,255,0.03)', opacity: block ? 0.55 : 1,
              cursor: disabled ? 'not-allowed' : 'pointer', transition: 'background 0.04s',
              borderBottom: '1px solid rgba(255,255,255,0.07)',
            }}
            onMouseEnter={e => { if (!disabled) e.currentTarget.style.background = 'rgba(255,255,255,0.1)'; }}
            onMouseLeave={e => { e.currentTarget.style.background = 'rgba(255,255,255,0.03)'; }}
            onClick={disabled ? undefined : () => onSend(item.text)}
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
        );
      })}
    </>
  );
}
