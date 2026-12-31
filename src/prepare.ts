/** The start of the job: gives the steps after it an mcpd to record to. */
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { addPath, annotate, info, mask, messageOf, SettingError, setEnv, setOutput } from './actions.ts'
import { type Binary, type Daemon, databasePath, install, releaseTarget, start } from './daemon.ts'
import { GitHub, isRefused } from './github.ts'
import { type Job, readJob } from './job.ts'
import { Mcpd } from './mcpd.ts'
import { type Session, saveSession } from './session.ts'
import { type Remote, readSettings, type Settings } from './settings.ts'
import { unzip } from './zip.ts'

/** A larger database of the base branch would cost the job more time than the comparison is worth. */
const MAX_BASELINE_BYTES = 256 * 1024 * 1024

const runnerTemp = (): string => process.env.RUNNER_TEMP ?? '/tmp'
const installFolder = (): string => join(runnerTemp(), 'mcpd-bin')

/** A folder of its own for each database. The runner empties its temp folder after the job. */
function newFolder(): string {
  const folder = join(runnerTemp(), `mcpd-${randomUUID()}`)
  mkdirSync(folder, { recursive: true })
  return folder
}

/** Adds attributes to a value of OTEL_RESOURCE_ATTRIBUTES. The ones that are there stay. */
export function withAttributes(existing: string, added: Record<string, string>): string {
  const names = new Set(existing.split(',').map((pair) => pair.split('=')[0]?.trim()))
  const missing = Object.entries(added).filter(([name]) => !names.has(name))
  return [existing, ...missing.map(([name, value]) => `${name}=${encodeURIComponent(value)}`)]
    .filter((pair) => pair !== '')
    .join(',')
}

const withoutVersion = (attributes: string): string =>
  attributes
    .split(',')
    .filter((pair) => !/^\s*service\.version\s*=/.test(pair))
    .join(',')

interface Target {
  endpoint: string
  apiKey: string
  project: string
  /** The service version of the runs. */
  version: string
  /** Whether the version has to replace the one of the user, because the report finds the runs by it. */
  force: boolean
}

/** Tells the SDKs and each OpenTelemetry exporter of the job where to send. */
function exportSettings({ endpoint, apiKey, project, version, force }: Target): void {
  const { MCPD_ENVIRONMENT, MCPD_SERVICE_VERSION, OTEL_RESOURCE_ATTRIBUTES = '' } = process.env
  setOutput('endpoint', endpoint)
  setEnv('MCPD_ENDPOINT', endpoint)
  if (project !== '') setEnv('MCPD_PROJECT', project)
  if (!MCPD_ENVIRONMENT) setEnv('MCPD_ENVIRONMENT', 'ci')
  if (force || !MCPD_SERVICE_VERSION) setEnv('MCPD_SERVICE_VERSION', version)
  setEnv('OTEL_EXPORTER_OTLP_ENDPOINT', endpoint)
  setEnv('OTEL_EXPORTER_OTLP_PROTOCOL', 'http/protobuf')
  if (apiKey !== '') {
    setEnv('MCPD_API_KEY', apiKey)
    setEnv('OTEL_EXPORTER_OTLP_HEADERS', `x-mcpd-key=${encodeURIComponent(apiKey)}`)
  }
  setEnv(
    'OTEL_RESOURCE_ATTRIBUTES',
    withAttributes(force ? withoutVersion(OTEL_RESOURCE_ATTRIBUTES) : OTEL_RESOURCE_ATTRIBUTES, {
      'deployment.environment.name': 'ci',
      'service.version': version,
      ...(project !== '' && { 'mcpd.project': project }),
    }),
  )
}

interface FetchedBaseline {
  folder: string
  branch: string
  commit: string
}

/** Gets the database of the base branch's newest run, so that both can be compared in one mcpd. */
async function fetchBaseline(job: Job, settings: Settings): Promise<FetchedBaseline | undefined> {
  if (!job.pull || settings.githubToken === '') return undefined
  const { baseBranch: branch } = job.pull
  try {
    const github = new GitHub(job, settings.githubToken)
    const artifact = await github.newestArtifact(settings.artifactName, branch)
    if (!artifact) {
      info(
        `No run of this workflow on ${branch} kept the artifact ${settings.artifactName}, so there is nothing to compare with.`,
      )
      return undefined
    }
    if (artifact.size > MAX_BASELINE_BYTES) {
      info(`The database of ${branch} is larger than 256 MB, so the action does not compare with it.`)
      return undefined
    }
    const folder = newFolder()
    const archive = join(folder, 'baseline.zip')
    await github.downloadArtifact(artifact.id, archive)
    if (!(await unzip(archive, 'mcpd.db', databasePath(folder)))) return undefined
    await unzip(archive, 'mcpd.db-wal', `${databasePath(folder)}-wal`)
    return { folder, branch, commit: artifact.commit }
  } catch (error) {
    info(
      isRefused(error)
        ? `The job may not read the artifacts of ${branch}, so it is not compared. Add the permission "actions: read" to the job.`
        : `The database of ${branch} could not be read, so it is not compared: ${messageOf(error)}`,
    )
    return undefined
  }
}

