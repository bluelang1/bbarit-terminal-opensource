// History tab of the prompt panel: prompts Claude received in the terminal in view, newest
// first (terminal/requestHistory.ts). Clicking a row sends that text again, except a row that
// holds only the beginning of a very long text: sending half a prompt would be worse than none.
// While `block` is set no row can be sent and a line above the list says why.
import { Bot, User, Users } from 'lucide-react';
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
}

const pad = (n: number) => String(n).padStart(2, '0');

/** Zones whose short name comes out as a bare offset ("GMT+9") in the webview. */
const ZONE_CODES: Record<string, string> = { 'Asia/Seoul': 'KST', 'Asia/Tokyo': 'JST' };

/** The zone code of this computer at that moment ("KST", "PST"), or its offset ("GMT+9"). */
export function zoneCode(at: number): string {
  try {
    const fmt = new Intl.DateTimeFormat('en-US', { timeZoneName: 'short' });
    const known = ZONE_CODES[fmt.resolvedOptions().timeZone];
    if (known) return known;
    return fmt.formatToParts(new Date(at)).find(p => p.type === 'timeZoneName')?.value || '';
  } catch {
    return '';
  }
}

/** `yyyy-MM-dd HH:mm:ss (KST)` in this computer's time zone. */
export function requestStamp(at: number): string {
  const d = new Date(at);
  const zone = zoneCode(at);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${zone ? ` (${zone})` : ''}`;
}

/** Who a row is from: the app typed it in, the owner sent it, or somebody else did. */
export type RequestSender = 'auto' | 'me' | 'other';

export function requestSender(item: Pick<SharedRequest, 'automatic' | 'author'>): RequestSender {
  if (item.automatic) return 'auto';
  return item.author.kind === 'host' ? 'me' : 'other';
}

const SENDER_STYLE: Record<RequestSender, { color: string; background: string; Icon: typeof User }> = {
  me: { color: '#7dd3fc', background: 'rgba(56,189,248,0.16)', Icon: User },
  auto: { color: '#c4b5fd', background: 'rgba(167,139,250,0.18)', Icon: Bot },
  other: { color: '#fdba74', background: 'rgba(251,146,60,0.18)', Icon: Users },
};

const STATUS_COLOR: Record<SharedRequest['status'], string> = { queued: '#f59e0b', sent: '#4ade80', refused: '#f87171' };

const REASON_KEYS = {
  'not-allowed': 'share.host.reasonNotAllowed',
  blocked: 'share.host.reasonBlocked',
  typing: 'share.host.reasonTyping',
  'no-writer': 'share.host.reasonNoWriter',
  cancelled: 'share.host.reasonCancelled',
  stale: 'share.host.reasonStale',
  'queue-full': 'share.host.reasonQueueFull',
  'no-agent': 'share.host.reasonNoAgent',
} as const satisfies Record<NonNullable<SharedRequest['refusedReason']>, string>;

/** What became of a guest's request. */
function statusText({ status, refusedReason }: SharedRequest, t: ReturnType<typeof useTranslation>['t']): string {
  if (status !== 'refused') return t(status === 'sent' ? 'share.host.statusSent' : 'share.host.statusQueued');
  const reason = t(REASON_KEYS[refusedReason ?? 'cancelled']);
  return t('share.host.statusRefused').replace('{reason}', () => reason);
}

export function RequestHistoryList({items, onSend, block, meLabel }: RequestHistoryListProps) {
  const { t } = useTranslation();
  return (
    <>
      {block && (
        <div data-history-block={block} role="status" style={{ padding: '4px 6px', fontSize: 10, color: '#f59e0b' }}>
          {t(block === 'waiting' ? 'promptLib.history.waiting' : 'promptLib.history.notRunning')}
        </div>
      )}
      {items.map(item => {
        const disabled = !!block || !!item.truncated;
        const sender = requestSender(item);
        const look = SENDER_STYLE[sender];
        return (
          <div
            key={item.id}
            data-request-id={item.id}
            aria-disabled={disabled || undefined}
            // One for the whole row: titles inside of it would lie over each other.
            title={[
              item.truncated && t('promptLib.history.truncatedHint'),
              item.status === 'refused' && statusText(item, t),
              item.author.invite === 'common' && t('share.host.commonHint'),
            ].filter(Boolean).join('\n') || undefined}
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
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 9, color: 'rgba(255,255,255,0.45)', marginBottom: 3 }}>
              <span
                data-request-sender={sender}
                style={{
                  display: 'inline-flex', alignItems: 'center', gap: 3, minWidth: 0, padding: '1px 5px',
                  borderRadius: 'var(--brutal-radius)', fontWeight: 600, color: look.color, background: look.background,
                }}
              >
                <look.Icon size={9} style={{ flexShrink: 0 }} />
                <span style={{ minWidth: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {sender === 'auto' ? t('promptLib.history.automatic') : item.author.name || meLabel}
                </span>
              </span>
              {item.author.invite === 'common' && (
                <span data-request-common style={{ whiteSpace: 'nowrap', color: look.color }}>·{t('share.host.chosenName')}</span>
              )}
              {sender === 'other' && (
                <span
                  data-request-status={item.status}
                  style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: STATUS_COLOR[item.status] }}
                >
                  {statusText(item, t)}
                </span>
              )}
              <span style={{ whiteSpace: 'nowrap' }}>{requestStamp(item.at)}</span>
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
