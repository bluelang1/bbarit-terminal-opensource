/**
 * Settings → Remote → Telegram: a 4-step wizard until a bot token is saved, a dashboard after.
 * Design: docs/superpowers/specs/2026-11-23-telegram-settings-restore-design.md.
 *
 * Writes: every change goes through a functional `updateConfig` that touches only its own keys
 * (telegramSettingsModel.ts). Settings' save-on-close takes those keys from the current config
 * (`keepTelegramSettings`), and App gets the switches it copies through `onSwitchesChange`.
 *
 * Nothing is read or sent before the tab is first shown. The parent keeps this mounted while
 * Settings is open, so the connection is checked once per opening, not once per tab click.
 */

import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { useConfig } from '../../config/ConfigContext';
import { kvDelete, kvGet, kvGetJSON, kvSet, kvSetJSON } from '../../hooks/useKV';
import { useTranslation } from '../../i18n';
import { fillText } from '../../terminal/agentBoardStorage';
import { telegramMirrorTarget, type TelegramAllowedChat, type TelegramIncoming } from '../../terminal/telegramAccess';
import {
  TOKEN_CLEARED,
  addChat,
  addChatProblem,
  confirmChat,
  hasCommandingChat,
  isGroupChat,
  isTelegramConflict,
  mergeDetectedChats,
  needsSenders,
  removeChat,
  setAllowGroups,
  setChatCommands,
  setChatLabel,
  setRemoteControl,
  setSender,
  telegramErrorText,
  type DetectedChat,
  type TelegramAgent,
  type TelegramPatch,
  type TelegramSwitches,
} from './telegramSettingsModel';