async function startLocal(job: Job, settings: Settings, binary: Binary, startedAt: string): Promise<Session> {
  let baseline = await fetchBaseline(job, settings)
  let daemon: Daemon | undefined
  if (baseline) {
    const { branch, folder } = baseline
    daemon = await start(binary.path, folder, settings.project).catch(() => undefined)
    if (!daemon) {
      // An mcpd that is older than the one that wrote the database may not read it.
      info(`mcpd ${binary.version} does not start with the database of ${branch}, so it is not compared.`)
      baseline = undefined
    }
  }
  daemon ??= await start(binary.path, newFolder(), settings.project)
  exportSettings({
    endpoint: daemon.endpoint,
    apiKey: '',
    project: settings.project,
    version: job.commit.slice(0, 7),
    force: false,
  })
  info(`mcpd ${binary.version} listens on ${daemon.endpoint}.`)
  return {
    startedAt,
    endpoint: daemon.endpoint,
    binary: binary.path,
    daemon: { pid: daemon.pid, folder: daemon.folder },
    ...(baseline && { baseline: { branch: baseline.branch, commit: baseline.commit } }),
  }
}

function maskKeys({ apiKey, readKey, writeKey }: Remote): void {
  mask(apiKey)
  mask(readKey)
  mask(writeKey)
}

async function useRemote(job: Job, settings: Settings, remote: Remote, startedAt: string): Promise<Session> {
  maskKeys(remote)
  // The project can hold the runs of other jobs, so the runs of this one carry a version that only it has.
  const marker = `${job.commit.slice(0, 7)}-${job.runId}-${job.attempt}-${randomUUID().slice(0, 8)}`
  const { endpoint, apiKey, readKey, writeKey } = remote
  exportSettings({ endpoint, apiKey, project: settings.project, version: marker, force: true })
  if (writeKey !== '') {
    setEnv('MCPD_WRITE_KEY', writeKey)
    if (readKey !== '') setEnv('MCPD_READ_KEY', readKey)
  }
  const reader = new Mcpd({ endpoint, apiKey: readKey, project: settings.project || '*' })
  await reader.check().catch((error: unknown) => {
    const hint = isRefused(error) ? ' Give read-key a key with the read scope.' : ''
    annotate(
      'warning',
      `The job cannot read from ${endpoint}, so it gets no report.${hint} ${messageOf(error)}`,
    )
  })
  let binary: Binary | undefined
  if (releaseTarget() !== undefined) {
    binary = await install(settings.version, installFolder()).catch((error: unknown) => {
      if (error instanceof SettingError) throw error
      annotate('warning', `mcpd could not be installed, so experiments are not compared: ${messageOf(error)}`)
      return undefined
    })
  }
  if (binary) addPath(installFolder())
  info(`The runs of this job go to ${remote.endpoint}.`)
  return { startedAt, endpoint: remote.endpoint, marker, ...(binary && { binary: binary.path }) }
}

export async function prepare(): Promise<void> {
  const startedAt = new Date().toISOString()
  const settings = readSettings()
  const job = readJob()
  if (settings.remote && !job.fromFork) {
    saveSession(await useRemote(job, settings, settings.remote, startedAt))
    return
  }
  if (settings.remote) {
    maskKeys(settings.remote)
    annotate(
      'notice',
      'This job runs the code of a fork. It does not get your key: its runs go to an mcpd in the job.',
    )
  }
  try {
    const binary = await install(settings.version, installFolder())
    addPath(installFolder())
    saveSession(await startLocal(job, settings, binary, startedAt))
  } catch (error) {
    if (error instanceof SettingError) throw error
    // The agent and its tests can still run. A job with limits fails at its end, because nothing holds them.
    annotate('warning', `mcpd is not running, so nothing is recorded: ${messageOf(error)}`)
    saveSession({ startedAt, endpoint: '', problem: messageOf(error) })
  }
}
