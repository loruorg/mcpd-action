/** The end of the job: reads the runs back, reports them and holds them to the limits. */
import { appendFileSync } from 'node:fs'
import { annotate, info, messageOf } from './actions.ts'
import { uploadArtifact } from './artifact.ts'
import { databasePath, stop } from './daemon.ts'
import { GitHub, isRefused } from './github.ts'
import { type Job, readJob } from './job.ts'
import { Mcpd, type Run } from './mcpd.ts'
import { formats, render, type View } from './render.ts'
import { type Check, check, collect, type Report } from './report.ts'
import { readSession, type Session } from './session.ts'
import { HOSTED_ENDPOINT, readSettings, type Settings } from './settings.ts'

/** GitHub takes 1 MiB for a summary and 65,536 characters for a comment. */
const MAX_SUMMARY_RUNS = 200
const MAX_COMMENT_RUNS = 15
const MAX_COMMENT_LENGTH = 65_000

const hasLimits = ({ limits }: Settings): boolean => Object.keys(limits).length > 0

/** The page of a run. The hosted mcpd has its interface and its API on two addresses. */
function runLink(endpoint: string): (run: Run) => string {
  const site = endpoint === HOSTED_ENDPOINT ? 'https://mcpd.sh' : endpoint
  return (run) => `${site}/app?${new URLSearchParams({ project: run.project, trace: run.traceId })}`
}

/** Quotes a value for a shell, because the names of a job and an artifact can hold anything. */
const quoted = (value: string): string =>
  /^[\w./-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`

function openCommands(job: Job, artifact: string): string {
  const folder = `mcpd-${job.runId}`
  return [
    'Read the runs with their prompts and answers on your machine:',
    [
      '```sh',
      `gh run download ${job.runId} -R ${job.repository} -n ${quoted(artifact)} -D ${folder}`,
      `docker run --rm -p 127.0.0.1:4317:4317 -v "$PWD/${folder}:/data" --user "$(id -u)" ghcr.io/loruorg/mcpd`,
      '```',
    ].join('\n'),
    'Then open http://localhost:4317/app.',
  ].join('\n\n')
}

/** Stores the database. What it answers goes under the report. */
async function keepDatabase(job: Job, settings: Settings, folder: string): Promise<string> {
  const database = databasePath(folder)
  const runsDatabase = database.replace(/\.db$/, '.runs.db')
  try {
    await uploadArtifact(
      settings.artifactName,
      [database, runsDatabase].flatMap((path) => [path, `${path}-wal`]),
    )
    return openCommands(job, settings.artifactName)
  } catch (error) {
    annotate('warning', `The database was not stored as an artifact: ${messageOf(error)}`)
    return ''
  }
}

/** The hidden first line of a comment: which job it reports, and which run of it. */
const commentMarker = (job: Job, settings: Settings): string =>
  `<!-- mcpd-action ${encodeURIComponent(`${job.workflow} ${settings.artifactName}`).replaceAll('-', '%2D')} `

const runOf = (body: string): number => Number(/^<!-- mcpd-action \S+ (\d+)/.exec(body)?.[1] ?? 0)

async function comment(job: Job, settings: Settings, body: string): Promise<void> {
  if (!job.pull) return
  if (job.fromFork) {
    info('The report is in the job summary only: the token of this pull request may not write comments.')
    return
  }
  const marker = commentMarker(job, settings)
  try {
    await new GitHub(job, settings.githubToken).writeComment(
      job.pull,
      marker,
      `${marker}${job.runId} -->\n${body}`,
      (existing) => runOf(existing) > Number(job.runId),
    )
  } catch (error) {
    annotate(
      'warning',
      isRefused(error)
        ? 'The job may not write a comment. Add the permission "pull-requests: write" to the job.'
        : `The comment was not written: ${messageOf(error)}`,
    )
  }
}

async function readReport(session: Session, settings: Settings): Promise<Report> {
  const { baseline, marker } = session
  const mcpd = new Mcpd({
    endpoint: session.endpoint,
    apiKey: session.daemon ? '' : (settings.remote?.readKey ?? ''),
    project: session.daemon ? '*' : settings.project || '*',
  })
  return collect({
    mcpd,
    binary: session.binary,
    // Alone in its database, the job owns each run, also one that a test gave a time of its own.
    selection: {
      ...((baseline || marker !== undefined) && { from: session.startedAt }),
      ...(marker !== undefined && { marker }),
    },
    baselineExperiment: settings.baseline,
    ...(baseline && { baseline }),
  })
}

function failOn(checks: readonly Check[]): void {
  for (const one of checks.filter((one) => !one.passed)) {
    annotate('error', `${one.name}: ${one.detail}.`)
    process.exitCode = 1
  }
}

export async function finish(): Promise<void> {
  const session = readSession()
  if (!session) return
  const settings = readSettings()
  const job = readJob()
  if (session.problem !== undefined) {
    if (hasLimits(settings)) throw new Error('mcpd did not run, so the limits of the job were not checked.')
    return
  }

  let report: Report | undefined
  let failure: unknown
  try {
    report = await readReport(session, settings)
  } catch (error) {
    failure = error
  }
  let footer = ''
  if (session.daemon) {
    await stop(session.daemon.pid)
    if (settings.artifact && report?.totals.runs !== 0)
      footer = await keepDatabase(job, settings, session.daemon.folder)
  }
  if (!report) {
    const problem = `The runs of the job could not be read: ${messageOf(failure)}`
    if (hasLimits(settings)) throw new Error(problem)
    annotate('warning', problem)
    return
  }

  const jobLink = `${job.serverUrl}/${job.repository}/actions/runs/${job.runId}`
  const checks = check(report, settings.limits, settings.failOnRegression, formats)
  const view: View = {
    checks,
    maxRuns: MAX_SUMMARY_RUNS,
    footer,
    ...(!session.daemon && { runLink: runLink(session.endpoint) }),
  }
  const summary = process.env.GITHUB_STEP_SUMMARY
  if (summary) appendFileSync(summary, render(report, view))
  if (settings.comment) {
    const short = {
      ...view,
      // The jobs of a matrix have one name, but each has an artifact name of its own.
      job: settings.artifactName.replace(/^mcpd-/, '') || job.name,
      maxRuns: MAX_COMMENT_RUNS,
      footer: `[The whole report](${jobLink})`,
    }
    let body = render(report, short)
    for (let runs = MAX_COMMENT_RUNS; body.length > MAX_COMMENT_LENGTH && runs > 0; runs -= 5) {
      body = render(report, { ...short, maxRuns: runs - 5 })
    }
    await comment(job, settings, body)
  }
  info(`${report.totals.runs} runs, ${report.totals.failed} failed, ${formats.cost(report.totals.cost)}.`)
  if (report.comparisons.some((one) => one.problem !== undefined)) {
    annotate('warning', 'An experiment was not compared. The job summary says why.')
  }
  failOn(checks)
}
