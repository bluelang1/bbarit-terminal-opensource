import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG, type OctoConfig } from '../config/schema';

const h = vi.hoisted(() => ({
  enabled: true as boolean | undefined,
  language: 'en',
  update: vi.fn(),
}));

vi.mock('../config/ConfigContext', () => ({
  useConfig: () => ({
    config: { ...DEFAULT_CONFIG, language: h.language, agents: { ...DEFAULT_CONFIG.agents, enabled: h.enabled } },
    updateConfig: h.update,
  }),
}));

import { AgentTeamSwitch } from './AgentTeamSwitch';

afterEach(() => cleanup());
beforeEach(() => { h.enabled = true; h.language = 'en'; h.update.mockReset(); });

describe('Settings → Agent team in tabs', () => {
  it('shows the switch on by default and says Claude Code subagents are not affected', () => {
    render(<AgentTeamSwitch />);
    const box = screen.getByLabelText('Agent team in tabs') as HTMLInputElement;
    expect(box.checked).toBe(true);
    expect(screen.getByText(/team board and tasks, and the team status view/)).toBeTruthy();
    expect(screen.getByText(/does not affect Claude Code's own subagents/)).toBeTruthy();
    expect(screen.getByText(/does not stop child agents that are already running: stop them with the red stop-team button/)).toBeTruthy();
  });

  it('turning it off writes agents.enabled = false and keeps the other agents settings', () => {
    render(<AgentTeamSwitch />);
    fireEvent.click(screen.getByLabelText('Agent team in tabs'));
    expect(h.update).toHaveBeenCalledTimes(1);
    const updater = h.update.mock.calls[0][0] as (prev: OctoConfig) => OctoConfig;
    const prev = { ...DEFAULT_CONFIG, agents: { ...DEFAULT_CONFIG.agents, maxChildren: 3 } };
    const next = updater(prev);
    expect(next.agents).toEqual({ ...prev.agents, enabled: false });
  });

  it('shows off when saved off, and turning it on writes true', () => {
    h.enabled = false;
    render(<AgentTeamSwitch />);
    const box = screen.getByLabelText('Agent team in tabs') as HTMLInputElement;
    expect(box.checked).toBe(false);
    fireEvent.click(box);
    const updater = h.update.mock.calls[0][0] as (prev: OctoConfig) => OctoConfig;
    expect(updater(DEFAULT_CONFIG).agents.enabled).toBe(true);
  });

  it('Korean label', () => {
    h.language = 'ko';
    render(<AgentTeamSwitch />);
    expect(screen.getByLabelText('탭으로 에이전트 팀 쓰기')).toBeTruthy();
  });
});

describe('Settings → Lead agent phrase', () => {
  it('saves a valid edited phrase on Enter, normalised', () => {
    render(<AgentTeamSwitch />);
    const input = screen.getByLabelText('Lead agent phrase') as HTMLInputElement;
    expect(input.value).toBe('리드 에이전트로 진행해줘');
    fireEvent.change(input, { target: { value: '  팀장   모드로 해줘 ' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    const updater = h.update.mock.calls[0][0] as (prev: OctoConfig) => OctoConfig;
    expect(updater(DEFAULT_CONFIG).agents.leadPhrase).toBe('팀장 모드로 해줘');
  });

  it('shows why an invalid phrase is not saved and keeps the old one', () => {
    render(<AgentTeamSwitch />);
    const input = screen.getByLabelText('Lead agent phrase');
    fireEvent.change(input, { target: { value: 'x' } });
    fireEvent.blur(input);
    expect(screen.getByRole('alert').textContent).toMatch(/2 to 60 characters/);
    fireEvent.change(input, { target: { value: 'zero\u200bwidth' } });
    fireEvent.blur(input);
    expect(screen.getByRole('alert').textContent).toMatch(/invisible characters/);
    expect(h.update).not.toHaveBeenCalled();
  });
});

describe('Settings → Wrap-up budget per task', () => {
  const fieldOf = (label: string) => screen.getByLabelText(label) as HTMLInputElement;

  it('shows the defaults 40 / 200000 / 20', () => {
    render(<AgentTeamSwitch />);
    expect(fieldOf('Requests').value).toBe('40');
    expect(fieldOf('Context (tokens)').value).toBe('200000');
    expect(fieldOf('Minutes (CLIs without usage)').value).toBe('20');
    expect(screen.getByText(/0 turns a value off/)).toBeTruthy();
  });

  it('saves a clamped value on blur, keeps the other budgets and agents settings', () => {
    render(<AgentTeamSwitch />);
    const input = fieldOf('Requests');
    fireEvent.change(input, { target: { value: '5000' } });
    fireEvent.blur(input);
    expect(h.update).toHaveBeenCalledTimes(1);
    const updater = h.update.mock.calls[0][0] as (prev: OctoConfig) => OctoConfig;
    const prev = { ...DEFAULT_CONFIG, agents: { ...DEFAULT_CONFIG.agents, maxChildren: 3 } };
    expect(updater(prev).agents).toEqual({ ...prev.agents, budget: { requests: 1000, contextTokens: 200_000, minutes: 20 } });
    expect(input.value).toBe('1000');
    expect(screen.getByRole('alert').textContent).toContain('Out of range: changed to the nearest allowed value.');
  });

  it('a negative number keeps the saved value (not the default); a small one is raised with a hint', () => {
    h.update.mockReset();
    render(<AgentTeamSwitch />);
    const input = fieldOf('Requests');
    fireEvent.change(input, { target: { value: '-3' } });
    fireEvent.blur(input);
    expect(h.update).not.toHaveBeenCalled();
    expect(input.value).toBe('40');
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.change(input, { target: { value: '3' } });
    fireEvent.blur(input);
    expect(input.value).toBe('5');
    expect(screen.getByRole('alert').textContent).toBe('Requests: Out of range: changed to the nearest allowed value.');
    fireEvent.change(input, { target: { value: '12' } });
    fireEvent.blur(input);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('0 turns a budget off; empty text keeps the saved value', () => {
    render(<AgentTeamSwitch />);
    const minutes = fieldOf('Minutes (CLIs without usage)');
    fireEvent.change(minutes, { target: { value: '0' } });
    fireEvent.keyDown(minutes, { key: 'Enter' });
    const updater = h.update.mock.calls[0][0] as (prev: OctoConfig) => OctoConfig;
    expect(updater(DEFAULT_CONFIG).agents.budget.minutes).toBe(0);
    h.update.mockReset();
    const ctx = fieldOf('Context (tokens)');
    fireEvent.change(ctx, { target: { value: '' } });
    fireEvent.blur(ctx);
    expect(h.update).not.toHaveBeenCalled();
    expect(ctx.value).toBe('200000');
  });

  it('is disabled while the agent team is off', () => {
    h.enabled = false;
    render(<AgentTeamSwitch />);
    expect(fieldOf('Requests').disabled).toBe(true);
  });
});
