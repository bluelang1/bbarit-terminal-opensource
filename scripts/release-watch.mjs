#!/usr/bin/env node
/**
 * Watch a fork-release.yml run and ask again when GitHub had no macOS runner.
 *
 * Usage:
 *   node scripts/release-watch.mjs <run-id>             # watch; re-run up to 12 times
 *   node scripts/release-watch.mjs <run-id> --max 20
 *   node scripts/release-watch.mjs <run-id> --dry-run   # judge every attempt once, never re-run
 *   node scripts/release-watch.mjs <run-id> --repo owner/name
 *
 * Runs on a laptop with the logged-in `gh` CLI; no secrets. Only the case "the
 * job was not acquired by a runner" is re-run (`gh run rerun <id> --failed`).
 * Any other failure stops with the failed step and its last log lines. It never
 * dispatches a run and never touches a release.
 *
 * Exit codes: 0 = the run succeeded (--dry-run: the check worked), 1 = stopped,
 * 2 = usage error.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const WORKFLOW_PATH = '.github/workflows/fork-release.yml';
const DEFAULT_MAX = 12;
const POLL_MS = 30_000;
const MAX_POLL_ERRORS = 20;
const LOG_LINES = 30;

// "The job was not acquired by Runner of type hosted even after multiple attempts"
const NOT_ACQUIRED = /not acquired by runner of type hosted/i;

const isBad = (job) => !['success', 'skipped', 'neutral'].includes(job.conclusion);
const hasNoRunner = (job) => !job.runner_name && !job.runner_id;

/**
 * What to do about one attempt: 'wait' | 'done' | 'rerun' | 'stop-failed'.
 *
 * attempt = { status, conclusion, run_attempt, jobs: [{ conclusion, runner_name,
 * runner_id, annotations: [string] }] }, the GitHub API fields.
 * rerunRequestedFor is the attempt number already re-run: the API may keep
 * answering with that old attempt for a moment.
 *
 * No runner alone is not enough for 'rerun': a job refused by the environment's
 * branch rule or by billing has no runner either, and would only fail again.
 */
export function decide(attempt, { rerunRequestedFor = 0 } = {}) {
  if (attempt.status !== 'completed') return 'wait';
  if (attempt.run_attempt <= rerunRequestedFor) return 'wait';
  if (attempt.conclusion === 'success') return 'done';
  const bad = (attempt.jobs ?? []).filter(isBad);
  const neverAssigned = bad.length > 0 && bad.every(
    (job) => hasNoRunner(job) && (job.annotations ?? []).some((text) => NOT_ACQUIRED.test(text)),
  );
  // A person cancelling the run ends it as 'cancelled'; never undo that.
  return neverAssigned && attempt.conclusion !== 'cancelled' ? 'rerun' : 'stop-failed';
}

/** The release made for this commit; a draft wins over a published one. */
export function pickRelease(releases, headSha) {
  const mine = releases.filter((r) => r.target_commitish === headSha);
  return mine.find((r) => r.draft) ?? mine[0] ?? null;
}

/**
 * Last lines of `gh run view --log-failed` ("job\tstep\ttime text"), safe to print.
 * The runner echoes the step's own script in cyan first; those lines are left out.
 * Newer gh versions print an escape character as the two characters "^[".
 */
