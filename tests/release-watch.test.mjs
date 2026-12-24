import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { decide, dryRun, parseArgs, pickRelease, repoFromForkConfig, tailLog, watch } from '../scripts/release-watch.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const script = path.join(repoRoot, 'scripts', 'release-watch.mjs');

// Shapes recorded from runs 51009570367 (attempts 1, 9, 11) and 39377987393,
// cut down to the fields that are read.
const QUEUE_NOTICE = 'Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times.';
const NOT_ACQUIRED = 'The job was not acquired by Runner of type hosted even after multiple attempts';

const noRunnerJob = {
  name: 'macOS (Apple Silicon)',
  status: 'completed',
  conclusion: 'cancelled',
  runner_id: 0,
  runner_name: '',
  steps: [],
  annotations: [NOT_ACQUIRED, QUEUE_NOTICE],
};
const noRunner = { status: 'completed', conclusion: 'failure', run_attempt: 1, jobs: [noRunnerJob] };

const uploadFailed = {
  status: 'completed',
  conclusion: 'failure',
  run_attempt: 9,
  jobs: [{
    name: 'macOS (Apple Silicon)',
    status: 'completed',
    conclusion: 'failure',
    runner_id: 1000001862,
    runner_name: 'GitHub Actions 1000001862',
    steps: [{ name: 'Upload to a draft GitHub release', status: 'completed', conclusion: 'failure', number: 15 }],
    annotations: [],
  }],
};

test('an attempt that never got a runner is re-run', () => {
  assert.equal(decide(noRunner), 'rerun');
});

test('a queued or running attempt is waited for', () => {
  assert.equal(decide({ status: 'queued', conclusion: null, run_attempt: 1, jobs: [] }), 'wait');
  assert.equal(decide({ status: 'in_progress', conclusion: null, run_attempt: 2, jobs: [] }), 'wait');
});

test('a successful attempt is done', () => {
  assert.equal(decide({ status: 'completed', conclusion: 'success', run_attempt: 11, jobs: [] }), 'done');
});

test('a failure on a runner stops', () => {
  assert.equal(decide(uploadFailed), 'stop-failed');
});

test('no runner for another reason stops: re-running cannot fix it', () => {
  const refused = 'Branch "x" is not allowed to deploy to release due to environment protection rules.';
  assert.equal(decide({ ...noRunner, jobs: [{ ...noRunnerJob, conclusion: 'failure', annotations: [refused] }] }), 'stop-failed');
  assert.equal(decide({ ...noRunner, jobs: [{ ...noRunnerJob, annotations: [] }] }), 'stop-failed');
  assert.equal(decide({ ...noRunner, jobs: [] }), 'stop-failed');
});

test('one real failure next to an unassigned job stops', () => {
  assert.equal(decide({ ...noRunner, jobs: [noRunnerJob, uploadFailed.jobs[0]] }), 'stop-failed');
  assert.equal(decide({ ...noRunner, jobs: [noRunnerJob, { ...uploadFailed.jobs[0], conclusion: 'success' }] }), 'rerun');
});

test('a run cancelled by a person is never re-run', () => {
  const job = { ...noRunnerJob, annotations: ['The run was canceled by @someone.', NOT_ACQUIRED] };
  assert.equal(decide({ ...noRunner, conclusion: 'cancelled', jobs: [job] }), 'stop-failed');
});

test('the attempt already re-run is not re-run twice while the API lags', () => {
  assert.equal(decide(noRunner, { rerunRequestedFor: 1 }), 'wait');
  assert.equal(decide({ ...noRunner, run_attempt: 2 }, { rerunRequestedFor: 1 }), 'rerun');
});

test('pickRelease finds the release of the built commit, a draft first', () => {
  const releases = [
    { tag_name: 'v1.2.1', draft: true, target_commitish: 'other' },
    { tag_name: 'v1.2.0', draft: false, target_commitish: 'mine' },
    { tag_name: 'v1.2.0-draft', draft: true, target_commitish: 'mine' },
  ];
  assert.equal(pickRelease(releases, 'mine').tag_name, 'v1.2.0-draft');
  assert.equal(pickRelease(releases.slice(0, 2), 'mine').tag_name, 'v1.2.0');
  assert.equal(pickRelease(releases, 'none'), null);
});

