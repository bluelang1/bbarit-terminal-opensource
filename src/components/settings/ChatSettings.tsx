/**
 * Settings → Remote → Discord / Slack: bot token, switches, the allowed channels with the people who
 * may command in each, and the project a channel is linked to. The same screen for both services.
 *
 * Writes go the way TelegramSettings.tsx explains: a functional `updateConfig` with only the changed
 * keys (chatSettingsModel.ts), kept by Settings' save-on-close (`keepChatSettings`), and App gets the
 * switches it copies through `onSwitchesChange`.
 *
 * There are no mirror switches: nothing sends a tab's output or commands to Discord or Slack yet.
 */

import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { useConfig } from '../../config/ConfigContext';
import { kvGet } from '../../hooks/useKV';
import { useTranslation } from '../../i18n';
import { fillText } from '../../terminal/agentBoardStorage';
import { hasCommander, type ChatAllowedChannel, type ChatService } from '../../terminal/chatAccess';
import { fetchSlackChannels, type SlackChannel } from '../../terminal/slackChannels';
import {
  addChannel,
  addChannelProblem,
  addUser,
  addUserProblem,
  chatErrorText,
  chatStatus,
  commandTarget,
  linkedProjects,
  projectChannel,
  projectLink,
  readChat,
  removeChannel,
  removeUser,
  setChannelCommands,
  setChannelLabel,
  setEnabled,
  setRemoteControl,
  tokenCleared,
  unlistedLinks,
  type ChatAgent,
  type ChatPatch,
  type ChatProject,
  type ChatProjectLink,
  type ChatSwitches,
} from './chatSettingsModel';
import { DANGER, Switch, WARN, row, storeToken } from './remoteSettingsShared';

const NAME = { discord: 'Discord', slack: 'Slack' } as const;
const TOKEN_KEY = { discord: 'octo-discord-bot-token', slack: 'octo-slack-bot-token' } as const;

type T = ReturnType<typeof useTranslation>['t'];
type Change = (change: (agent: ChatAgent) => ChatPatch) => void;

/** The bot's name, asked with this token. Throws with the service's reason. */
async function askBotName(service: ChatService, botToken: string): Promise<string> {
  if (service === 'discord') return (await invoke<{ username: string }>('discord_verify_bot_token', { botToken })).username;
  const me = await invoke<{ user: string; team: string }>('slack_verify_token', { botToken });
  return `${me.user} (${me.team})`;
}

export interface ChatSettingsProps {
  service: ChatService;
  /** Is the Remote tab the one on screen? */
  visible: boolean;
  projects?: readonly ChatProject[];
  onProjectUpdate?: (projectId: string, updates: ChatProjectLink) => void;
  onTokenChange?: (token: string) => void;
  /** App keeps its own copy of these switches. */
  onSwitchesChange?: (switches: ChatSwitches) => void;
  /** Why the last read failed (without the bot token); null = it works. */
  receiveError?: string | null;
}

/** A channel's name. Saved on Enter, on leaving the field, and when it goes away (Settings closed with Esc). */
function NameInput({ value, label, onSave }: { value: string; label: string; onSave: (name: string) => void }) {
  /** null = not being edited. */
  const [draft, setDraft] = useState<string | null>(null);
  const saveRef = useRef(() => {});
  saveRef.current = () => {
    if (draft !== null && draft.trim() !== value) onSave(draft.trim());
  };
  useEffect(() => () => saveRef.current(), []);
  const finish = () => {
    saveRef.current();
    setDraft(null);
  };
  return (
    <input
      type="text"
      value={draft ?? value}
      aria-label={label}
      placeholder={label}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={finish}
      onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) finish(); }}
      style={{ flex: '0 1 180px' }}
    />
  );
}

