// What was approved automatically (terminal/autoApprove.ts), below the waiting requests in the
// "Approval requests" tab. In memory only, like the switches. A row leads to its tab; the keyboard
// stays in the list, as in the list of requests.
import { useSyncExternalStore } from 'react';
import { useTranslation } from '../i18n';
import type { AutoApproval } from '../terminal/autoApprove';
import { autoApprove } from '../terminal/autoApproveHost';
import { requestStamp } from './RequestHistoryList';

interface AutoApprovalsProps {
  /** undefined: that tab is closed by now. */
  tabName: (terminalId: string) => string | undefined;
  onOpen: (terminalId: string) => void;
}

export function AutoApprovals(props: AutoApprovalsProps) {
  return <AutoApprovalList {...props} items={useSyncExternalStore(autoApprove.subscribe, autoApprove.records)} />;
}

export function AutoApprovalList({ items, tabName, onOpen }: AutoApprovalsProps & { /** Oldest first. */ items: readonly AutoApproval[] }) {
  const { t } = useTranslation();
  const label = t('autoApprove.list.title');
  return (
    <div style={{ marginTop: 10, borderTop: '1px solid rgba(255,255,255,0.12)', paddingTop: 6 }}>
      <div aria-hidden="true" style={{ padding: '0 6px 4px', fontSize: 10, fontWeight: 600, color: 'rgba(255,255,255,0.6)' }}>{label}</div>
      {items.length === 0 ? (
        <div style={{ padding: '2px 6px', fontSize: 11, color: 'rgba(255,255,255,0.4)' }}>{t('autoApprove.list.empty')}</div>
      ) : (
        <ul aria-label={label} style={{ listStyle: 'none', margin: 0, padding: 0 }}>
          {items.map(({ at, terminalId, question }) => {
            const name = tabName(terminalId);
            return (
              <li key={`${terminalId}-${at}`}>
                <button
                  type="button"
                  data-terminal-id={terminalId}
                  aria-disabled={name === undefined}
                  onClick={(e) => {
                    if (name === undefined) return;
                    // WebKit does not focus a button that is clicked.
                    e.currentTarget.focus({ preventScroll: true });
                    onOpen(terminalId);
                  }}
                  style={{
                    display: 'block', width: '100%', padding: '4px 6px', textAlign: 'left', font: 'inherit', color: 'inherit',
                    background: 'rgba(255,255,255,0.03)', border: 'none', borderBottom: '1px solid rgba(255,255,255,0.07)',
                    borderRadius: 'var(--brutal-radius)', cursor: name === undefined ? 'default' : 'pointer', opacity: name === undefined ? 0.55 : 1,
                  }}
                >
                  <span style={{ display: 'block', fontSize: 9, color: 'rgba(255,255,255,0.55)' }}>
                    {requestStamp(at)} {name ?? t('autoApprove.list.closedTab')}
                  </span>
                  <span style={{ display: 'block', fontSize: 11, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{question}</span>
                </button>
              </li>
            );
          }).reverse()}
        </ul>
      )}
    </div>
  );
}