const TOKEN_KEY = 'octo-telegram-bot-token';
const STATS_KEY = 'octo-telegram-stats';
const BOTFATHER_URL = 'https://t.me/BotFather';
const WARN = 'color-mix(in srgb, #f59e0b 75%, var(--settings-text) 25%)';
const DANGER = 'color-mix(in srgb, #ef4444 75%, var(--settings-text) 25%)';
const row: CSSProperties = { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' };

type T = ReturnType<typeof useTranslation>['t'];
type Change = (change: (agent: TelegramAgent) => TelegramPatch) => void;

interface Stats {
  sent: number;
  received: number;
  lastMessageAt: string | null;
}
const NO_STATS: Stats = { sent: 0, received: 0, lastMessageAt: null };

/** Save the bot token ('' = delete it). Did the database really take it? */
async function storeToken(token: string): Promise<boolean> {
  const copy = localStorage.getItem(TOKEN_KEY);
  localStorage.removeItem(TOKEN_KEY); // or the kvGet below may copy the old token into the database later
  // After a failed read, writes of this key are blocked until a read succeeds.
  await kvGet(TOKEN_KEY);
  await (token ? kvSet(TOKEN_KEY, token) : kvDelete(TOKEN_KEY));
  try {
    // Neither reports a failed write. Ask the database itself: kvGet would answer with the copy a
    // failed kvSet leaves in localStorage.
    if (((await invoke<string | null>('kv_get', { key: TOKEN_KEY })) || '').trim() === token) return true;
  } catch { /* not stored */ }
  if (token) {
    // That copy would turn up as the saved token at a later start; the one before it may be the
    // only copy of the token in use.
    if (copy === null) localStorage.removeItem(TOKEN_KEY);
    else localStorage.setItem(TOKEN_KEY, copy);
  }
  return false;
}

export interface TelegramSettingsProps {
  /** Is the Remote tab the one on screen? */
  visible: boolean;
  projects?: ReadonlyArray<{ id: string; displayName: string; telegramChatId?: string }>;
  onProjectUpdate?: (projectId: string, updates: { telegramChatId?: string }) => void;
  onTokenChange?: (token: string) => void;
  /** App keeps its own copy of these switches. */
  onSwitchesChange?: (switches: TelegramSwitches) => void;
  /** Settings keeps its own copy of the terminal settings and saves it on close. */
  onShowButtonChange?: (show: boolean) => void;
  /**
   * Detection reads the bot's messages: remote control has to leave them alone meanwhile and must
   * not run them afterwards. The end is reported even when Settings was closed in between.
   */
  onDetecting?: (active: boolean) => void;
  /** Why remote control's last read failed (without the bot token); null = it works. */
  receiveError?: string | null;
  onOpenUrl: (url: string) => void;
}

function Switch({ id, label, checked, disabled, onChange, children }: {
  id: string;
  label: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (on: boolean) => void;
  children?: ReactNode;
}) {
  return (
    <div className="setting-item toggle">
      <label htmlFor={id}>{label}</label>
      <input id={id} type="checkbox" checked={checked} disabled={disabled} aria-describedby={`${id}-desc`} onChange={(e) => onChange(e.target.checked)} />
      <span className="setting-description" id={`${id}-desc`}>{children}</span>
    </div>
  );
}

/** "Detect" + the chats it found + typing an id by hand. Used by the wizard and the dashboard. */
function AddChat({ t, agent, detected, detecting, message, detectLabel, onDetect, onAdd }: {
  t: T;
  agent: TelegramAgent;
  detected: DetectedChat[];
  detecting: boolean;
  message: string | null;
  detectLabel: string;
  onDetect: () => void;
  onAdd: (chat: { chatId: string; title?: string; senders?: DetectedChat['senders'] }) => void;
}) {
  const [manual, setManual] = useState('');
  const [error, setError] = useState<string | null>(null);
  const addManual = () => {
    const chatId = manual.trim();
    const problem = addChatProblem(agent, chatId);
    setError(problem && t(problem === 'invalid' ? 'app.telegram.chatIdInvalid' : problem === 'listed' ? 'settings.agent.telegram.alreadyAllowed' : 'settings.agent.telegram.groupAddOff'));
    if (problem) return;
    onAdd({ chatId });
    setManual('');
  };
  return (
    <div className="setting-item">
      <div style={row}>
        <button type="button" className="tg-btn" disabled={detecting} onClick={onDetect}>{detectLabel}</button>
        {message && <span className="setting-description" role="status">{message}</span>}
      </div>
      {detected.map((chat) => {
        const problem = addChatProblem(agent, chat.chatId);
        const group = isGroupChat(chat.chatId);
        return (
          <div key={chat.chatId} className="tg-chat-detect-item" style={{ gap: 8, flexWrap: 'wrap' }}>
            <span>
              {chat.title} ({t(group ? 'settings.agent.telegram.group' : 'settings.agent.telegram.private')}) <code>{chat.chatId}</code>
            </span>
            {problem
              ? <span className="setting-description">{t(problem === 'listed' ? 'settings.agent.telegram.alreadyAllowed' : 'settings.agent.telegram.groupAddOff')}</span>
              : <button type="button" className="tg-btn tg-btn-sm tg-btn-primary" onClick={() => onAdd(chat)}>{t('app.telegram.use')}</button>}
          </div>
        );
      })}
      <div style={row}>
        <input
          type="text"
          value={manual}
          aria-label={t('settings.agent.telegram.enterChatIdManually')}
          placeholder={t('settings.agent.telegram.enterChatIdManually')}
          onChange={(e) => { setManual(e.target.value); setError(null); }}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) addManual(); }}
          style={{ flex: '0 1 240px' }}
        />
        <button type="button" className="tg-btn" disabled={!manual.trim()} onClick={addManual}>{t('settings.common.add')}</button>
      </div>
      {error && <span className="setting-description" role="alert" style={{ color: DANGER }}>{error}</span>}
    </div>
  );
}

