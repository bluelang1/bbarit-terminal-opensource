// Secrets hidden in mirrored screens. The test strings are put together here so that no scanner takes them for real ones.
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import type { Terminal } from 'xterm';
import { mirrorScreenText, readTerminalScreen, redactSecrets } from './remoteMirror';

const VALUE = 'placeholder-value';

/** A terminal that wraps `lines` at `cols`; its screen is the last `rows` rows. */
function terminal(lines: string[], cols: number, rows = 99) {
  const all = lines.flatMap((line) => Array.from({ length: Math.max(1, Math.ceil(line.length / cols)) }, (_, i) => ({
    isWrapped: i > 0,
    text: line.slice(i * cols, (i + 1) * cols),
  })));
  const shown = Math.min(rows, all.length);
  const getLine = (y: number) => all[y] && ({
    isWrapped: all[y].isWrapped,
    translateToString: (trim?: boolean) => (trim ? all[y].text.trimEnd() : all[y].text.padEnd(cols)),
  });
  return { rows: shown, cols, buffer: { active: { baseY: all.length - shown, getLine } } } as unknown as Terminal;
}

it.each(['SLACK_BOT_TOKEN', 'SLACK_TOKEN', 'SLACK_APP_TOKEN', 'GITHUB_TOKEN', 'GH_TOKEN'])('hides the value of %s', (name) => {
  expect(redactSecrets(`export ${name}=${VALUE} x`)).toBe(`export ${name}=*** x`);
  expect(redactSecrets(`${name} = "${VALUE}"`)).toBe(`${name} = ***`);
});

it.each(['xoxb-', 'xoxp-', 'xapp-', 'ghp_', 'gho_', 'ghs_'])('hides a token that starts with %s wherever it stands', (start) => {
  const token = start + ['place', 'holder'].join('');
  expect(redactSecrets(`token: ${token}, next`)).toBe(`token: ${start}***, next`);
});

it.each(['github' + '_pat_', 'ghp_', 'ghs_'])('hides a GitHub token that starts with %s to its end, with _ and . in it', (start) => {
  const token = start + ['place', 'holder.of', 'test'].join('_');
  expect(redactSecrets(`token: ${token}, next`)).toBe(`token: ${start}***, next`);
});

it.each([
  [`GH_TOKEN: ${VALUE}`, 'GH_TOKEN: ***'],
  [`gh_token : '${VALUE} two' x`, 'gh_token : *** x'],
  [`{"DISCORD_BOT_TOKEN": "${VALUE} two", "a": 1}`, '{"DISCORD_BOT_TOKEN": ***, "a": 1}'],
  [`{'SLACK_TOKEN':'${VALUE}'}`, "{'SLACK_TOKEN':***}"],
  [`"OPENAI_API_KEY"="${VALUE}"`, '"OPENAI_API_KEY"=***'],
])('hides the value of a known name in YAML and JSON: %s', (text, hidden) => {
  expect(redactSecrets(text)).toBe(hidden);
});

it('hides an OpenAI key, but not a word that ends in sk-', () => {
  expect(redactSecrets(`key=${'sk' + '-'}${VALUE}`)).toBe('key=sk-***');
  const words = 'task-management-board, risk-assessment-2026 and disk-utilization';
  expect(redactSecrets(words)).toBe(words);
});

it.each([
  ['plain text', 'a'.repeat(1_000_000)],
  ['spaces after a name', `GH_TOKEN${' '.repeat(1_000_000)}`],
  ['a quote that never closes', `GH_TOKEN: "${'a '.repeat(500_000)}`],
  ['many names', 'GH_TOKEN '.repeat(110_000)],
  ['many names with quotes', `"GH_TOKEN" '`.repeat(80_000)],
  ['many half tokens', 'sk-ghp_xapp-'.repeat(80_000)],
])('a row of 1 MB does not hold up the app: %s', (_, row) => {
  redactSecrets(row.slice(0, 1000));
  const from = performance.now();
  redactSecrets(row);
  expect(performance.now() - from).toBeLessThan(50);
});

it('hides what follows Bearer', () => {
  expect(redactSecrets(`-H "Authorization: Bearer ${VALUE}" url`)).toBe('-H "Authorization: Bearer ***" url');
});

it('leaves ordinary text alone', () => {
  const text = 'xoxo, ghp and xapp are words; GH_TOKEN is not set; bearer of news';
  expect(redactSecrets(text)).toBe(text);
});

it('a secret that wraps to the next rows is hidden to its end', () => {
  const screen = readTerminalScreen(terminal(['$ env', `GH_TOKEN=${'v'.repeat(50)}`, 'done'], 20));
  expect(screen).toBe('$ env\nGH_TOKEN=***\ndone');
});

it('also when its name has scrolled off the top', () => {
  const screen = readTerminalScreen(terminal([`GH_TOKEN=${'v'.repeat(50)}`, 'done'], 20, 2));
  expect(screen).toBe('GH_TOKEN=***\ndone');
});

it('wrapped rows without a secret stay as they are', () => {
  expect(readTerminalScreen(terminal(['a'.repeat(15), 'b'], 10))).toBe('aaaaaaaaaa\naaaaa\nb');
});

it('Telegram reads the screen the same way (source text)', () => {
  expect(mirrorScreenText(readTerminalScreen(terminal([`SLACK_TOKEN=${'v'.repeat(40)}`], 16)))).toBe('SLACK_TOKEN=***');
  expect(readFileSync('src/XTerminal.tsx', 'utf8')).not.toContain('const readTerminalScreen');
});