function ChannelRow({ t, service, channel, projects, change, onLink, onRemove }: {
  t: T;
  service: ChatService;
  channel: ChatAllowedChannel;
  projects: readonly ChatProject[];
  change: Change;
  /** '' as the channel = unlink that project. */
  onLink: (projectId: string, channelId: string) => void;
  onRemove: () => void;
}) {
  const [userId, setUserId] = useState('');
  const [error, setError] = useState<string | null>(null);
  const id = channel.channelId;
  const label = channel.label ?? '';
  const linked = linkedProjects(service, projects, id);
  const target = commandTarget(service, projects, id);
  const targetText = target && fillText(
    t(target.tab ? 'settings.agent.chat.commandsToTab' : target.hasTerminal ? 'settings.agent.chat.commandsTo' : 'settings.agent.chat.noTerminal'),
    { project: target.project.displayName, tab: target.tab?.name ?? '' },
  );
  const add = () => {
    const problem = addUserProblem(service, channel, userId);
    setError(problem && t(problem === 'invalid' ? `settings.agent.${service}.userInvalid` : 'settings.agent.telegram.alreadyAllowed'));
    if (problem) return;
    change((a) => addUser(service, a, id, userId));
    setUserId('');
  };
  return (
    <div className="tg-chat-card" role="group" aria-label={label || id} data-testid={`${service}-channel-${id}`}>
      <div style={row}>
        <NameInput value={label} label={t('settings.agent.chat.label')} onSave={(next) => change((a) => setChannelLabel(service, a, id, next))} />
        <code>{id}</code>
        <span style={{ flex: 1 }} />
        <label style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
          <input type="checkbox" checked={channel.commands} onChange={(e) => { const on = e.target.checked; change((a) => setChannelCommands(service, a, id, on)); }} />
          {t('settings.agent.telegram.allowCommands')}
        </label>
        <button type="button" className="tg-btn tg-btn-sm tg-btn-danger" onClick={onRemove}>{t('settings.agent.chat.remove')}</button>
      </div>
      {!channel.commands && <div className="setting-description">{t('settings.agent.chat.commandsOff')}</div>}
      <div style={{ ...row, marginTop: 6 }}>
        <span className="setting-description">{t('settings.agent.telegram.senders')}</span>
        {channel.allowedUserIds.map((user) => (
          <button key={user} type="button" className="tg-btn tg-btn-sm" aria-label={fillText(t('settings.agent.telegram.removeSender'), { name: user })} onClick={() => change((a) => removeUser(service, a, id, user))}>
            {user} ×
          </button>
        ))}
        <input
          type="text"
          value={userId}
          aria-label={t('settings.agent.chat.userId')}
          placeholder={t('settings.agent.chat.userId')}
          onChange={(e) => { setUserId(e.target.value); setError(null); }}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) add(); }}
          style={{ flex: '0 1 200px' }}
        />
        <button type="button" className="tg-btn tg-btn-sm" disabled={!userId.trim()} onClick={add}>{t('settings.agent.chat.addUser')}</button>
      </div>
      {error && <div className="setting-description" role="alert" style={{ color: DANGER }}>{error}</div>}
      {channel.allowedUserIds.length === 0 && (
        <div className="setting-description" style={{ color: WARN }}>{t('settings.agent.chat.nobody')} {t(`settings.agent.${service}.userHint`)}</div>
      )}
      <div style={{ ...row, marginTop: 6 }}>
        <label className="setting-description" htmlFor={`${service}-link-${id}`}>{t('settings.agent.chat.project')}</label>
        {linked.map((p) => (
          <button key={p.id} type="button" className="tg-btn tg-btn-sm" aria-label={fillText(t('settings.agent.chat.unlinkProject'), { project: p.displayName })} onClick={() => onLink(p.id, '')}>
            {p.displayName} ×
          </button>
        ))}
        <select id={`${service}-link-${id}`} value="" onChange={(e) => onLink(e.target.value, id)}>
          <option value="">{t('settings.agent.chat.linkProject')}</option>
          {projects.filter((p) => !linked.includes(p)).map((p) => {
            const other = projectChannel(service, p);
            return (
              <option key={p.id} value={p.id}>
                {other ? fillText(t('settings.agent.chat.projectTaken'), { project: p.displayName, channel: other }) : p.displayName}
              </option>
            );
          })}
        </select>
      </div>
      {!target && <div className="setting-description" style={{ color: WARN }}>{t('settings.agent.chat.notLinked')}</div>}
      {targetText && (
        <div className="setting-description" style={target.hasTerminal ? undefined : { color: WARN }}>
          {targetText}
          {linked.length > 1 && !target.tab && ` ${t('settings.agent.chat.firstProject')}`}
        </div>
      )}
    </div>
  );
}

