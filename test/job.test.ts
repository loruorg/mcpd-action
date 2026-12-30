import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { idsFromToken } from '../src/artifact.ts'
import { findArchive, releaseTarget } from '../src/daemon.ts'
import { readJob } from '../src/job.ts'
import { withAttributes } from '../src/prepare.ts'
import { readSettings } from '../src/settings.ts'

const folder = mkdtempSync(join(tmpdir(), 'job-'))

function jobOf(name: string, event: object, env: NodeJS.ProcessEnv = {}) {
  const path = join(folder, 'event.json')
  writeFileSync(path, JSON.stringify(event))
  return readJob({
    GITHUB_EVENT_NAME: name,
    GITHUB_EVENT_PATH: path,
    GITHUB_REPOSITORY: 'acme/shop',
    GITHUB_SHA: 'merge',
    GITHUB_WORKFLOW_REF: 'acme/shop/.github/workflows/test.yml@refs/pull/7/merge',
    ...env,
  })
}

const pull = (head: string | null) => ({
  pull_request: {
    number: 7,
    base: { ref: 'main' },
    head: { sha: 'head', repo: head === null ? null : { full_name: head } },
  },
})

test('a pull request of the repository', () => {
  const job = jobOf('pull_request', pull('acme/shop'))
  assert.deepEqual(job.pull, { number: 7, baseBranch: 'main' })
  assert.equal(job.commit, 'head')
  assert.equal(job.workflow, '.github/workflows/test.yml')
  assert.equal(job.fromFork, false)
  assert.equal(job.readOnly, false)
})

test('the code of a fork is known in each event that can run it', () => {
  for (const head of ['mallory/shop', null]) {
    assert.equal(jobOf('pull_request', pull(head)).fromFork, true)
    assert.equal(jobOf('pull_request', pull(head)).readOnly, true)
    assert.equal(jobOf('pull_request_target', pull(head)).fromFork, true)
  }
  const run = (repository: string) => ({ workflow_run: { head_repository: { full_name: repository } } })
  assert.equal(jobOf('workflow_run', run('mallory/shop')).fromFork, true)
  assert.equal(jobOf('workflow_run', run('acme/shop')).fromFork, false)
  assert.equal(jobOf('push', { ref: 'refs/heads/main' }).fromFork, false)
})

test('a pull request of Dependabot has a token that only reads', () => {
  assert.equal(jobOf('pull_request', pull('acme/shop'), { GITHUB_ACTOR: 'dependabot[bot]' }).readOnly, true)
})

test('the archive for a runner', () => {
  const sums = `${'a'.repeat(64)}  mcpd-0.2.0-aarch64-apple-darwin.tar.gz\n${'b'.repeat(64)} *mcpd-1.0.0-rc.1-x86_64-unknown-linux-musl.tar.gz\n`
  assert.deepEqual(findArchive(sums, 'aarch64-apple-darwin'), {
    file: 'mcpd-0.2.0-aarch64-apple-darwin.tar.gz',
    version: '0.2.0',
    sha256: 'a'.repeat(64),
  })
  assert.equal(findArchive(sums, 'x86_64-unknown-linux-musl')?.version, '1.0.0-rc.1')
  assert.equal(findArchive(sums, 'aarch64-unknown-linux-musl'), undefined)
  assert.equal(releaseTarget('linux', 'x64'), 'x86_64-unknown-linux-musl')
  assert.equal(releaseTarget('win32', 'x64'), undefined)
})

test("the ids in the runner's token", () => {
  const token = (scp: string) => `x.${Buffer.from(JSON.stringify({ scp })).toString('base64url')}.x`
  assert.deepEqual(idsFromToken(token('Actions.Example Actions.Results:run-id:job-id')), {
    workflow_run_backend_id: 'run-id',
    workflow_job_run_backend_id: 'job-id',
  })
  assert.throws(() => idsFromToken(token('Actions.Example')), /names no job/)
})

test('attributes of the user stay', () => {
  assert.equal(withAttributes('', { a: '1 2' }), 'a=1%202')
  assert.equal(withAttributes('service.name=x,a=9', { a: '1', b: '2' }), 'service.name=x,a=9,b=2')
})

function settingsOf(inputs: Record<string, string>) {
  const before = { ...process.env }
  for (const [name, value] of Object.entries({ 'artifact-name': 'mcpd-test', ...inputs })) {
    process.env[`INPUT_${name.toUpperCase()}`] = value
  }
  try {
    return readSettings()
  } finally {
    process.env = before
  }
}

test('settings', () => {
  assert.equal(settingsOf({}).remote, undefined)
  assert.deepEqual(settingsOf({ 'api-key': 'k' }).remote, { endpoint: 'https://api.mcpd.sh', apiKey: 'k' })
  assert.deepEqual(settingsOf({ endpoint: 'http://mcpd:4317/' }).remote, {
    endpoint: 'http://mcpd:4317',
    apiKey: '',
  })
  assert.deepEqual(settingsOf({ 'max-cost': '0.5', 'max-failed-runs': '0', 'max-duration': '1.5m' }).limits, {
    maxCost: 0.5,
    maxFailedRuns: 0,
    maxDurationMs: 90_000,
  })
  assert.equal(settingsOf({ version: 'v0.2.0' }).version, '0.2.0')
})

test('a wrong setting names itself', () => {
  const wrong: Record<string, string> = {
    endpoint: 'mcpd:4317',
    version: '../../evil',
    'max-cost': '$5',
    'max-failed-runs': '1.5',
    'max-duration': 'soon',
    comment: 'yes',
    'artifact-name': 'a/b',
    artifact: 'maybe',
  }
  for (const [name, value] of Object.entries(wrong)) {
    assert.throws(() => settingsOf({ artifact: 'true', [name]: value }), { message: new RegExp(name) })
  }
})