function ChatRow({ t, agent, chat, detected, testing, change, onTest, onRemove }: {
  t: T;
  agent: TelegramAgent;
  chat: TelegramAllowedChat;
  detected: DetectedChat | undefined;
  testing: boolean;
  change: Change;
  onTest: () => void;
  onRemove: () => void;
}) {
  const id = chat.chatId;
  const group = isGroupChat(id);
  const senders = chat.allowedUserIds ?? [];
  const nameOf = (userId: string) => {
    const name = detected?.senders.find((s) => s.id === userId)?.name;
    return name ? `${name} (${userId})` : userId;
  };
  return (
    <div className="tg-chat-card" role="group" aria-label={chat.label || id} data-testid={`telegram-chat-${id}`}>
      <div style={row}>
        <input
          // Remount when the stored label changes elsewhere; typing is saved on leaving the field.
          key={chat.label}
          type="text"
          defaultValue={chat.label}
          aria-label={t('settings.agent.telegram.chatLabelTooltip')}
          placeholder={t('settings.agent.telegram.chatLabelTooltip')}
          onBlur={(e) => {
            const label = e.target.value.trim();
            if (label !== chat.label) change((a) => setChatLabel(a, id, label));
          }}
          style={{ flex: '0 1 180px' }}
        />
        <span>({t(group ? 'settings.agent.telegram.group' : 'settings.agent.telegram.private')}) <code>{id}</code></span>
        <span style={{ flex: 1 }} />
        {chat.needsReview ? (
          <button type="button" className="tg-btn tg-btn-sm tg-btn-primary" onClick={() => change((a) => confirmChat(a, id))}>
            {t('settings.agent.telegram.confirmChat')}
          </button>
        ) : (
          <>
            <label style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
              <input type="checkbox" checked={chat.commands} onChange={(e) => { const on = e.target.checked; change((a) => setChatCommands(a, id, on)); }} />
              {t('settings.agent.telegram.allowCommands')}
            </label>
            <button type="button" className="tg-btn tg-btn-sm" disabled={testing || !telegramMirrorTarget(agent, id)} onClick={onTest}>
              {testing ? t('settings.agent.telegram.sending') : t('app.telegram.test')}
            </button>
          </>
        )}
        <button type="button" className="tg-btn tg-btn-sm tg-btn-danger" onClick={onRemove}>{t('settings.agent.telegram.unlink')}</button>
      </div>
      {chat.needsReview && <span className="setting-description" style={{ color: WARN }}>{t('settings.agent.telegram.needsReview')}</span>}
      {agent.telegramRemoteControl && !chat.commands && !chat.needsReview && (
        <span className="setting-description">{t('settings.agent.telegram.commandsOff')}</span>
      )}
      {group && !chat.needsReview && (
        <div style={{ marginTop: 6 }}>
          {!agent.telegramAllowGroups && <div className="setting-description" style={{ color: WARN }}>{t('settings.agent.telegram.groupOff')}</div>}
          {needsSenders(chat)
            ? <div className="setting-description" style={{ color: WARN }}>{t('settings.agent.telegram.needsSenders')}</div>
            : (
              <div style={row}>
                <span className="setting-description">{t('settings.agent.telegram.senders')}</span>
                {senders.map((userId) => (
                  <button key={userId} type="button" className="tg-btn tg-btn-sm" aria-label={fillText(t('settings.agent.telegram.removeSender'), { name: nameOf(userId) })} onClick={() => change((a) => setSender(a, id, userId, false))}>
                    {nameOf(userId)} ×
                  </button>
                ))}
              </div>
            )}
          {(detected?.senders ?? []).filter((s) => !senders.includes(s.id)).map((s) => (
            <button key={s.id} type="button" className="tg-btn tg-btn-sm" style={{ marginTop: 4, marginRight: 6 }} onClick={() => change((a) => setSender(a, id, s.id, true))}>
              {fillText(t('settings.agent.telegram.useSender'), { name: nameOf(s.id) })}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function TelegramSettings({
  visible,
  projects = [],
  onProjectUpdate,
  onTokenChange,
  onSwitchesChange,
  onShowButtonChange,
  onDetecting,
  receiveError = null,
  onOpenUrl,
}: TelegramSettingsProps) {
  const { config, updateConfig } = useConfig();
  const { t } = useTranslation();
  const agent: TelegramAgent = config.agent;
  const { telegramEnabled, telegramMirrorCommands, telegramMirrorOutput, telegramRemoteControl } = agent;

  /** null = not read yet. */
  const [token, setToken] = useState<string | null>(null);
  const [wizardStep, setWizardStep] = useState<1 | 2 | 3 | 4 | null>(null);
  const [tokenInput, setTokenInput] = useState('');
  const [tokenShow, setTokenShow] = useState(false);
  const [tokenBusy, setTokenBusy] = useState(false);
  const [tokenError, setTokenError] = useState<string | null>(null);
  const [replacing, setReplacing] = useState(false);
  const [bot, setBot] = useState('');
  const [connection, setConnection] = useState<'connected' | 'disconnected' | 'checking'>('checking');
  const [stats, setStats] = useState<Stats>(NO_STATS);
  const [detected, setDetected] = useState<DetectedChat[]>([]);
  const [detecting, setDetecting] = useState(false);
  const [detectMessage, setDetectMessage] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [testing, setTesting] = useState('');
  const [testMessage, setTestMessage] = useState<string | null>(null);
  const [wizardChat, setWizardChat] = useState('');
  const [askRemote, setAskRemote] = useState(false);
  const askRef = useRef<HTMLButtonElement>(null);
  const loadedRef = useRef(false);
  const nextOffsetRef = useRef(0);
  /** The token now: a Detect sent with an earlier one can answer up to 25 s later. */
  const tokenRef = useRef('');

  const applyToken = (tok: string) => {
    if (tok !== tokenRef.current) {
      // Another bot numbers its messages differently and knows other chats.
      nextOffsetRef.current = 0;
      setDetected([]);
      setDetectMessage(null);
    }
    tokenRef.current = tok;
    setToken(tok);
  };

  const change: Change = (fn) => updateConfig((prev) => ({ ...prev, agent: { ...prev.agent, ...fn(prev.agent) } }));

  const addStats = (sent: number, received: number) => {
    const next = { sent: stats.sent + sent, received: stats.received + received, lastMessageAt: new Date().toISOString() };
    setStats(next);
    void kvSetJSON(STATS_KEY, next);
  };

  const ping = async (tok: string) => {
    if (!isTauri()) {
      setConnection('disconnected');
      return;
    }
    setConnection('checking');
    setError(null);
    try {
      const me = await invoke<{ username?: string | null; first_name: string }>('telegram_verify_bot_token_any', { botToken: tok });
      setBot(me.username ? `@${me.username}` : me.first_name);
      setConnection('connected');
    } catch (e) {
      setConnection('disconnected');
      setError(telegramErrorText(e, tok));
    }
  };

  useEffect(() => {
    if (!visible || loadedRef.current) return;
    loadedRef.current = true;
    void (async () => {
      const saved = await kvGetJSON<Partial<Stats> | null>(STATS_KEY, null);
      setStats({ ...NO_STATS, ...saved });
      const tok = ((await kvGet(TOKEN_KEY)) || '').trim();
      applyToken(tok);
      setWizardStep(tok ? null : 1);
      if (tok) await ping(tok);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible]);

  useEffect(() => {
    if (!visible) return;
    onSwitchesChange?.({ telegramEnabled, telegramMirrorCommands, telegramMirrorOutput, telegramRemoteControl });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, telegramEnabled, telegramMirrorCommands, telegramMirrorOutput, telegramRemoteControl]);

  useEffect(() => {
    if (askRemote) askRef.current?.focus();
  }, [askRemote]);

  if (!visible) return null;

  const saveToken = async () => {
    const tok = tokenInput.trim();
    if (!tok) return setTokenError(t('settings.agent.token.pastePrompt'));
    if (!isTauri()) return setTokenError(t('settings.common.tauriOnly'));
    setTokenBusy(true);
    setTokenError(null);
    try {
      const me = await invoke<{ username?: string | null; first_name: string }>('telegram_verify_bot_token_any', { botToken: tok });
      // Remote control left on in the config (reset database, config shared with another build) must
      // not start with the first token: it is turned on only through the confirmation below.
      if (!token) change((a) => setRemoteControl(a, false));
      if (!(await storeToken(tok))) {
        setTokenError(t('settings.agent.telegram.tokenNotSaved'));
        return;
      }
      applyToken(tok);
      setBot(me.username ? `@${me.username}` : me.first_name);
      setConnection('connected');
      setError(null);
      setConflict(false);
      setTokenInput('');
      setTokenShow(false);
      setReplacing(false);
      if (wizardStep) setWizardStep(3);
      onTokenChange?.(tok);
    } catch (e) {
      setTokenError(telegramErrorText(e, tok));
    } finally {
      setTokenBusy(false);
    }
  };

  const clearToken = async () => {
    // The switches first: they must be off even when the delete below fails.
    change(() => TOKEN_CLEARED);
    onTokenChange?.('');
    setAskRemote(false);
    setTokenError(null);
    if (!(await storeToken(''))) {
      setTokenError(t('settings.agent.telegram.tokenNotDeleted'));
      return;
    }
    applyToken('');
    setBot('');
    setError(null);
    setConflict(false);
    setReplacing(false);
    setTokenInput('');
    setWizardStep(1);
  };

  const detect = async () => {
    if (!token) return;
    if (!isTauri()) return setDetectMessage(t('settings.common.tauriOnly'));
    setDetecting(true);
    setConflict(false);
    setDetectMessage(t('settings.agent.telegram.detecting'));
    onDetecting?.(true);
    try {
      const res = await invoke<{ updates: TelegramIncoming[]; next_offset: number }>('telegram_get_updates_any', { botToken: token, offset: nextOffsetRef.current });
      if (tokenRef.current !== token) return;
      nextOffsetRef.current = res.next_offset;
      const chats = mergeDetectedChats(detected, res.updates);
      setDetected(chats);
      setDetectMessage(chats.length > 0 ? fillText(t('settings.agent.telegram.chatsDetected'), { count: chats.length }) : t('settings.agent.telegram.noChatsDetected'));
      if (res.updates.length > 0) addStats(0, res.updates.length);
    } catch (e) {
      if (tokenRef.current !== token) return;
      const text = telegramErrorText(e, token);
      setConflict(isTelegramConflict(text));
      setDetectMessage(isTelegramConflict(text) ? null : text);
    } finally {
      setDetecting(false);
      onDetecting?.(false);
    }
  };

  const sendTest = async (chatId: string) => {
    if (!token) return;
    if (!isTauri()) return setTestMessage(t('settings.common.tauriOnly'));
    setTesting(chatId);
    setTestMessage(null);
    try {
      await invoke('telegram_send_message_with_token', {
        botToken: token,
        chatId,
        text: `BBARIT Terminal connection test complete! (${new Date().toLocaleTimeString()})`,
        replyMarkupJson: null,
      });
      addStats(1, 0);
      setTestMessage(t('settings.agent.telegram.testSent'));
    } catch (e) {
      setTestMessage(telegramErrorText(e, token));
    } finally {
      setTesting('');
    }
  };

  /** A chat belongs to one project: messages from it go to the first project that has it. */
  const linkProject = (projectId: string, chatId: string) => {
    for (const p of projects) {
      if (chatId && p.telegramChatId === chatId && p.id !== projectId) onProjectUpdate?.(p.id, { telegramChatId: undefined });
    }
    onProjectUpdate?.(projectId, { telegramChatId: chatId || undefined });
  };

  const unlinkChat = (chatId: string) => {
    change((a) => removeChat(a, chatId));
    for (const p of projects) {
      if (p.telegramChatId === chatId) onProjectUpdate?.(p.id, { telegramChatId: undefined });
    }
  };

  const tokenField = (
    <div className="setting-item">
      <div style={row}>
        <input
          type={tokenShow ? 'text' : 'password'}
          value={tokenInput}
          autoComplete="off"
          spellCheck={false}
          aria-label={t('settings.agent.telegram.botToken')}
          placeholder={t('settings.agent.token.pastePrompt')}
          onChange={(e) => setTokenInput(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && !tokenBusy) void saveToken(); }}
          style={{ flex: '1 1 240px' }}
        />
        <button type="button" className="tg-btn" onClick={() => setTokenShow((v) => !v)}>{t(tokenShow ? 'settings.common.hide' : 'settings.common.show')}</button>
        <button type="button" className="tg-btn tg-btn-primary" disabled={tokenBusy || !tokenInput.trim()} onClick={() => void saveToken()}>
          {t(tokenBusy ? 'settings.agent.telegram.verifying' : 'settings.agent.telegram.verifySave')}
        </button>
      </div>
      <span className="setting-description">{t('settings.agent.telegram.tokenPlain')}</span>
    </div>
  );
  const tokenErrorLine = tokenError && <span className="setting-description" role="alert" style={{ color: DANGER }}>{tokenError}</span>;
  // The bot itself can answer ("Connected") while remote control cannot read its messages.
  const receiving = telegramEnabled && telegramRemoteControl ? receiveError : null;
  const conflictNotice = (conflict || (receiving && isTelegramConflict(receiving))) && (
    <div className="tg-error-log" role="alert" style={{ whiteSpace: 'pre-line', marginBottom: 8 }}>{t('app.telegram.conflict409')}</div>
  );
  const testLine = testMessage && <div className="setting-description" role="status">{testMessage}</div>;
  const groupsSwitch = (
    <Switch id="tg-allow-groups" label={t('settings.agent.telegram.allowGroups')} checked={agent.telegramAllowGroups} onChange={(on) => change((a) => setAllowGroups(a, on))}>
      {t('settings.agent.telegram.allowGroups.desc')}
    </Switch>
  );
  const addChatProps = { t, agent, detected, detecting, message: detectMessage, onDetect: () => void detect() };

  let body: ReactNode;
  if (token === null) {
    body = <span className="setting-description">{t('settings.common.loading')}</span>;
  } else if (wizardStep) {
    body = (
      <div className="tg-wizard" data-testid="telegram-wizard">
        <div className="tg-wizard-progress">
          {[1, 2, 3, 4].map((n) => <span key={n} className={`tg-wizard-step-bar ${n < wizardStep ? 'active' : ''} ${n === wizardStep ? 'current' : ''}`} />)}
          <span className="tg-wizard-step-label">{fillText(t('settings.agent.telegram.stepLabel'), { n: wizardStep })}</span>
        </div>
        <div className="tg-wizard-content">
          <h4>{t((['settings.agent.telegram.step1', 'settings.agent.telegram.step2', 'settings.agent.telegram.step3', 'settings.agent.telegram.step4'] as const)[wizardStep - 1])}</h4>
          {wizardStep === 1 && (
            <>
              <ol style={{ margin: 0, paddingLeft: 20, fontSize: 12, lineHeight: 1.6 }}>
                <li>{t('settings.agent.telegram.guide1')}</li>
                <li>{t('settings.agent.telegram.guide2')}</li>
                <li>{t('settings.agent.telegram.guide3')}</li>
                <li>{t('settings.agent.telegram.guide4')}</li>
              </ol>
              <div className="settings-button-row">
                <button type="button" className="tg-btn" onClick={() => onOpenUrl(BOTFATHER_URL)}>{t('settings.agent.telegram.openBotFather')}</button>
                <button type="button" className="tg-btn tg-btn-primary" onClick={() => setWizardStep(2)}>{t('settings.common.next')}</button>
              </div>
            </>
          )}
          {wizardStep === 2 && (
            <>
              {tokenField}
              {tokenErrorLine}
              <div className="settings-button-row">
                <button type="button" className="tg-btn" onClick={() => setWizardStep(1)}>{t('settings.common.back')}</button>
              </div>
            </>
          )}
          {wizardStep === 3 && (
            <>
              <span className="setting-description">{bot} {t('settings.agent.telegram.step3Desc')}</span>
              {conflictNotice}
              <AddChat {...addChatProps} detectLabel={t('settings.agent.telegram.detect')} onAdd={(chat) => { change((a) => addChat(a, chat)); setWizardChat(chat.chatId); setWizardStep(4); }} />
              {groupsSwitch}
              <div className="settings-button-row">
                <button type="button" className="tg-btn" onClick={() => setWizardStep(2)}>{t('settings.common.back')}</button>
                <button type="button" className="tg-btn" onClick={() => setWizardStep(4)}>{t('settings.common.skip')}</button>
              </div>
            </>
          )}
          {wizardStep === 4 && (
            <>
              <span className="setting-description">
                {wizardChat ? <>{t('settings.agent.telegram.step4Desc')} <code>{wizardChat}</code></> : t('settings.agent.telegram.noChatSelected')}
              </span>
              {testLine}
              <div className="settings-button-row">
                <button type="button" className="tg-btn" onClick={() => setWizardStep(3)}>{t('settings.common.back')}</button>
                <button type="button" className="tg-btn" disabled={!!testing || !telegramMirrorTarget(agent, wizardChat)} onClick={() => void sendTest(wizardChat)}>
                  {t(testing ? 'settings.agent.telegram.sending' : 'settings.agent.telegram.sendTest')}
                </button>
                <button type="button" className="tg-btn tg-btn-primary" onClick={() => { setWizardStep(null); setTestMessage(null); }}>{t('settings.agent.telegram.setupComplete')}</button>
              </div>
            </>
          )}
        </div>
      </div>
    );
  } else {
    const mayTurnOn = hasCommandingChat(agent);
    const usable = agent.telegramAllowedChats.filter((c) => !c.needsReview);
    const showReview = agent.telegramReviewMigratedChats && agent.telegramAllowedChats.some((c) => c.needsReview);
    body = (
      <div className="tg-dashboard" data-testid="telegram-dashboard">
        {conflictNotice}
        {agent.telegramRemoteTurnedOff && (
          <div className="tg-error-log" role="note" style={{ marginBottom: 8 }}>
            <span>{t('settings.agent.telegram.remoteTurnedOff')}</span>
            <span><button type="button" className="tg-btn tg-btn-sm" onClick={() => change(() => ({ telegramRemoteTurnedOff: false }))}>{t('settings.agent.telegram.dismiss')}</button></span>
          </div>
        )}
        <div className="tg-status-card">
          <div className="tg-status-header" style={{ flexWrap: 'wrap' }}>
            <span className={`tg-status-dot ${connection}`} />
            <span role="status">{t(`settings.common.${connection}`)}</span>
            <strong>{bot}</strong>
            <span style={{ flex: 1 }} />
            <button type="button" className="tg-btn tg-btn-sm" disabled={connection === 'checking'} onClick={() => void ping(token)}>
              {t(connection === 'checking' ? 'settings.agent.telegram.pinging' : 'settings.agent.telegram.pingTest')}
            </button>
          </div>
          {receiving && (
            <div className="setting-description" role="status" data-testid="telegram-receive-error" style={{ color: DANGER }}>
              {fillText(t('settings.agent.telegram.receivingFailed'), { error: receiving })}
            </div>
          )}
          <div className="tg-stats-row setting-description">
            {t('settings.agent.telegram.sent')} {stats.sent} · {t('settings.agent.telegram.received')} {stats.received}
            {stats.lastMessageAt && <> · {t('settings.agent.telegram.lastLabel')} {new Date(stats.lastMessageAt).toLocaleString()}</>}
            {' '}{t('settings.agent.telegram.statsNote')}
          </div>
          {error && <div className="tg-error-log setting-description" role="alert">{error}</div>}
        </div>

        <Switch id="tg-enabled" label={t('settings.agent.telegram.enabled')} checked={telegramEnabled} onChange={(on) => change(() => ({ telegramEnabled: on }))}>
          {t('settings.agent.telegram.enabled.desc')}
        </Switch>
        <div style={telegramEnabled ? undefined : { opacity: 0.5 }} data-testid="telegram-switches">
          <Switch id="tg-mirror-output" label={t('settings.agent.telegram.mirrorOutput')} checked={telegramMirrorOutput} onChange={(on) => change(() => ({ telegramMirrorOutput: on }))}>
            {t('settings.agent.telegram.mirrorOutput.desc')}
          </Switch>
          <Switch id="tg-mirror-commands" label={t('settings.agent.telegram.mirrorCommands')} checked={telegramMirrorCommands} onChange={(on) => change(() => ({ telegramMirrorCommands: on }))}>
            {t('settings.agent.telegram.mirrorCommands.desc')}
          </Switch>
          <Switch
            id="tg-remote-control"
            label={t('settings.agent.telegram.remoteControl')}
            checked={telegramRemoteControl}
            // Off is always possible; on needs a chat that may command.
            disabled={!telegramRemoteControl && !mayTurnOn}
            onChange={(on) => { if (on) setAskRemote(true); else change((a) => setRemoteControl(a, false)); }}
          >
            {t('settings.agent.telegram.remoteControl.desc')}
            {!mayTurnOn && <span style={{ display: 'block', color: WARN }}>{t('settings.agent.telegram.remoteNeedsChat')}</span>}
          </Switch>
          {askRemote && mayTurnOn && !telegramRemoteControl && (
            <div
              className="tg-manual-settings"
              role="alertdialog"
              aria-label={t('settings.agent.telegram.turnOnRemote')}
              aria-describedby="tg-remote-warning"
              style={{ marginBottom: 14 }}
              onKeyDown={(e) => {
                if (e.key !== 'Escape') return;
                e.stopPropagation();
                setAskRemote(false);
              }}
            >
              <ul id="tg-remote-warning" style={{ margin: 0, paddingLeft: 18, fontSize: 12, lineHeight: 1.6, color: WARN }}>
                <li>{t('settings.agent.telegram.remoteWarnCommands')}</li>
                <li>{t('settings.agent.telegram.remoteWarnStolen')}</li>
              </ul>
              <div className="settings-button-row">
                <button type="button" className="tg-btn tg-btn-danger" onClick={() => { change((a) => setRemoteControl(a, true)); setAskRemote(false); }}>{t('settings.agent.telegram.turnOnRemote')}</button>
                <button ref={askRef} type="button" className="tg-btn" onClick={() => setAskRemote(false)}>{t('common.cancel')}</button>
              </div>
            </div>
          )}
          {groupsSwitch}
          <Switch
            id="tg-show-button"
            label={t('settings.agent.telegram.showButton')}
            checked={config.terminal.showTelegramControls === true}
            onChange={(on) => {
              updateConfig((prev) => ({ ...prev, terminal: { ...prev.terminal, showTelegramControls: on } }));
              onShowButtonChange?.(on);
            }}
          >
            {t('settings.agent.telegram.showButton.desc')}
          </Switch>
        </div>

        <h4 style={{ margin: '8px 0 4px' }}>{t('settings.agent.telegram.allowedChats')}</h4>
        {showReview && <div className="tg-error-log setting-description" role="note" style={{ color: WARN }}>{t('settings.agent.telegram.reviewNotice')}</div>}
        {agent.telegramAllowedChats.length === 0 && <span className="setting-description">{t('settings.agent.telegram.noConnectedChats')}</span>}
        {agent.telegramAllowedChats.map((chat) => (
          <ChatRow
            key={chat.chatId}
            t={t}
            agent={agent}
            chat={chat}
            detected={detected.find((d) => d.chatId === chat.chatId)}
            testing={testing === chat.chatId}
            change={change}
            onTest={() => void sendTest(chat.chatId)}
            onRemove={() => unlinkChat(chat.chatId)}
          />
        ))}
        {testLine}
        <AddChat {...addChatProps} detectLabel={t('settings.agent.telegram.detectNew')} onAdd={(chat) => change((a) => addChat(a, chat))} />

        {projects.length > 0 && (
          <>
            <h4 style={{ margin: '8px 0 4px' }}>{t('settings.agent.telegram.projectChats')}</h4>
            <span className="setting-description">{t('settings.agent.telegram.projectChats.desc')}</span>
            {projects.map((p) => {
              const current = p.telegramChatId || '';
              return (
                <div key={p.id} style={{ ...row, justifyContent: 'space-between' }}>
                  <label htmlFor={`tg-project-${p.id}`}>{p.displayName}</label>
                  <select id={`tg-project-${p.id}`} value={current} onChange={(e) => linkProject(p.id, e.target.value)}>
                    <option value="">{t('settings.common.none')}</option>
                    {current && !usable.some((c) => c.chatId === current) && (
                      <option value={current} disabled>{fillText(t('settings.agent.telegram.chatNotAllowed'), { id: current })}</option>
                    )}
                    {usable.map((c) => <option key={c.chatId} value={c.chatId}>{c.label ? `${c.label} (${c.chatId})` : c.chatId}</option>)}
                  </select>
                </div>
              );
            })}
          </>
        )}

        <h4 style={{ margin: '8px 0 4px' }}>{t('settings.agent.telegram.botToken')}</h4>
        <div style={row}>
          <span className="setting-description">{t('settings.common.configured')} · {t('settings.agent.telegram.tokenPlain')}</span>
          <span style={{ flex: 1 }} />
          <button type="button" className="tg-btn tg-btn-sm" aria-expanded={replacing} onClick={() => { setReplacing((v) => !v); setTokenInput(''); setTokenError(null); }}>{t('settings.agent.telegram.replace')}</button>
          <button type="button" className="tg-btn tg-btn-sm tg-btn-danger" title={t('settings.agent.token.deleteTooltip')} onClick={() => void clearToken()}>{t('settings.agent.telegram.clear')}</button>
        </div>
        {replacing && tokenField}
        {tokenErrorLine}
      </div>
    );
  }

  return (
    <div className="settings-section" data-testid="telegram-settings">
      <div className="settings-group">
        <h3>{t('settings.agent.telegram')}</h3>
        <span className="setting-description" style={{ display: 'block', marginBottom: 8 }}>{t('settings.agent.telegram.intro')}</span>
        {body}
      </div>
    </div>
  );
}