export function ChatSettings({
  service,
  visible,
  projects = [],
  onProjectUpdate,
  onTokenChange,
  onSwitchesChange,
  receiveError = null,
}: ChatSettingsProps) {
  const { config, updateConfig } = useConfig();
  const { t } = useTranslation();
  const agent: ChatAgent = config.agent;
  const { discordEnabled, discordRemoteControl, slackEnabled, slackRemoteControl } = agent;
  const { enabled, remoteControl, channels } = readChat(service, agent);

  /** null = not read yet. */
  const [token, setToken] = useState<string | null>(null);
  const [tokenInput, setTokenInput] = useState('');
  const [tokenShow, setTokenShow] = useState(false);
  const [tokenBusy, setTokenBusy] = useState(false);
  const [tokenMessage, setTokenMessage] = useState<{ text: string; error: boolean } | null>(null);
  const [channelId, setChannelId] = useState('');
  const [channelLabel, setChannelLabelInput] = useState('');
  const [channelError, setChannelError] = useState<string | null>(null);
  const [slackChannels, setSlackChannels] = useState<SlackChannel[] | null>(null);
  const [fetching, setFetching] = useState(false);
  const loadedRef = useRef(false);

  useEffect(() => {
    if (!visible || loadedRef.current) return;
    loadedRef.current = true;
    void kvGet(TOKEN_KEY[service]).then((saved) => setToken((saved || '').trim()));
  }, [visible, service]);

  useEffect(() => {
    if (!visible) return;
    onSwitchesChange?.({ discordEnabled, discordRemoteControl, slackEnabled, slackRemoteControl });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, discordEnabled, discordRemoteControl, slackEnabled, slackRemoteControl]);

  if (!visible) return null;

  const name = NAME[service];
  const change: Change = (fn) => updateConfig((prev) => ({ ...prev, agent: { ...prev.agent, ...fn(prev.agent) } }));
  const fail = (text: string) => setTokenMessage({ text, error: true });

  const verify = async (tok: string, note = '') => {
    try {
      setTokenMessage({ text: fillText(t('settings.agent.chat.botOk'), { name: await askBotName(service, tok) }) + note, error: false });
    } catch (e) {
      fail(chatErrorText(e, tok) + note);
    }
  };

  /** One token action at a time; none of them works in a plain browser. */
  const withToken = async (action: () => Promise<void>) => {
    if (!isTauri()) return fail(t('settings.common.tauriOnly'));
    setTokenBusy(true);
    setTokenMessage(null);
    try {
      await action();
    } finally {
      setTokenBusy(false);
    }
  };

  const saveToken = () => withToken(async () => {
    const tok = tokenInput.trim();
    // Remote control left on in the config (reset database, config shared with another build) must
    // not start with the first token.
    const turnOff = !token && remoteControl;
    const note = turnOff ? ` ${t('settings.agent.chat.remoteTurnedOff')}` : '';
    if (turnOff) change(() => setRemoteControl(service, false));
    if (!(await storeToken(TOKEN_KEY[service], tok))) return fail(t('settings.agent.telegram.tokenNotSaved') + note);
    setToken(tok);
    setTokenInput('');
    setTokenShow(false);
    setSlackChannels(null);
    onTokenChange?.(tok);
    await verify(tok, note);
  });

  const clearToken = () => withToken(async () => {
    setTokenShow(false); // or the next token pasted would be readable
    // The switches first: they must be off even when the delete below fails.
    change(() => tokenCleared(service));
    onTokenChange?.('');
    if (!(await storeToken(TOKEN_KEY[service], ''))) return fail(fillText(t('settings.agent.chat.tokenNotDeleted'), { service: name }));
    setToken('');
    setTokenInput('');
    setSlackChannels(null);
  });

  const add = (id: string, label: string) => {
    const problem = addChannelProblem(service, agent, id);
    setChannelError(problem && t(problem === 'invalid' ? `settings.agent.${service}.channelInvalid` : problem === 'dm' ? 'settings.agent.slack.channelDm' : 'settings.agent.telegram.alreadyAllowed'));
    if (problem) return;
    change((a) => addChannel(service, a, id, label));
    setChannelId('');
    setChannelLabelInput('');
  };

  const fetchChannels = async () => {
    if (!token) return;
    setFetching(true);
    setChannelError(null);
    try {
      setSlackChannels(await fetchSlackChannels(token));
    } catch (e) {
      setChannelError(chatErrorText(e, token));
    } finally {
      setFetching(false);
    }
  };

  const link = (projectId: string, id: string) => onProjectUpdate?.(projectId, projectLink(service, id));

  const status = chatStatus(service, agent, projects, !!token);
  const running = status.kind === 'reading' || status.kind === 'nothing';
  const addOnEnter = (e: KeyboardEvent) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) add(channelId, channelLabel); };

  return (
    <div className="settings-section" data-testid={`${service}-settings`} data-guide={service === 'discord' ? 'chat-remote' : undefined}>
      <div className="settings-group">
        <h3>{name}</h3>
        <span className="setting-description" style={{ display: 'block', marginBottom: 8 }}>{fillText(t('settings.agent.chat.intro'), { service: name })}</span>
        {token === null ? <span className="setting-description">{t('settings.common.loading')}</span> : (
          <>
            <div className="tg-status-card">
              <div role="status" data-testid={`${service}-status`}>
                {fillText(t(`settings.agent.chat.status.${status.kind}`), { count: status.count })}
                {status.noTerminal > 0 && ` ${fillText(t('settings.agent.chat.status.noTerminal'), { count: status.noTerminal })}`}
              </div>
              {running && receiveError && (
                <div className="setting-description" role="alert" style={{ color: DANGER }}>
                  {fillText(t('settings.agent.telegram.receivingFailed'), { error: receiveError })}
                </div>
              )}
            </div>

            <div className="setting-item">
              <label htmlFor={`${service}-token`}>{t('settings.agent.telegram.botToken')}</label>
              <div style={row}>
                <input
                  id={`${service}-token`}
                  type={tokenShow ? 'text' : 'password'}
                  value={tokenInput}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder={t(token ? 'settings.common.configuredPlaceholder' : `settings.agent.${service}.pasteToken`)}
                  onChange={(e) => setTokenInput(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter' && !tokenBusy && tokenInput.trim()) void saveToken(); }}
                  style={{ flex: '1 1 240px' }}
                />
                <button type="button" className="tg-btn" onClick={() => setTokenShow((v) => !v)}>{t(tokenShow ? 'settings.common.hide' : 'settings.common.show')}</button>
                <button type="button" className="tg-btn tg-btn-primary" disabled={tokenBusy || !tokenInput.trim()} onClick={() => void saveToken()}>{t('settings.agent.telegram.save')}</button>
                <button type="button" className="tg-btn" disabled={tokenBusy || !(tokenInput.trim() || token)} onClick={() => void withToken(() => verify(tokenInput.trim() || token))}>
                  {t(tokenBusy ? 'settings.agent.telegram.verifying' : 'settings.agent.telegram.verify')}
                </button>
                <button type="button" className="tg-btn tg-btn-danger" disabled={tokenBusy || !token} onClick={() => void clearToken()}>{t('settings.agent.telegram.clear')}</button>
              </div>
              {tokenMessage && (
                <span className="setting-description" role={tokenMessage.error ? 'alert' : 'status'} style={tokenMessage.error ? { color: DANGER } : undefined}>{tokenMessage.text}</span>
              )}
              <span className="setting-description">{t('settings.agent.telegram.tokenPlain')}</span>
            </div>

            <Switch id={`${service}-enabled`} label={t('settings.agent.telegram.enabled')} checked={enabled} onChange={(on) => change(() => setEnabled(service, on))}>
              {t('settings.agent.chat.enabled.desc')}{service === 'slack' && ` ${t('settings.agent.slack.hubNote')}`}
            </Switch>
            <div style={enabled ? undefined : { opacity: 0.5 }}>
              <Switch id={`${service}-remote-control`} label={t('settings.agent.telegram.remoteControl')} checked={remoteControl} onChange={(on) => change(() => setRemoteControl(service, on))}>
                {t('settings.agent.chat.remoteControl.desc')}
                {remoteControl && !channels.some(hasCommander) && (
                  <span style={{ display: 'block', color: WARN }}>{t('settings.agent.chat.remoteNobody')}</span>
                )}
              </Switch>
            </div>

            <h4 style={{ margin: '8px 0 4px' }}>{t('settings.agent.chat.channels')}</h4>
            {channels.length === 0 && <span className="setting-description">{t('settings.agent.chat.noChannels')}</span>}
            {channels.map((channel) => (
              <ChannelRow
                key={channel.channelId}
                t={t}
                service={service}
                channel={channel}
                projects={projects}
                change={change}
                onLink={link}
                // The project links stay: they are not access, and the Hub feed uses Slack's.
                onRemove={() => change((a) => removeChannel(service, a, channel.channelId))}
              />
            ))}
            <div className="setting-item">
              <div style={row}>
                <input
                  type="text"
                  value={channelId}
                  aria-label={t('settings.agent.chat.channelId')}
                  placeholder={t('settings.agent.chat.channelId')}
                  onChange={(e) => { setChannelId(e.target.value); setChannelError(null); }}
                  onKeyDown={addOnEnter}
                  style={{ flex: '0 1 200px' }}
                />
                <input
                  type="text"
                  value={channelLabel}
                  aria-label={t('settings.agent.chat.newLabel')}
                  placeholder={t('settings.agent.chat.label')}
                  onChange={(e) => setChannelLabelInput(e.target.value)}
                  onKeyDown={addOnEnter}
                  style={{ flex: '0 1 180px' }}
                />
                <button type="button" className="tg-btn" disabled={!channelId.trim()} onClick={() => add(channelId, channelLabel)}>{t('settings.agent.chat.addChannel')}</button>
                {service === 'slack' && (
                  <button type="button" className="tg-btn" disabled={fetching || !token} onClick={() => void fetchChannels()}>
                    {t(fetching ? 'settings.integrations.slack.fetching' : 'settings.integrations.slack.fetchChannels')}
                  </button>
                )}
              </div>
              {slackChannels && (
                <select
                  value=""
                  aria-label={t('settings.integrations.slack.selectChannel')}
                  onChange={(e) => add(e.target.value, `#${slackChannels.find((c) => c.id === e.target.value)?.name ?? ''}`)}
                >
                  <option value="">{t('settings.integrations.slack.selectChannel')}</option>
                  {slackChannels
                    .filter((c) => !channels.some((listed) => listed.channelId === c.id))
                    .map((c) => <option key={c.id} value={c.id}>#{c.name} ({c.id})</option>)}
                </select>
              )}
              {channelError && <span className="setting-description" role="alert" style={{ color: DANGER }}>{channelError}</span>}
              <span className="setting-description">{t(`settings.agent.${service}.channelHint`)}</span>
            </div>
            {unlistedLinks(service, agent, projects).map((p) => {
              const id = projectChannel(service, p);
              return (
                <div key={p.id} style={row}>
                  <span className="setting-description" style={{ color: WARN }}>{fillText(t('settings.agent.chat.unlisted'), { project: p.displayName, channel: id })}</span>
                  <button type="button" className="tg-btn tg-btn-sm" onClick={() => add(id, '')}>{t('settings.agent.chat.addChannel')}</button>
                  <button type="button" className="tg-btn tg-btn-sm tg-btn-danger" onClick={() => link(p.id, '')}>{t('settings.agent.telegram.unlink')}</button>
                </div>
              );
            })}
          </>
        )}
      </div>
    </div>
  );
}