export function tailLog(text, count = LOG_LINES) {
  return String(text)
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '' && !/(?:\u001b|\^\[)\[36;1m/.test(line))
    .slice(-count)
    .map((line) => line
      .replace(/^[^\t]*\t[^\t]*\t\ufeff?/, '')
      .replace(/(?:\u001b|\^\[)\[[0-9;?]*[A-Za-z]/g, '')
      .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ''));
}

/** owner/name of the repository whose releases the fork's updater reads. */
export function repoFromForkConfig(config) {
  const match = config.plugins.updater.endpoints[0].match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/releases\//);
  if (!match) throw new Error('src-tauri/tauri.fork.conf.json has no GitHub updater endpoint; pass --repo owner/name');
  return match[1];
}

export function parseArgs(argv) {
  const out = { runId: null, max: DEFAULT_MAX, dryRun: false, repo: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') out.dryRun = true;
    else if (arg === '--max') {
      const value = argv[++i] ?? '';
      if (!/^\d+$/.test(value)) throw new Error('--max needs a whole number');
      out.max = Number(value);
    } else if (arg === '--repo') {
      out.repo = argv[++i] ?? '';
      if (!/^[\w.-]+\/[\w.-]+$/.test(out.repo)) throw new Error('--repo needs owner/name');
    } else if (/^\d+$/.test(arg) && out.runId === null) out.runId = arg;
    else throw new Error(`Unexpected argument: ${arg}`);
  }
  if (out.runId === null) throw new Error('Missing the run id');
  return out;
}

/** gh is not logged in or its token was refused: waiting cannot fix that. */
export function isAuthFailure(status, message) {
  return status === 4 || /\bHTTP 401\b|gh auth login/.test(message);
}

function gh(args) {
  const result = spawnSync('gh', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const message = (result.stderr || result.stdout).trim() || `exit ${result.status}`;
    if (isAuthFailure(result.status, message)) {
      throw Object.assign(new Error(`gh is not logged in or its token is not accepted; run \`gh auth login\` and start again.\n${message}`), { fatal: true });
    }
    throw new Error(`gh ${args.join(' ')}: ${message}`);
  }
  return result.stdout;
}

const api = (endpoint) => JSON.parse(gh(['api', endpoint]));

/** One attempt with its jobs; annotations are read only where decide() needs them. */
function readAttempt(repo, runId, number) {
  const run = api(`repos/${repo}/actions/runs/${runId}${number ? `/attempts/${number}` : ''}`);
  if (run.path !== WORKFLOW_PATH) {
    throw Object.assign(new Error(`Run ${runId} is ${run.path}, not ${WORKFLOW_PATH}`), { fatal: true });
  }
  const jobs = run.status === 'completed' && run.conclusion !== 'success'
    ? api(`repos/${repo}/actions/runs/${runId}/attempts/${run.run_attempt}/jobs?per_page=100`).jobs
    : [];
  for (const job of jobs) {
    job.annotations = isBad(job) && hasNoRunner(job)
      ? api(`repos/${repo}/check-runs/${job.id}/annotations`).map((a) => a.message)
      : [];
  }
  return { ...run, jobs };
}

function describe(attempt, action, wouldRerun) {
  const base = `attempt ${attempt.run_attempt}: ${attempt.status}${attempt.conclusion ? `/${attempt.conclusion}` : ''}`;
  if (action === 'rerun') return `${base}, no runner was assigned -> ${wouldRerun}`;
  if (action !== 'stop-failed') return `${base} -> ${action}`;
  const steps = attempt.jobs.flatMap((job) => (job.steps ?? []).filter((s) => s.conclusion === 'failure').map((s) => s.name));
  return `${base}, failed step: ${steps.join(', ') || 'none'} -> stop-failed`;
}

function printFailure(repo, runId, attempt) {
  for (const job of attempt.jobs) for (const text of job.annotations) console.log(`  ${text}`);
  if (attempt.jobs.every((job) => !(job.steps ?? []).length)) return;
  try {
    const log = gh(['run', 'view', runId, '--repo', repo, '--attempt', String(attempt.run_attempt), '--log-failed']);
    for (const line of tailLog(log)) console.log(`  ${line}`);
  } catch (error) {
    console.log(`  (could not read the log: ${error.message})`);
  }
}

function printRelease(repo, headSha) {
  const release = pickRelease(api(`repos/${repo}/releases?per_page=50`), headSha);
  if (!release) console.log(`The run succeeded, but no release targets ${headSha}; look at https://github.com/${repo}/releases`);
  else if (release.draft) console.log(`Draft release ${release.tag_name}, ready to review and publish: ${release.html_url}`);
  else console.log(`Release ${release.tag_name} is already published: ${release.html_url}`);
}

export function dryRun(repo, runId) {
  const latest = readAttempt(repo, runId);
  const wouldRerun = `would run: gh run rerun ${runId} --failed`;
  for (let number = 1; number <= latest.run_attempt; number++) {
    const attempt = number === latest.run_attempt ? latest : readAttempt(repo, runId, number);
    const action = decide(attempt);
    console.log(describe(attempt, action, wouldRerun));
    if (action === 'stop-failed') printFailure(repo, runId, attempt);
    if (action === 'done') printRelease(repo, attempt.head_sha);
  }
  console.log('Dry run: nothing was re-run.');
  return 0;
}

export async function watch(repo, runId, max, pollMs = POLL_MS) {
  let reruns = 0;
  let rerunRequestedFor = 0;
  let errors = 0;
  let last = '';
  for (;;) {
    try {
      const attempt = readAttempt(repo, runId);
      const action = decide(attempt, { rerunRequestedFor });
      const line = describe(attempt, action, `re-run ${reruns + 1} of ${max}`);
      if (line !== last) console.log(`${new Date().toLocaleTimeString()} ${line}`);
      last = line;
      if (action === 'done') {
        printRelease(repo, attempt.head_sha);
        return 0;
      }
      if (action === 'stop-failed') {
        printFailure(repo, runId, attempt);
        return 1;
      }
      if (action === 'rerun') {
        if (reruns >= max) {
          console.log(`Stopped after ${max} re-runs without a runner. Start this again later, or with a larger --max.`);
          return 1;
        }
        gh(['run', 'rerun', runId, '--repo', repo, '--failed']);
        reruns += 1;
        rerunRequestedFor = attempt.run_attempt;
      }
      errors = 0;
    } catch (error) {
      // A laptop loses its network now and then; the next poll starts afresh.
      errors += 1;
      console.error(`${new Date().toLocaleTimeString()} ${error.message}`);
      if (error.fatal || error.code === 'ENOENT' || errors >= MAX_POLL_ERRORS) return 1;
    }
    await sleep(pollMs);
  }
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`${error.message}\nUsage: node scripts/release-watch.mjs <run-id> [--max ${DEFAULT_MAX}] [--dry-run] [--repo owner/name]`);
    return 2;
  }
  const config = fileURLToPath(new URL('../src-tauri/tauri.fork.conf.json', import.meta.url));
  const repo = args.repo ?? repoFromForkConfig(JSON.parse(fs.readFileSync(config, 'utf8')));
  return args.dryRun ? dryRun(repo, args.runId) : watch(repo, args.runId, args.max);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
