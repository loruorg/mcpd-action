import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { install, start, stop } from '../../src/daemon.ts'
import { unzip } from '../../src/zip.ts'
import './releases.ts'
import { api, FakeGitHub, FakeJob, type JobOptions, type Step, sendRun, tracesIn } from './harness.ts'

const github = new FakeGitHub()
before(() => github.start())
after(() => github.stop())

const answer = (tokens = 1000): Step => ({
  name: 'support_agent',
  kind: 'agent_run',
  children: [{ name: 'chat', kind: 'model_generation', tokens }],
})
const failing: Step = {
  name: 'refund_agent',
  kind: 'agent_run',
  error: 'the run gave up',
  children: [
    { name: 'chat', kind: 'model_generation', tokens: 1000 },
    { name: 'lookup_order', kind: 'tool_call', error: 'orders API did not answer | in 2s\n\n# no heading' },
  ],
}

const pullRequest = (repository = 'acme/shop', event = 'pull_request'): NonNullable<JobOptions['event']> => ({
  name: event,
  payload: {
    pull_request: {
      number: 7,
      base: { ref: 'main' },
      head: { sha: 'f00d'.repeat(10), repo: { full_name: repository } },
    },
  },
})

async function runJob(options: JobOptions, steps: (env: Record<string, string>) => Promise<void>) {
  const job = new FakeJob(github, options)
  const begin = await job.start()
  assert.equal(begin.status, 0, begin.log)
  await steps(job.env)
  return { job, begin, end: await job.end() }
}

