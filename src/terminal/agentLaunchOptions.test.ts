import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  AGENT_LAUNCH_OPTION_CLIS,
  AGENT_MODEL_PATTERN,
  CLAUDE_EFFORT_LEVELS,
  claudeEffortArg,
  dropReplacedLaunchFlags,
  parseAgentLaunchOptions,
  sanitizeAgentLaunchOptions,
} from './agentLaunchOptions';
import { normalizeCliFlagLines } from './cliCommandArgs';
import { personChoseModel } from './modelLimitFallback';
// @ts-expect-error plain ESM script without types
import * as ctl from '../../scripts/bbarit-ctl.mjs';

const HOSTILE = ['', ' ', 'opus x', "op'us", 'op"us', 'opus;id', '$(id)', '`id`', 'opus\nid', '-x', '--dangerously-skip-permissions', 'a|b', 'a&b', 'a>b', 'a/b', 'a\\b', 'x'.repeat(101)];

describe('parseAgentLaunchOptions', () => {
  it('passes nothing when neither option is given, for any CLI', () => {
    expect(parseAgentLaunchOptions('codex', undefined, undefined)).toEqual({ ok: true });
    expect(parseAgentLaunchOptions('claude', null, null)).toEqual({ ok: true });
  });

  it('accepts aliases, full names and every effort level for claude', () => {
    for (const model of ['haiku', 'sonnet', 'opus', 'claude-sonnet-4-5', 'opus[1m]', 'claude-3.5:latest']) {
      expect(parseAgentLaunchOptions('claude', model, undefined)).toEqual({ ok: true, options: { model } });
    }
    for (const effort of CLAUDE_EFFORT_LEVELS) {
      expect(parseAgentLaunchOptions('claude', 'haiku', effort)).toEqual({ ok: true, options: { model: 'haiku', effort } });
    }
  });

  it('refuses hostile models and unknown efforts with one line', () => {
    for (const model of [...HOSTILE, 42, {}]) {
      const r = parseAgentLaunchOptions('claude', model, undefined);
      expect(r.ok, JSON.stringify(model)).toBe(false);
      if (!r.ok) {
        expect(r.error).toMatch(/^invalid --model /);
        expect(r.error).not.toMatch(/\n/);
      }
    }
    for (const effort of ['', 'LOW', 'ultra', 'low;id', '$(id)', '-x', 'high\n', 3]) {
      const r = parseAgentLaunchOptions('claude', undefined, effort);
      expect(r).toEqual({ ok: false, error: expect.stringMatching(/^invalid --effort .*: use low, medium, high, xhigh, max$/) });
    }
  });

  it('refuses the options for other CLIs, naming the CLI', () => {
    expect(parseAgentLaunchOptions('codex', 'gpt-5', undefined)).toEqual({ ok: false, error: 'codex does not take --model yet (only claude does); no tab was opened' });
    expect(parseAgentLaunchOptions('gemini', 'x', 'low')).toEqual({ ok: false, error: 'gemini does not take --model and --effort yet (only claude does); no tab was opened' });
  });

  it('matches the ctl checks (scripts/bbarit-ctl.mjs)', () => {
    expect(ctl.CLAUDE_EFFORT_LEVELS).toEqual([...CLAUDE_EFFORT_LEVELS]);
    expect(String(ctl.AGENT_MODEL_PATTERN)).toBe(String(AGENT_MODEL_PATTERN));
    expect(ctl.AGENT_LAUNCH_OPTION_CLIS).toEqual([...AGENT_LAUNCH_OPTION_CLIS]);
    for (const [cli, model, effort] of [['claude', 'opus;id', undefined], ['claude', undefined, 'turbo'], ['codex', 'x', 'low'], ['shell', undefined, 'low']] as const) {
      const app = parseAgentLaunchOptions(cli, model, effort);
      expect(app.ok ? null : app.error).toBe(ctl.checkAgentLaunchOptions(cli, { model, effort }));
    }
  });
});

describe('sanitizeAgentLaunchOptions (restore)', () => {
  it('keeps valid parts and drops the rest', () => {
    expect(sanitizeAgentLaunchOptions({ model: 'haiku', effort: 'low' })).toEqual({ model: 'haiku', effort: 'low' });
    expect(sanitizeAgentLaunchOptions({ model: '$(id)', effort: 'low' })).toEqual({ effort: 'low' });
    expect(sanitizeAgentLaunchOptions({ model: 'x y', effort: 'ultra' })).toBeUndefined();
    expect(sanitizeAgentLaunchOptions(undefined)).toBeUndefined();
    expect(sanitizeAgentLaunchOptions('haiku')).toBeUndefined();
  });
});

