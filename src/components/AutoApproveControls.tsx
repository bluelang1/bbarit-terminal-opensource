// The switches of automatic approval (terminal/autoApproveHost.ts): the one for all tabs in the
// "Approval requests" tab, the one of a tab in the terminal's button strip, and the mark of a row.
import { useSyncExternalStore, type CSSProperties, type MouseEvent } from 'react';
import { Shield, ShieldCheck, ShieldOff } from 'lucide-react';
import { useTranslation } from '../i18n';
import { isMainWindow } from '../mainWindow';
import { nextChoice } from '../terminal/autoApprove';
import { autoApprove, useAutoApproveTab } from '../terminal/autoApproveHost';
import { isInteractiveAgentTerminal } from '../terminal/terminalSubmit';
import { isUserClick } from './userClick';

const ON_COLOR = '#f59e0b';

/** `data-hint="off"`: a hint label clicks by script, which `isUserClick` does not take. */
export function AutoApproveGlobalSwitch() {
  const { t } = useTranslation();
  const isOn = useSyncExternalStore(autoApprove.subscribe, autoApprove.isGlobalOn);
  const { approved, left } = useSyncExternalStore(autoApprove.subscribe, autoApprove.totals);
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '4px 6px 6px', fontSize: 11, flexWrap: 'wrap' }}>
      <button
        type="button"
        role="switch"
        aria-checked={isOn}
        data-guide="auto-approve"
        data-hint="off"
        title={t('autoApprove.globalTip')}
        onClick={(e) => { if (isUserClick(e)) autoApprove.setGlobal(!isOn); }}
        style={{
          display: 'inline-flex', alignItems: 'center', gap: 5, padding: '3px 7px', cursor: 'pointer',
          fontSize: 11, fontWeight: 600, borderRadius: 'var(--brutal-radius)',
          border: `1px solid ${isOn ? ON_COLOR : 'rgba(255,255,255,0.25)'}`,
          background: isOn ? ON_COLOR : 'none', color: isOn ? '#000' : 'rgba(255,255,255,0.85)',
        }}
      >
        {isOn ? <ShieldCheck size={12} /> : <Shield size={12} />}
        {t('autoApprove.global')}
      </button>
      {(isOn || approved + left > 0) && (
        <span data-auto-approve-totals style={{ fontSize: 10, color: 'rgba(255,255,255,0.6)' }}>
          {t('autoApprove.totals').replace('{approved}', String(approved)).replace('{left}', String(left))}
        </span>
      )}
    </div>
  );
}

/** In the row of a waiting tab. */
export function AutoApproveMark({ terminalId }: { terminalId: string }) {
  const { t } = useTranslation();
  if (!useAutoApproveTab(terminalId).applies) return null;
  return (
    <span
      data-auto-approve-mark
      title={t('autoApprove.markTip')}
      style={{ flexShrink: 0, fontSize: 9, fontWeight: 700, padding: '0 4px', borderRadius: 3, color: ON_COLOR, border: `1px solid ${ON_COLOR}` }}
    >
      {t('autoApprove.mark')}
    </span>
  );
}

/** Each click goes to the next of the three choices. Nothing in a plain shell or a popped-out window. */
export function AutoApproveTabButton({ terminalId, cliType, style, onMouseDown }: {
  terminalId: string;
  cliType: string | undefined;
  /** Of the other buttons in the strip. */
  style: CSSProperties;
  onMouseDown: (e: MouseEvent) => void;
}) {
  const { t } = useTranslation();
  const { choice, applies, refusal, count, globalOn } = useAutoApproveTab(terminalId);
  // In a shell tab, only while an agent that was started by hand reports.
  if (!isMainWindow() || (!isInteractiveAgentTerminal(cliType) && refusal === 'noReport')) return null;

  const next = nextChoice(choice, globalOn);
  const state = refusal ? t('autoApprove.tab.refused')
    : t(choice === 'follow' ? (globalOn ? 'autoApprove.tab.followOn' : 'autoApprove.tab.followOff') : `autoApprove.tab.${choice}`);
  const title = [
    state,
    ...(applies && count > 0 ? [t('autoApprove.tab.count').replace('{count}', String(count))] : []),
    // TODO: a text for `relay` (autoApprove.why.relay in all tables).
    ...(refusal === 'relay' ? [] : [refusal ? t(`autoApprove.why.${refusal}`) : t(`autoApprove.next.${next}`)]),
  ].join('\n');
  const Icon = applies ? ShieldCheck : !refusal && choice === 'off' ? ShieldOff : Shield;
  return (
    <button
      type="button"
      data-auto-approve={refusal ? 'refused' : choice}
      data-hint="off"
      title={title}
      aria-label={title.replace(/\n/g, '. ')}
      // Not `disabled`: a disabled button gets no mouse events, so its title would never show.
      aria-disabled={refusal !== null}
      onMouseDown={onMouseDown}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!refusal && isUserClick(e)) autoApprove.setChoice(terminalId, next);
      }}
      style={{
        ...style,
        ...(applies ? { background: ON_COLOR, borderColor: ON_COLOR, color: '#000' } : {}),
        // A choice of this tab's own has a ring around it.
        ...(choice !== 'follow' && !refusal ? { outline: `1px solid ${applies ? ON_COLOR : 'currentColor'}`, outlineOffset: 1 } : {}),
        ...(refusal ? { opacity: 0.4, cursor: 'default' } : {}),
        ...(applies && count > 0 ? { height: 30, flexDirection: 'column', gap: 1 } : {}),
      }}
    >
      <Icon size={10} />
      {applies && count > 0 && <span style={{ fontSize: 8, fontWeight: 700, lineHeight: 1 }}>{count > 99 ? '99+' : count}</span>}
    </button>
  );
}