test('tailLog keeps the last output lines without prefixes, script echo and escapes', () => {
  const log = [
    'job\tUpload\t\ufeff2026-12-22T15:00:58.1Z first',
    'job\tUpload\t2026-12-22T15:00:58.2Z ^[[36;1mgh release create^[[0m',
    'job\tUpload\t2026-12-22T15:00:58.3Z \u001b[36;1mfi\u001b[0m',
    'job\tUpload\t2026-12-22T15:00:59.1Z \u001b[31mHTTP 403\u001b[0m\u0007',
    'job\tUpload\t2026-12-22T15:00:59.2Z ##[error]Process completed with exit code 1.',
    '',
  ].join('\n');
  assert.deepEqual(tailLog(log, 2), [
    '2026-12-22T15:00:59.1Z HTTP 403',
    '2026-12-22T15:00:59.2Z ##[error]Process completed with exit code 1.',
  ]);
  assert.equal(tailLog(log)[0], '2026-12-22T15:00:58.1Z first');
});

test('the repository comes from the updater endpoint of the fork config', () => {
  const config = JSON.parse(readFileSync(path.join(repoRoot, 'src-tauri', 'tauri.fork.conf.json'), 'utf8'));
  assert.match(repoFromForkConfig(config), /^[\w.-]+\/[\w.-]+$/);
  assert.throws(() => repoFromForkConfig({ plugins: { updater: { endpoints: ['https://example.com/latest.json'] } } }), /--repo/);
});

test('arguments', () => {
  assert.deepEqual(parseArgs(['42']), { runId: '42', max: 12, dryRun: false, repo: null });
  assert.deepEqual(parseArgs(['--max', '3', '42', '--dry-run', '--repo', 'o/r']), { runId: '42', max: 3, dryRun: true, repo: 'o/r' });
  for (const bad of [[], ['v1.2.3'], ['42', '43'], ['42', '--max'], ['42', '--max', '-1'], ['42', '--repo', 'x']]) {
    assert.throws(() => parseArgs(bad), Error, bad.join(' '));
  }
});

// A fake `gh`: attempts 1 and 2 get no runner, attempt 3 succeeds. Every re-run
// adds one line to the `reruns` file, which is also what makes the next attempt.
const FAKE_GH = `#!/bin/bash
dir="$(dirname "$0")"
latest=$(( $(grep -c . "$dir/reruns") + 1 ))
attempt() {
  if [ "$1" -ge 3 ]; then conclusion=success; else conclusion=failure; fi
  echo '{"path":"'"\${FAKE_PATH:-.github/workflows/fork-release.yml}"'","status":"completed","conclusion":"'$conclusion'","run_attempt":'$1',"head_sha":"abc"}'
}
echo "$*" >> "$dir/calls"
if [ -n "$FAKE_ERROR" ] && [ "$(grep -c . "$dir/calls")" -le "\${FAKE_ERROR_CALLS:-999}" ]; then
  echo "$FAKE_ERROR" >&2; exit "\${FAKE_ERROR_EXIT:-1}"
fi
case "$*" in
  "api repos/o/r/actions/runs/42") attempt "$latest" ;;
  "api repos/o/r/actions/runs/42/attempts/"*"/jobs?per_page=100")
    echo '{"jobs":[{"id":7,"conclusion":"cancelled","runner_id":0,"runner_name":"","steps":[]}]}' ;;
  "api repos/o/r/check-runs/7/annotations") echo '[{"message":"${NOT_ACQUIRED}"}]' ;;
  "api repos/o/r/actions/runs/42/attempts/"*) attempt "\${2##*/}" ;;
  "api repos/o/r/releases?per_page=50")
    echo '[{"tag_name":"v1.2.3","draft":true,"target_commitish":"abc","html_url":"https://example.com/draft"}]' ;;
  "run rerun "*) echo "$*" >> "$dir/reruns" ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`;