describe('launch command pieces (XTerminal claude builder)', () => {
  // Mirrors XTerminal: tab model shadows the Settings model; flags drop what the tab replaces.
  const build = (settingsFlags: string[], settingsModel: string | undefined, tab: unknown) => {
    const tabLaunch = sanitizeAgentLaunchOptions(tab);
    const modelId = tabLaunch?.model || settingsModel;
    const flags = dropReplacedLaunchFlags(normalizeCliFlagLines(settingsFlags, 'posix'), tabLaunch);
    let cmd = 'claude';
    if (modelId && !flags.some((f) => f.startsWith('--model'))) cmd += ` --model '${modelId}'`;
    cmd += claudeEffortArg(tabLaunch, 'posix');
    cmd += flags.length ? ` ${flags.join(' ')}` : '';
    return { cmd, personModel: personChoseModel(modelId, flags) };
  };

  it('the tab model replaces a Settings --model flag: one --model, marked as preset', () => {
    const r = build(['--model opus', '--effort high', '--verbose'], undefined, { model: 'haiku', effort: 'low' });
    expect(r.cmd).toBe("claude --model 'haiku' --effort 'low' --verbose");
    expect(r.cmd.match(/--model/g)).toHaveLength(1);
    expect(r.cmd.match(/--effort/g)).toHaveLength(1);
    expect(r.personModel).toBe(true);
  });

  it('the tab model wins over the Settings model; effort alone leaves the model to Settings', () => {
    expect(build([], 'opus', { model: 'sonnet' }).cmd).toBe("claude --model 'sonnet'");
    expect(build(['--model=opus'], undefined, { effort: 'max' }).cmd).toBe("claude --effort 'max' --model='opus'");
    // No model anywhere: the usage-limit fallback still manages the tab.
    expect(build([], undefined, { effort: 'low' }).personModel).toBe(false);
  });

  it('a tab without launch options is unchanged', () => {
    expect(build(['--model opus', '--effort high'], undefined, undefined).cmd).toBe("claude --model 'opus' --effort 'high'");
    expect(claudeEffortArg(undefined, 'posix')).toBe('');
    expect(claudeEffortArg({ effort: 'bad' as never }, 'posix')).toBe('');
  });

  it('quotes for PowerShell and cmd too', () => {
    expect(claudeEffortArg({ effort: 'xhigh' }, 'powershell')).toBe(" --effort 'xhigh'");
    expect(claudeEffortArg({ effort: 'xhigh' }, 'cmd')).toBe(' --effort "xhigh"');
  });
});

describe('wiring (source checks)', () => {
  const app = readFileSync('src/App.tsx', 'utf8');
  const xterm = readFileSync('src/XTerminal.tsx', 'utf8');

  it('agent.run checks the options before the caller check, limit slot or any tab', () => {
    const run = app.slice(app.indexOf("case 'agent.run': {"), app.indexOf("case 'agent.run.result': {"));
    const check = run.indexOf('parseAgentLaunchOptions(cliType, request?.model, request?.effort)');
    expect(check).toBeGreaterThan(0);
    expect(check).toBeLessThan(run.indexOf('checkAgentCaller('));
    expect(check).toBeLessThan(run.indexOf('agentRunReservationsRef.current.reserve('));
    expect(run).toMatch(/addTerminal\([\s\S]*launchOptions,\n/);
  });

  it('every project terminal render site passes the tab launch options', () => {
    const sites = (app.match(/<MainGridTerminal\b/g) || []).length;
    expect(sites).toBeGreaterThan(0);
    expect((app.match(/launchOptions=\{terminal\.agentLaunch\}/g) || []).length).toBe(sites);
  });

  it('launch options survive save and restore', () => {
    expect((app.match(/agentLaunch: (t\.)?cliType === 'claude' \? sanitizeAgentLaunchOptions\(t\??\.agentLaunch\) : undefined/g) || []).length).toBe(2);
  });

  it('the Claude builder drops replaced flags and adds --effort', () => {
    expect(xterm).toContain('const modelId = tabLaunch?.model || settingsModelId;');
    expect(xterm).toMatch(/dropReplacedLaunchFlags\(normalizeCliFlagLines\(/);
    const claude = xterm.slice(xterm.indexOf('claude: (() => {'), xterm.indexOf('codex: (() => {'));
    expect(claude).toContain('cmd += claudeEffortArg(tabLaunch, argShell);');
  });
});
