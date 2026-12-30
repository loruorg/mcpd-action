/** The start of the job: gives the steps after it an mcpd to record to. */
import { randomUUID } from 'node:crypto'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { addPath, annotate, info, mask, messageOf, SettingError, setEnv, setOutput } from './actions.ts'
import { type Binary, databasePath, install, releaseTarget, start } from './daemon.ts'
import { GitHub, isRefused } from './github.ts'
import { type Job, readJob } from './job.ts'
import { Mcpd } from './mcpd.ts'
import { type Session, saveSession } from './session.ts'
import { readSettings, type Settings } from './settings.ts'
import { unzip } from './zip.ts'

/** A larger database of the base branch would cost the job more time than the comparison is worth. */
const MAX_BASELINE_BYTES = 256 * 1024 * 1024

/** Adds attributes that the user did not set, in the format of OTEL_RESOURCE_ATTRIBUTES. */
export function withAttributes(existing: string, added: Record<string, string>): string {
  const names = new Set(existing.split(',').map((pair) => pair.split('=')[0]?.trim()))
  const missing = Object.entries(added).filter(([name]) => !names.has(name))
  return [existing, ...missing.map(([name, value]) => `${name}=${encodeURIComponent(value)}`)]
    .filter((pair) => pair !== '')
    .join(',')
}

/** Tells the SDKs and each OpenTelemetry exporter of the job where to send, and what the runs belong to. */
function exportSettings(
  endpoint: string,
  apiKey: string,
  project: string,
  commit: string,
  marker: string,
): void {
  setOutput('endpoint', endpoint)
  setEnv('MCPD_ENDPOINT', endpoint)
  if (project !== '') setEnv('MCPD_PROJECT', project)
  if (process.env.MCPD_ENVIRONMENT === undefined) setEnv('MCPD_ENVIRONMENT', 'ci')
  setEnv('MCPD_SERVICE_VERSION', marker)
  setEnv('OTEL_EXPORTER_OTLP_ENDPOINT', endpoint)
  setEnv('OTEL_EXPORTER_OTLP_PROTOCOL', 'http/protobuf')
  if (apiKey !== '') {
    setEnv('MCPD_API_KEY', apiKey)
    setEnv('OTEL_EXPORTER_OTLP_HEADERS', `x-mcpd-key=${encodeURIComponent(apiKey)}`)
  }
  setEnv(
    'OTEL_RESOURCE_ATTRIBUTES',
    withAttributes(process.env.OTEL_RESOURCE_ATTRIBUTES ?? '', {
      'deployment.environment.name': 'ci',
      'mcpd.release': commit,
      'mcpd.run_id': marker,
      ...(project !== '' && { 'mcpd.project': project }),
    }),
  )
}

/** Puts the database of the base branch's newest run in place, so that both can be compared in one mcpd. */
async function fetchBaseline(job: Job, settings: Settings, folder: string): Promise<Session['baseline']> {
  if (!job.pull || settings.githubToken === '') return undefined
  const { baseBranch } = job.pull
  try {
    const github = new GitHub(job, settings.githubToken)
    const artifact = await github.newestArtifact(settings.artifactName, baseBranch)
    if (!artifact) {
      info(
        `No earlier run of this workflow on ${baseBranch} kept the artifact ${settings.artifactName}, so there is nothing to compare with.`,
      )
      return undefined
    }
    if (artifact.size > MAX_BASELINE_BYTES) {
      info(`The database of ${baseBranch} is larger than 256 MB, so the action does not compare with it.`)
      return undefined
    }
    const archive = join(folder, 'baseline.zip')
    await github.downloadArtifact(artifact.id, archive)
    const found = await unzip(archive, 'mcpd.db', databasePath(folder))
    rmSync(archive, { force: true })
    return found ? { branch: baseBranch, commit: artifact.commit } : undefined
  } catch (error) {
    rmSync(databasePath(folder), { force: true })
    info(
      isRefused(error)
        ? `The job may not read the artifacts of ${baseBranch}, so it is not compared. Add the permission "actions: read" to the job.`
        : `The database of ${baseBranch} could not be read, so it is not compared: ${messageOf(error)}`,
    )
    return undefined
  }
}

async function startLocal(job: Job, settings: Settings, binary: Binary, startedAt: string): Promise<Session> {
  const folder = join(process.env.RUNNER_TEMP ?? '/tmp', `mcpd-${randomUUID()}`)
  mkdirSync(folder, { recursive: true })
  let baseline = await fetchBaseline(job, settings, folder)
  const daemon = await start(binary.path, folder, settings.project).catch((error: unknown) => {
    if (!baseline) throw error
    // An mcpd that is older than the one that wrote the database may not read it.
    info(
      `mcpd ${binary.version} does not start with the database of ${baseline.branch}, so it is not compared.`,
    )
    baseline = undefined
    for (const end of ['', '-wal', '-shm']) rmSync(databasePath(folder) + end, { force: true })
    return start(binary.path, folder, settings.project)
  })
  exportSettings(daemon.endpoint, '', settings.project, job.commit, job.commit.slice(0, 7))
  info(`mcpd ${binary.version} listens on ${daemon.endpoint}.`)
  return {
    startedAt,
    endpoint: daemon.endpoint,
    binary: binary.path,
    daemon: { pid: daemon.pid, folder },
    ...(baseline && { baseline }),
  }
}

async function useRemote(
  job: Job,
  settings: Settings,
  remote: NonNullable<Settings['remote']>,
  startedAt: string,
): Promise<Session> {
  mask(remote.apiKey)
  // The project can hold the runs of other jobs, so the runs of this one carry a name that only it has.
  const marker = `${job.commit.slice(0, 7)}-${job.runId}-${job.attempt}-${randomUUID().slice(0, 8)}`
  exportSettings(remote.endpoint, remote.apiKey, settings.project, job.commit, marker)
  await new Mcpd({ ...remote, project: settings.project || '*' }).check().catch((error: unknown) => {
    annotate(
      'warning',
      `The job cannot read from ${remote.endpoint}, so its report will be missing: ${messageOf(error)}`,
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

const installFolder = (): string => join(process.env.RUNNER_TEMP ?? '/tmp', 'mcpd-bin')

export async function prepare(): Promise<void> {
  const startedAt = new Date().toISOString()
  const settings = readSettings()
  const job = readJob()
  if (settings.remote && !job.fromFork) {
    saveSession(await useRemote(job, settings, settings.remote, startedAt))
    return
  }
  if (settings.remote) {
    mask(settings.remote.apiKey)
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
