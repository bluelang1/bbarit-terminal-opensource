// `agent run --model <name> --effort <level>` (docs/AGENT_RELAY.md): the child tab's own
// model and effort. Both values end up on the child's shell command line, so they are
// checked strictly here (app side) and in scripts/bbarit-ctl.mjs (before anything opens);
// agentLaunchOptions.test.ts keeps the two in step.
import { shellQuoteArg, type CliArgShell } from './cliCommandArgs';

/** The values `claude --help` lists for `--effort <level>`. */
export const CLAUDE_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ClaudeEffort = typeof CLAUDE_EFFORT_LEVELS[number];

/**
 * A model alias (`haiku`, `sonnet`, `opus`) or a full name such as `claude-sonnet-4-5` or
 * `opus[1m]`: a letter or digit first (never `-`), then letters, digits and `. _ : [ ] -`,
 * at most 100 characters. No spaces, quotes or shell characters.
 */
export const AGENT_MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,99}$/;

/** CLIs whose --model / --effort flags are mapped; any other cliType refuses both options. */
export const AGENT_LAUNCH_OPTION_CLIS: readonly string[] = ['claude'];

/** Stored on the child's TerminalInstance (`agentLaunch`) so a later `--resume` keeps them. */
export interface AgentLaunchOptions {
  model?: string;
  effort?: ClaudeEffort;
}

export function isAgentModel(value: unknown): value is string {
  return typeof value === 'string' && AGENT_MODEL_PATTERN.test(value);
}

export function isClaudeEffort(value: unknown): value is ClaudeEffort {
  return typeof value === 'string' && (CLAUDE_EFFORT_LEVELS as readonly string[]).includes(value);
}

const given = (v: unknown) => v !== undefined && v !== null;

/**
 * agent.run request → options, or a one-line refusal (nothing may be opened then).
 * `undefined`/`null` means the option was not given; anything else must be valid.
 */
export function parseAgentLaunchOptions(
  cliType: string,
  model: unknown,
  effort: unknown,
): { ok: true; options?: AgentLaunchOptions } | { ok: false; error: string } {
  const hasModel = given(model);
  const hasEffort = given(effort);
  if (!hasModel && !hasEffort) return { ok: true };
  if (!AGENT_LAUNCH_OPTION_CLIS.includes(cliType)) {
    const names = [hasModel ? '--model' : '', hasEffort ? '--effort' : ''].filter(Boolean).join(' and ');
    return { ok: false, error: `${cliType} does not take ${names} yet (only claude does); no tab was opened` };
  }
  if (hasModel && !isAgentModel(model)) {
    return { ok: false, error: `invalid --model ${JSON.stringify(String(model)).slice(0, 120)}: use letters, digits and . _ : [ ] - (a letter or digit first, at most 100 characters)` };
  }
  if (hasEffort && !isClaudeEffort(effort)) {
    return { ok: false, error: `invalid --effort ${JSON.stringify(String(effort)).slice(0, 40)}: use ${CLAUDE_EFFORT_LEVELS.join(', ')}` };
  }
  return {
    ok: true,
    options: {
      ...(hasModel ? { model: model as string } : {}),
      ...(hasEffort ? { effort: effort as ClaudeEffort } : {}),
    },
  };
}

/** Saved project state → options (invalid parts dropped; nothing valid → undefined). */
export function sanitizeAgentLaunchOptions(raw: unknown): AgentLaunchOptions | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const out: AgentLaunchOptions = {
    ...(isAgentModel(r.model) ? { model: r.model } : {}),
    ...(isClaudeEffort(r.effort) ? { effort: r.effort } : {}),
  };
  return out.model || out.effort ? out : undefined;
}

const flagIs = (item: string, flag: string) => item === flag || item.startsWith(`${flag} `) || item.startsWith(`${flag}=`);

/**
 * The tab's own options win over Settings > Agent flags: drop `--model …` / `--effort …`
 * items (normalized flag lines, see normalizeCliFlagLines) the tab replaces, so the launch
 * command never carries either flag twice.
 */
export function dropReplacedLaunchFlags(flags: readonly string[], options: AgentLaunchOptions | undefined): string[] {
  if (!options?.model && !options?.effort) return [...flags];
  return flags.filter((f) => !(options.model && flagIs(f, '--model')) && !(options.effort && flagIs(f, '--effort')));
}

/** ` --effort '<level>'` for the Claude launch command, or '' (invalid values never pass). */
export function claudeEffortArg(options: AgentLaunchOptions | undefined, shell: CliArgShell): string {
  return isClaudeEffort(options?.effort) ? ` --effort ${shellQuoteArg(options!.effort!, shell)}` : '';
}