async function withFakeGh(run, env = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'release-watch-'));
  const oldPath = process.env.PATH;
  const oldLog = console.log;
  const oldError = console.error;
  const printed = [];
  const lines = (name) => readFileSync(path.join(dir, name), 'utf8').split('\n').filter(Boolean);
  writeFileSync(path.join(dir, 'gh'), FAKE_GH, { mode: 0o755 });
  writeFileSync(path.join(dir, 'reruns'), '');
  writeFileSync(path.join(dir, 'calls'), '');
  process.env.PATH = `${dir}:/usr/bin:/bin`;
  Object.assign(process.env, env);
  console.log = (line) => printed.push(line);
  console.error = console.log;
  try {
    const code = await run();
    return { code, printed: printed.join('\n'), reruns: lines('reruns'), calls: lines('calls') };
  } finally {
    console.log = oldLog;
    console.error = oldError;
    process.env.PATH = oldPath;
    for (const name of Object.keys(env)) delete process.env[name];
    rmSync(dir, { recursive: true, force: true });
  }
}

const skip = process.platform === 'win32' ? 'needs bash' : false;

test('watch re-runs only the failed job until a runner is found, then prints the draft', { skip }, async () => {
  const r = await withFakeGh(() => watch('o/r', '42', 12, 1));
  assert.equal(r.code, 0, r.printed);
  assert.deepEqual(r.reruns, Array(2).fill('run rerun 42 --repo o/r --failed'));
  assert.match(r.printed, /Draft release v1\.2\.3, ready to review and publish: https:\/\/example\.com\/draft/);
});

test('watch stops at --max', { skip }, async () => {
  const r = await withFakeGh(() => watch('o/r', '42', 1, 1));
  assert.equal(r.code, 1);
  assert.equal(r.reruns.length, 1);
  assert.match(r.printed, /Stopped after 1 re-runs/);
});

test('a dry run never re-runs', { skip }, async () => {
  const r = await withFakeGh(() => dryRun('o/r', '42'));
  assert.equal(r.code, 0);
  assert.deepEqual(r.reruns, []);
  assert.match(r.printed, /attempt 1: .*would run: gh run rerun 42 --failed/);
});

test('a run of another workflow is refused', { skip }, async () => {
  const r = await withFakeGh(async () => {
    assert.throws(() => dryRun('o/r', '42'), /not \.github\/workflows\/fork-release\.yml/);
  }, { FAKE_PATH: '.github/workflows/opensource-ci.yml' });
  assert.deepEqual(r.reruns, []);
});

test('watch stops at the first authentication failure', { skip }, async () => {
  // Texts and exit codes recorded from gh 2.100.0: a refused token, then no login.
  for (const env of [
    { FAKE_ERROR: 'gh: Bad credentials (HTTP 401)' },
    { FAKE_ERROR: 'To get started with GitHub CLI, please run:  gh auth login', FAKE_ERROR_EXIT: '4' },
  ]) {
    const r = await withFakeGh(() => watch('o/r', '42', 12, 1), env);
    assert.equal(r.code, 1);
    assert.equal(r.calls.length, 1, r.printed);
    assert.match(r.printed, /gh is not logged in or its token is not accepted; run `gh auth login`/);
  }
});

test('watch retries a passing error', { skip }, async () => {
  const r = await withFakeGh(() => watch('o/r', '42', 12, 1), { FAKE_ERROR: 'gh: Bad Gateway (HTTP 502)', FAKE_ERROR_CALLS: '3' });
  assert.equal(r.code, 0, r.printed);
  assert.equal(r.printed.match(/HTTP 502/g).length, 3);
  assert.equal(r.reruns.length, 2);
});

test('the CLI exits 2 on a usage error without calling gh', () => {
  const result = spawnSync(process.execPath, [script, '--dry-run'], { encoding: 'utf8', env: { PATH: '' } });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /Usage: node scripts\/release-watch\.mjs/);
});
