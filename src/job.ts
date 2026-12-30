/** The job that the action runs in, from the runner's environment and the event. */
import { readFileSync } from 'node:fs'
import { type Json, number, object, text } from './json.ts'

export interface PullRequest {
  number: number
  baseBranch: string
}

export interface Job {
  repository: string
  repositoryId: string
  runId: string
  attempt: string
  name: string
  /** The commit under test. For a pull request, its head and not the merge commit. */
  commit: string
  /** The path of the workflow file, such as `.github/workflows/test.yml`. */
  workflow: string
  serverUrl: string
  apiUrl: string
  graphqlUrl: string
  pull?: PullRequest
  /**
   * The event runs the code of a fork. GitHub gives such a job no secrets for `pull_request`, but it does
   * for `pull_request_target` and `workflow_run`, so the action must not hand them on.
   */
  fromFork: boolean
  /** GitHub gave the job no secrets and a token that only reads. */
  readOnly: boolean
}

function readEvent(path: string | undefined): Json {
  if (!path) return {}
  try {
    return object(JSON.parse(readFileSync(path, 'utf8')))
  } catch {
    return {}
  }
}

/** Whether the code of the event is in another repository. A deleted fork has no repository at all. */
function isFork(event: Json, repository: string): boolean {
  const pull = event.pull_request
  if (pull !== undefined) return text(object(object(object(pull).head).repo).full_name) !== repository
  const run = event.workflow_run
  if (run !== undefined) return text(object(object(run).head_repository).full_name) !== repository
  return false
}

export function readJob(env: NodeJS.ProcessEnv = process.env): Job {
  const event = readEvent(env.GITHUB_EVENT_PATH)
  const repository = env.GITHUB_REPOSITORY ?? ''
  const eventName = env.GITHUB_EVENT_NAME ?? ''
  const pull = object(event.pull_request)
  const pullNumber = number(pull.number)
  const baseBranch = text(object(pull.base).ref)
  const fromFork = isFork(event, repository)
  return {
    repository,
    repositoryId: env.GITHUB_REPOSITORY_ID ?? '',
    runId: env.GITHUB_RUN_ID ?? '',
    attempt: env.GITHUB_RUN_ATTEMPT ?? '1',
    name: env.GITHUB_JOB ?? '',
    commit: text(object(pull.head).sha) ?? env.GITHUB_SHA ?? '',
    workflow: (env.GITHUB_WORKFLOW_REF ?? '').replace(`${repository}/`, '').replace(/@.*$/s, ''),
    serverUrl: env.GITHUB_SERVER_URL ?? 'https://github.com',
    apiUrl: env.GITHUB_API_URL ?? 'https://api.github.com',
    graphqlUrl: env.GITHUB_GRAPHQL_URL ?? 'https://api.github.com/graphql',
    ...(pullNumber !== undefined && baseBranch !== undefined && { pull: { number: pullNumber, baseBranch } }),
    fromFork,
    readOnly: eventName === 'pull_request' && (fromFork || env.GITHUB_ACTOR === 'dependabot[bot]'),
  }
}
