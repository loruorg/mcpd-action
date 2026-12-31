/** The inputs of the action, checked before anything starts. */
import { amountInput, booleanInput, countInput, durationInput, input, SettingError } from './actions.ts'

export const HOSTED_ENDPOINT = 'https://api.mcpd.sh'

export interface Limits {
  maxCost?: number
  maxFailedRuns?: number
  maxDurationMs?: number
}

export interface Remote {
  endpoint: string
  /** Goes to the steps of the job, which send their runs with it. */
  apiKey: string
  /** Reads the runs back for the report. It stays in the action when there is no write key. */
  readKey: string
  /** For experiments, which read and write. The steps of the job then get the read key too. */
  writeKey: string
}

export interface Settings {
  /** An mcpd outside the job. Absent when the action has to start one. */
  remote?: Remote
  project: string
  version: string
  limits: Limits
  baseline: string
  failOnRegression: boolean
  comment: boolean
  artifact: boolean
  artifactName: string
  githubToken: string
}

function readRemote(): Remote | undefined {
  const apiKey = input('api-key')
  const endpoint = input('endpoint') || (apiKey === '' ? '' : HOSTED_ENDPOINT)
  if (endpoint === '') return undefined
  if (!URL.canParse(endpoint) || !/^https?:$/.test(new URL(endpoint).protocol)) {
    throw new SettingError('endpoint must be an address such as https://api.mcpd.sh.')
  }
  return {
    endpoint: endpoint.replace(/\/+$/, ''),
    apiKey,
    readKey: input('read-key') || apiKey,
    writeKey: input('write-key'),
  }
}

function readLimits(): Limits {
  const maxCost = amountInput('max-cost')
  const maxFailedRuns = countInput('max-failed-runs')
  const maxDurationMs = durationInput('max-duration')
  return {
    ...(maxCost !== undefined && { maxCost }),
    ...(maxFailedRuns !== undefined && { maxFailedRuns }),
    ...(maxDurationMs !== undefined && { maxDurationMs }),
  }
}

export function readSettings(): Settings {
  const remote = readRemote()
  const version = (input('version') || 'latest').replace(/^v(?=\d)/, '')
  if (version !== 'latest' && !/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(version)) {
    throw new SettingError(`version must be latest or a release such as 0.2.0, not "${version}".`)
  }
  const artifactName = input('artifact-name')
  const artifact = booleanInput('artifact')
  if (artifact && !/^[^":<>|*?\r\n\\/]{1,200}$/.test(artifactName)) {
    throw new SettingError('artifact-name must be a name without any of the characters " : < > | * ? \\ /.')
  }
  return {
    ...(remote && { remote }),
    project: input('project'),
    version,
    limits: readLimits(),
    baseline: input('baseline'),
    failOnRegression: booleanInput('fail-on-regression'),
    comment: booleanInput('comment'),
    artifact,
    artifactName,
    githubToken: input('github-token'),
  }
}
