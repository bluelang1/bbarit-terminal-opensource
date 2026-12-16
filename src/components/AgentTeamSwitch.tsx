// Settings group "Agent team" (config.json `agents.enabled`, `agents.leadPhrase`,
// src/terminal/agentTeamSwitch.ts): one switch for the app's own agent team — child agents in
// tabs, the team board and tasks, the team status view — and the phrase that starts lead mode
// (the bundled UserPromptSubmit hook reads it live), and the wrap-up budget per task
// (`agents.budget`, src/terminal/agentBudget.ts). Rendered in the agent tab of SettingsPanel,
// above "Agent team board". Agents cannot read or change any of them through `config get|set`
// (PROTECTED_CONFIG_PATHS).

import { useEffect, useState } from 'react';
import { useConfig } from '../config/ConfigContext';
import { useTranslation } from '../i18n';
import { agentTeamEnabled, normalizeLeadPhrase, readLeadPhrase } from '../terminal/agentTeamSwitch';
import { AGENT_BUDGET_BOUNDS, normalizeAgentBudgets, type AgentBudgets } from '../terminal/agentBudget';

export function AgentTeamSwitch() {
  const { config, updateConfig } = useConfig();
  const { t } = useTranslation();
  const on = agentTeamEnabled(config.agents);
  const saved = readLeadPhrase(config.agents);
  const [draft, setDraft] = useState(saved);
  useEffect(() => { setDraft(saved); }, [saved]);
  const check = normalizeLeadPhrase(draft);
  const save = () => {
    if (!check.ok) return;
    setDraft(check.value);
    if (check.value !== saved) updateConfig((prev) => ({ ...prev, agents: { ...prev.agents, leadPhrase: check.value } }));
  };
  return (
    <div className="settings-group">
      <h3>{t('settings.agentTeam.title')}</h3>
      <div className="setting-item toggle">
        <label htmlFor="settings-agent-team-enabled">{t('settings.agentTeam.enabled')}</label>
        <input
          id="settings-agent-team-enabled"
          type="checkbox"
          checked={on}
          onChange={(e) => {
            const enabled = e.target.checked;
            updateConfig((prev) => ({ ...prev, agents: { ...prev.agents, enabled } }));
          }}
        />
        <span className="setting-description">{t('settings.agentTeam.enabled.desc')}</span>
        <span className="setting-description">{t('settings.agentTeam.enabled.running')}</span>
      </div>
      <div className="setting-item">
        <label htmlFor="settings-agent-lead-phrase">{t('settings.agentTeam.leadPhrase')}</label>
        <input
          id="settings-agent-lead-phrase"
          type="text"
          value={draft}
          maxLength={120}
          disabled={!on}
          aria-invalid={!check.ok}
          aria-describedby="settings-agent-lead-phrase-desc"
          onChange={(e) => setDraft(e.target.value)}
          onBlur={save}
          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); save(); } }}
        />
        <span id="settings-agent-lead-phrase-desc" className="setting-description">{t('settings.agentTeam.leadPhrase.desc')}</span>
        {!check.ok && (
          <span className="setting-description" role="alert">
            {t(check.error === 'chars' ? 'settings.agentTeam.leadPhrase.badChars' : 'settings.agentTeam.leadPhrase.badLength')}
          </span>
        )}
      </div>
      <AgentBudgetFields disabled={!on} />
    </div>
  );
}

type BudgetLabel = 'settings.agentTeam.budget.requests' | 'settings.agentTeam.budget.contextTokens' | 'settings.agentTeam.budget.minutes';
const BUDGET_FIELDS: Array<{ key: keyof AgentBudgets; label: BudgetLabel; step: number }> = [
  { key: 'requests', label: 'settings.agentTeam.budget.requests', step: 5 },
  { key: 'contextTokens', label: 'settings.agentTeam.budget.contextTokens', step: 10_000 },
  { key: 'minutes', label: 'settings.agentTeam.budget.minutes', step: 5 },
];

/**
 * `agents.budget` (src/terminal/agentBudget.ts): three numbers, 0 = off, clamped on save by
 * normalizeAgentBudgets. A protected config path, so only this form changes it.
 */
function AgentBudgetFields({ disabled }: { disabled: boolean }) {
  const { config, updateConfig } = useConfig();
  const { t } = useTranslation();
  const saved = normalizeAgentBudgets(config.agents?.budget);
  const savedKey = `${saved.requests},${saved.contextTokens},${saved.minutes}`;
  const [draft, setDraft] = useState<Record<keyof AgentBudgets, string>>(() => toDraft(saved));
  /** Field whose typed value was moved into range on the last save (inline hint). */
  const [clamped, setClamped] = useState<keyof AgentBudgets | null>(null);
  useEffect(() => { setDraft(toDraft(saved)); }, [savedKey]);
  const save = (key: keyof AgentBudgets) => {
    const text = draft[key].trim();
    const n = text === '' ? NaN : Number(text);
    // Empty, text or negative: keep the saved value (normalizeAgentBudgets would use the default).
    const valid = Number.isFinite(n) && n >= 0;
    const next = normalizeAgentBudgets({ ...saved, [key]: valid ? n : saved[key] });
    setDraft(toDraft(next));
    setClamped(valid && n > 0 && next[key] !== Math.trunc(n) ? key : null);
    if (next[key] !== saved[key]) updateConfig((prev) => ({ ...prev, agents: { ...prev.agents, budget: next } }));
  };
  return (
    <div className="setting-item">
      <label>{t('settings.agentTeam.budget')}</label>
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
        {BUDGET_FIELDS.map((f) => (
          <label key={f.key} htmlFor={`settings-agent-budget-${f.key}`} style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            <span className="setting-description">{t(f.label)}</span>
            <input
              id={`settings-agent-budget-${f.key}`}
              type="number"
              min={0}
              max={AGENT_BUDGET_BOUNDS[f.key][1]}
              step={f.step}
              value={draft[f.key]}
              disabled={disabled}
              style={{ width: 110 }}
              onChange={(e) => { const v = e.target.value; setDraft((d) => ({ ...d, [f.key]: v })); }}
              onBlur={() => save(f.key)}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); save(f.key); } }}
            />
          </label>
        ))}
      </div>
      {clamped && (
        <span className="setting-description" role="alert">{t(BUDGET_FIELDS.find((f) => f.key === clamped)!.label)}: {t('settings.agentTeam.budget.clamped')}</span>
      )}
      <span className="setting-description">{t('settings.agentTeam.budget.desc')}</span>
    </div>
  );
}

function toDraft(b: AgentBudgets): Record<keyof AgentBudgets, string> {
  return { requests: String(b.requests), contextTokens: String(b.contextTokens), minutes: String(b.minutes) };
}