test('a job is reported, and its database opens later', async () => {
  const { job, end } = await runJob({}, async (env) => {
    await sendRun(env, answer())
    await sendRun(env, failing, { took: 1500 })
    await sendRun(env, { name: 'GET /health', kind: 'http_request' })
  })
  assert.equal(end.status, 0, end.log)
  assert.match(job.summary, /^## mcpd: 1 of 2 runs failed\n/)
  assert.match(job.summary, /2 model calls, 1 tool call, 4,000 tokens, \$0\.0015\./)
  assert.ok(job.summary.indexOf('refund_agent') < job.summary.indexOf('support_agent'))
  assert.match(
    job.summary,
    /Failed at <code>lookup_order<\/code> with <code>orders API did not answer \| in 2s # no heading<\/code>/,
  )
  assert.match(job.summary, /1 other trace without an agent/)
  assert.match(job.summary, /gh run download 1000 -R acme\/shop -n mcpd-test -D mcpd-1000/)
  await assert.rejects(fetch(`${job.env.MCPD_ENDPOINT}/healthz`), 'the mcpd of the job still runs')

  const folder = mkdtempSync(join(tmpdir(), 'open-'))
  writeFileSync(join(folder, 'a.zip'), github.artifacts[0]?.content ?? '')
  assert.equal(await unzip(join(folder, 'a.zip'), 'mcpd.db', join(folder, 'mcpd.db')), true)
  await unzip(join(folder, 'a.zip'), 'mcpd.db-wal', join(folder, 'mcpd.db-wal'))
  const { path } = await install('latest', join(folder, 'bin'))
  const daemon = await start(path, folder, '')
  try {
    assert.equal(await tracesIn(daemon.endpoint), 3)
  } finally {
    await stop(daemon.pid)
  }
})

test('a job over its limits fails', async () => {
  const inputs = { 'max-cost': '0.0001', 'max-failed-runs': '0', 'max-duration': '1s', artifact: 'false' }
  const { job, end } = await runJob({ inputs }, async (env) => {
    await sendRun(env, failing, { took: 1500 })
  })
  assert.equal(end.status, 1)
  assert.match(end.log, /::error title=mcpd::Failed runs: 1 of 1, limit 0\./)
  assert.match(end.log, /::error title=mcpd::Cost: \$0\.00075, limit \$0\.0001\./)
  assert.match(end.log, /::error title=mcpd::Slowest run: 1\.5 s, limit 1 s\./)
  assert.match(job.summary, /Cost: \$0\.00075, limit \$0\.0001\. \*\*Not passed/)
  assert.doesNotMatch(job.summary, /gh run download/)
})

test('a job inside its limits passes, and one that recorded nothing does not', async () => {
  const inputs = { 'max-cost': '1', 'max-failed-runs': '0', artifact: 'false' }
  const good = await runJob({ inputs }, async (env) => {
    await sendRun(env, answer())
  })
  assert.equal(good.end.status, 0, good.end.log)
  const empty = await runJob({ inputs }, async () => {})
  assert.equal(empty.end.status, 1)
  assert.match(empty.job.summary, /No agent run reached mcpd/)
  const free = await runJob({ inputs: { artifact: 'false' } }, async () => {})
  assert.equal(free.end.status, 0, free.end.log)
})

/** Records an experiment in which `right` of the 24 answers are the expected ones. */
async function experiment(env: Record<string, string>, id: string, right: number): Promise<void> {
  const endpoint = env.MCPD_ENDPOINT ?? ''
  const key = env.MCPD_API_KEY ?? ''
  const correlation = { project: 'default' }
  const now = new Date().toISOString()
  await api(
    endpoint,
    'datasets',
    { dataset_id: 'questions', name: 'Questions', item_count: 0, created_at: now, correlation },
    key,
  )
  await api(
    endpoint,
    'experiments',
    {
      experiment_id: id,
      name: 'agent',
      dataset_id: 'questions',
      status: 'running',
      item_count: 24,
      started_at: now,
      correlation,
    },
    key,
  )
  for (let item = 0; item < 24; item++) {
    const trace_id = await sendRun(env, answer(), { experiment: id, item: `q${item}` })
    await api(
      endpoint,
      'scores',
      {
        score_id: '',
        source: 'experiment',
        scorer_id: 'exact_match',
        value: item < right ? 1 : 0,
        min: 0,
        max: 1,
        trace_id,
        timestamp: now,
        correlation: { ...correlation, experiment_id: id },
      },
      key,
    )
  }
}

test('a pull request is compared with its base branch', async (t) => {
  github.artifacts.length = 0
  const main = await runJob({ inputs: { 'artifact-name': 'mcpd-eval' } }, (env) =>
    experiment(env, 'on-main', 24),
  )
  assert.equal(main.end.status, 0, main.end.log)
  // The same name on the same branch, but from a fork and from a pull request.
  const [own] = github.artifacts
  assert.ok(own)
  github.artifacts.unshift(
    { ...own, id: 901, repositoryId: 2, content: Buffer.from('from a fork') },
    { ...own, id: 902, event: 'pull_request', content: Buffer.from('from a pull request') },
    {
      ...own,
      id: 903,
      workflow: '.github/workflows/other.yml',
      content: Buffer.from('from another workflow'),
    },
  )
  const options = { event: pullRequest(), inputs: { 'artifact-name': 'mcpd-eval' } }

  await t.test('and fails when a scorer regressed', async () => {
    const { job, end } = await runJob(options, (env) => experiment(env, 'worse', 10))
    assert.equal(end.status, 1, end.log)
    assert.match(end.log, /Scores: 1 regressed against the baseline/)
    assert.match(job.summary, /## mcpd: 24 runs, none failed/)
    assert.match(job.summary, /<b>Regressed<\/b>/)
    assert.match(job.summary, /<code>support_agent<\/code> <code>q0<\/code>/)
    assert.match(job.summary, /Experiment <code>agent<\/code> against <code>main<\/code>/)
    assert.match(job.summary, /<code>main<\/code> at <code>ba5eba5<\/code>/)
  })
  await t.test('and passes when none did', async () => {
    const { job, end } = await runJob(options, (env) => experiment(env, 'same', 24))
    assert.equal(end.status, 0, end.log)
    assert.match(job.summary, /No regression/)
  })
  await t.test('and goes on without permission to read artifacts', async () => {
    github.refuse = true
    const { job, begin, end } = await runJob(options, async (env) => {
      await sendRun(env, answer())
    })
    github.refuse = false
    assert.match(begin.log, /actions: read/)
    assert.equal(end.status, 0, end.log)
    assert.doesNotMatch(job.summary, /Against/)
  })
})

test('one comment follows the pull request', async () => {
  github.comments.length = 0
  const push = async (runId: number, step: Step, event = pullRequest()) => {
    const options = { event, runId, inputs: { comment: 'true', artifact: 'false' } }
    const { end } = await runJob(options, async (env) => {
      await sendRun(env, step)
    })
    assert.equal(end.status, 0, end.log)
    return end.log
  }
  await push(1001, answer())
  const [first] = github.comments
  assert.ok(first)
  assert.match(
    first.body,
    /^<!-- mcpd-action \S+ 1001 -->\n## mcpd: the run did not fail in <code>test<\/code>/,
  )
  assert.match(first.body, /\[The whole report\]\(https:\/\/github\.com\/acme\/shop\/actions\/runs\/1001\)/)
  // Somebody else's copy of the marker is not the comment to update.
  github.comments.unshift({ id: 50, body: first.body, mine: false })

  await push(1003, failing)
  assert.equal(github.comments.length, 2)
  assert.match(github.comments[1]?.body ?? '', /1 of 1 run failed/)
  await push(1002, answer())
  assert.match(github.comments[1]?.body ?? '', /mcpd-action \S+ 1003/)

  const log = await push(1004, answer(), pullRequest('mallory/shop'))
  assert.match(log, /may not write comments/)
  github.refuse = true
  assert.match(await push(1005, answer()), /pull-requests: write/)
  github.refuse = false
})

test('the code of a fork gets no key', async () => {
  for (const event of ['pull_request', 'pull_request_target']) {
    const inputs = {
      endpoint: 'https://mcpd.example',
      'api-key': 'mk_secret_of_acme',
      'read-key': 'mk_secret_2',
      'write-key': 'mk_secret_3',
      artifact: 'false',
    }
    const { job, begin } = await runJob(
      { inputs, event: pullRequest('mallory/shop', event) },
      async (env) => {
        assert.match(env.MCPD_ENDPOINT ?? '', /^http:\/\/127\.0\.0\.1:/)
        await sendRun(env, answer())
      },
    )
    assert.match(begin.log, /::notice title=mcpd::This job runs the code of a fork/)
    assert.doesNotMatch(job.files, /mk_secret|mcpd\.example/)
    assert.match(job.summary, /the run did not fail/)
  }
})

test('two jobs at once in one mcpd outside', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'own-'))
  const { path } = await install('latest', join(folder, 'bin'))
  const daemon = await start(path, folder, 'shop', { MCPD_INGEST_KEYS: 'sends', MCPD_READ_KEYS: 'reads' })
  t.after(() => stop(daemon.pid))
  const inputs = { endpoint: daemon.endpoint, 'api-key': 'sends', 'read-key': 'reads' }
  const [one, two] = await Promise.all([
    runJob({ inputs }, async (env) => {
      await sendRun(env, answer())
      await sendRun(env, answer())
    }),
    runJob({ inputs }, async (env) => {
      await sendRun(env, failing)
    }),
  ])
  assert.match(one.job.summary, /## mcpd: 2 runs, none failed/)
  assert.match(two.job.summary, /## mcpd: 1 of 1 run failed/)
  assert.match(
    one.job.summary,
    /<a href="http:\/\/127\.0\.0\.1:\d+\/app\?project=shop&amp;trace=[0-9a-f]{32}">/,
  )
  assert.match(one.begin.log, /::add-mask::sends\n::add-mask::reads\n/)
  assert.equal(one.job.env.MCPD_API_KEY, 'sends')
  assert.doesNotMatch(one.job.files, /reads/)
  assert.equal(await fetch(`${daemon.endpoint}/healthz`).then((health) => health.status), 200)

  await t.test('a wrong key is reported at the start and does not stop the job', async () => {
    const { begin, end } = await runJob({ inputs: { ...inputs, 'read-key': 'wrong' } }, async () => {})
    assert.match(begin.log, /::warning title=mcpd::The job cannot read from .* answered 401/)
    assert.equal(end.status, 0)
    assert.match(end.log, /could not be read/)
  })
  await t.test('a key that only sends says what is missing', async () => {
    const { begin } = await runJob({ inputs: { ...inputs, 'read-key': '' } }, async () => {})
    assert.match(begin.log, /::warning title=mcpd::.*Give read-key a key with the read scope\./)
  })
  await t.test('a write key gives the job what an experiment needs', async () => {
    const { job, begin } = await runJob({ inputs: { ...inputs, 'write-key': 'writes' } }, async () => {})
    assert.match(begin.log, /::add-mask::writes\n/)
    assert.equal(job.env.MCPD_API_KEY, 'sends')
    assert.equal(job.env.MCPD_READ_KEY, 'reads')
    assert.equal(job.env.MCPD_WRITE_KEY, 'writes')
  })
  await t.test('but it fails a job with limits', async () => {
    const { end } = await runJob(
      { inputs: { ...inputs, 'read-key': 'wrong', 'max-cost': '1' } },
      async () => {},
    )
    assert.equal(end.status, 1)
  })
})

test('an mcpd that does not answer does not stop the job', async () => {
  const inputs = { endpoint: 'http://127.0.0.1:9', 'api-key': 'k' }
  const { begin, end } = await runJob({ inputs }, async () => {})
  assert.match(begin.log, /::warning title=mcpd::The job cannot read from/)
  assert.equal(end.status, 0, end.log)
})

test('a release that does not exist fails at once', async () => {
  const job = new FakeJob(github, { inputs: { version: '0.0.1' } })
  const begin = await job.start()
  assert.equal(begin.status, 1)
  assert.match(begin.log, /::error title=mcpd::mcpd has no release 0\.0\.1/)
  assert.equal((await job.end()).status, 0)
})
