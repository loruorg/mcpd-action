/** Runs the two parts of the action the way a runner does, with a stand-in for GitHub's services. */
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { list, object, text } from '../../src/json.ts'

const ROOT = resolve(import.meta.dirname, '../..')

export interface Artifact {
  id: number
  name: string
  branch: string
  repositoryId: number
  event: string
  workflow: string
  content: Buffer
}

export interface Comment {
  id: number
  body: string
  mine: boolean
}

async function bodyOf(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks)
}

/** Artifacts and comments, as GitHub answers them. */
export class FakeGitHub {
  readonly artifacts: Artifact[] = []
  readonly comments: Comment[] = []
  /** The next uploads belong to a run with these facts. */
  uploads = { branch: 'main', repositoryId: 1, event: 'push', workflow: '.github/workflows/test.yml' }
  /** Answers 403 to each request of the REST API. */
  refuse = false
  #server: Server
  #waiting = new Map<string, Buffer>()

  constructor() {
    this.#server = createServer(async (request, response) => {
      const body = await bodyOf(request)
      const url = new URL(request.url ?? '/', this.url)
      const [status, answer] = this.#answer(request, url, body)
      response.writeHead(status).end(Buffer.isBuffer(answer) ? answer : JSON.stringify(answer))
    })
  }

  #answer(request: IncomingMessage, url: URL, body: Buffer): [number, unknown] {
    const path = url.pathname
    if (path.startsWith('/twirp/')) {
      const name = String(object(JSON.parse(body.toString())).name)
      if (path.endsWith('/CreateArtifact')) {
        return [
          200,
          { ok: true, signed_upload_url: `${this.url}/blob/${encodeURIComponent(name)}?sig=secret` },
        ]
      }
      const content = this.#waiting.get(name)
      if (!content) return [400, {}]
      this.artifacts.unshift({ ...this.uploads, id: 100 + this.artifacts.length, name, content })
      return [200, { ok: true, artifact_id: '1' }]
    }
    if (path.startsWith('/blob/')) {
      if (
        request.headers['x-ms-blob-type'] !== 'BlockBlob' ||
        request.headers['content-length'] === undefined
      )
        return [400, {}]
      this.#waiting.set(decodeURIComponent(path.slice(6)), body)
      return [201, {}]
    }
    if (this.refuse) return [403, { message: 'Resource not accessible by integration' }]
    if (path === '/graphql') {
      const nodes = this.comments.map(({ id, body, mine }) => ({
        databaseId: id,
        body,
        viewerDidAuthor: mine,
      }))
      const comments = { nodes, pageInfo: { hasPreviousPage: false, startCursor: null } }
      return [200, { data: { repository: { pullRequest: { comments } } } }]
    }
    if (path.endsWith('/actions/artifacts')) {
      const found = this.artifacts.filter(({ name }) => name === url.searchParams.get('name'))
      return [
        200,
        {
          artifacts: found.map((one) => ({
            id: one.id,
            size_in_bytes: one.content.length,
            expired: false,
            workflow_run: {
              id: one.id,
              head_branch: one.branch,
              head_repository_id: one.repositoryId,
              head_sha: 'ba5e'.repeat(10),
            },
          })),
        },
      ]
    }
    const id = Number(/\/(\d+)(\/zip)?$/.exec(path)?.[1])
    const artifact = this.artifacts.find((one) => one.id === id)
    if (path.endsWith('/zip') && artifact) return [200, artifact.content]
    if (path.includes('/actions/runs/') && artifact)
      return [200, { path: artifact.workflow, event: artifact.event }]
    const content = text(object(JSON.parse(body.toString() || '{}')).body) ?? ''
    if (request.method === 'POST' && path.endsWith('/comments')) {
      this.comments.push({ id: this.comments.length + 1, body: content, mine: true })
      return [201, {}]
    }
    const comment = this.comments.find((one) => one.id === id)
    if (request.method === 'PATCH' && comment) {
      comment.body = content
      return [200, {}]
    }
    return [404, { message: 'Not Found' }]
  }

  get url(): string {
    return `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`
  }

  async start(): Promise<void> {
    await new Promise<void>((done) => this.#server.listen(0, '127.0.0.1', done))
  }

  stop(): void {
    this.#server.closeAllConnections()
    this.#server.close()
  }
}

/** Reads what a step wrote to one of the runner's files. */
function readVariables(path: string): Record<string, string> {
  const values: Record<string, string> = {}
  for (const [, name, , value] of readFileSync(path, 'utf8').matchAll(/^(\S+?)<<(\S+)\n([\s\S]*?)\n\2$/gm)) {
    if (name !== undefined) values[name] = value ?? ''
  }
  return values
}

export interface JobOptions {
  inputs?: Record<string, string>
  event?: { name: string; payload: object }
  env?: Record<string, string>
  runId?: number
}

export interface StepResult {
  status: number
  log: string
}

const DEFAULTS = {
  artifact: 'true',
  'artifact-name': 'mcpd-test',
  'fail-on-regression': 'true',
  version: 'latest',
  'github-token': 'token',
}

/** One job. `start` is the step of the action, `end` what the runner does after the last step. */
export class FakeJob {
  readonly #env: NodeJS.ProcessEnv
  readonly #folder = mkdtempSync(join(tmpdir(), 'job-'))

  constructor(github: FakeGitHub, options: JobOptions = {}) {
    const file = (name: string, content = '') => {
      const path = join(this.#folder, name)
      writeFileSync(path, content)
      return path
    }
    const temp = join(this.#folder, 'temp')
    mkdirSync(temp)
    const claims = Buffer.from(JSON.stringify({ scp: 'Actions.Results:run:job' })).toString('base64url')
    this.#env = {
      PATH: process.env.PATH,
      HOME: this.#folder,
      RUNNER_TEMP: temp,
      GITHUB_ENV: file('env'),
      GITHUB_OUTPUT: file('output'),
      GITHUB_STATE: file('state'),
      GITHUB_PATH: file('path'),
      GITHUB_STEP_SUMMARY: file('summary'),
      GITHUB_EVENT_PATH: file('event.json', JSON.stringify(options.event?.payload ?? {})),
      GITHUB_EVENT_NAME: options.event?.name ?? 'push',
      GITHUB_REPOSITORY: 'acme/shop',
      GITHUB_REPOSITORY_ID: '1',
      GITHUB_RUN_ID: String(options.runId ?? 1000),
      GITHUB_RUN_ATTEMPT: '1',
      GITHUB_JOB: 'test',
      GITHUB_SHA: 'c0ffee'.repeat(6) + randomBytes(2).toString('hex'),
      GITHUB_WORKFLOW_REF: 'acme/shop/.github/workflows/test.yml@refs/heads/main',
      GITHUB_API_URL: github.url,
      GITHUB_GRAPHQL_URL: `${github.url}/graphql`,
      ACTIONS_RESULTS_URL: github.url,
      ACTIONS_RUNTIME_TOKEN: `x.${claims}.x`,
      ...options.env,
    }
    for (const [name, value] of Object.entries({ ...DEFAULTS, ...options.inputs })) {
      this.#env[`INPUT_${name.toUpperCase()}`] = value
    }
  }

  async #node(script: string, extra: NodeJS.ProcessEnv = {}): Promise<StepResult> {
    const child = spawn(
      process.execPath,
      ['--import', join(ROOT, 'test/daemon/releases.ts'), join(ROOT, script)],
      {
        env: { ...this.#env, ...extra },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    )
    let log = ''
    child.stdout.on('data', (data) => (log += data))
    child.stderr.on('data', (data) => (log += data))
    const status = await new Promise<number>((done) => child.once('exit', (code) => done(code ?? -1)))
    return { status, log }
  }

  start(): Promise<StepResult> {
    return this.#node('src/main.ts')
  }

  async end(): Promise<StepResult> {
    const state = Object.entries(readVariables(this.#env.GITHUB_STATE ?? ''))
    const result = await this.#node(
      'src/post.ts',
      Object.fromEntries(state.map(([name, value]) => [`STATE_${name}`, value])),
    )
    // A runner empties this folder too. It holds the mcpd of the job, about 100 MB.
    await rm(join(this.#folder, 'temp'), { recursive: true })
    return result
  }

  /** The variables that the steps after the action get. */
  get env(): Record<string, string> {
    return readVariables(this.#env.GITHUB_ENV ?? '')
  }

  get summary(): string {
    return readFileSync(this.#env.GITHUB_STEP_SUMMARY ?? '', 'utf8')
  }

  /** Everything the action wrote for the steps after it or for people. */
  get files(): string {
    return ['env', 'output', 'path', 'summary', 'state']
      .map((name) => join(this.#folder, name))
      .filter((path) => existsSync(path))
      .map((path) => readFileSync(path, 'utf8'))
      .join('\n')
  }
}

export interface Step {
  name: string
  kind: 'agent_run' | 'model_generation' | 'tool_call' | 'http_request'
  error?: string
  tokens?: number
  model?: string
  children?: Step[]
}

export interface Sent {
  /** Milliseconds that the run took. */
  took?: number
  experiment?: string
  item?: string
}

const hex = (bytes: number): string => randomBytes(bytes).toString('hex')
const attribute = (key: string, value: string | number) => ({
  key,
  value: typeof value === 'number' ? { intValue: String(value) } : { stringValue: value },
})

/** Sends one run the way an OpenTelemetry exporter does that reads the variables of the job. */
export async function sendRun(env: Record<string, string>, root: Step, sent: Sent = {}): Promise<string> {
  const { took = 20, experiment, item } = sent
  const traceId = hex(16)
  const begin = Date.now()
  const spans: object[] = []
  const add = (step: Step, parentSpanId?: string) => {
    const spanId = hex(8)
    for (const child of step.children ?? []) add(child, spanId)
    spans.push({
      traceId,
      spanId,
      ...(parentSpanId && { parentSpanId }),
      name: step.name,
      startTimeUnixNano: `${begin}000000`,
      endTimeUnixNano: `${begin + took}000000`,
      status: step.error === undefined ? { code: 1 } : { code: 2, message: step.error },
      attributes: [
        attribute('mcpd.span.kind', step.kind),
        ...(experiment === undefined ? [] : [attribute('mcpd.experiment_id', experiment)]),
        ...(item === undefined ? [] : [attribute('mcpd.dataset_item_id', item)]),
        ...(step.tokens === undefined
          ? []
          : [
              attribute('gen_ai.system', 'openai'),
              attribute('gen_ai.request.model', step.model ?? 'gpt-4o-mini'),
              attribute('gen_ai.usage.input_tokens', step.tokens),
              attribute('gen_ai.usage.output_tokens', step.tokens),
            ]),
      ],
    })
  }
  add(root)
  const resource = (env.OTEL_RESOURCE_ATTRIBUTES ?? '').split(',').map((pair) => {
    const [key = '', value = ''] = pair.split('=')
    return attribute(key, decodeURIComponent(value))
  })
  const headers = Object.fromEntries(
    (env.OTEL_EXPORTER_OTLP_HEADERS ?? '')
      .split(',')
      .filter(Boolean)
      .map((pair) => pair.split('=')),
  )
  const answer = await fetch(`${env.OTEL_EXPORTER_OTLP_ENDPOINT}/v1/traces`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({
      resourceSpans: [{ resource: { attributes: resource }, scopeSpans: [{ spans }] }],
    }),
  })
  if (!answer.ok) throw new Error(`mcpd answered ${answer.status}: ${await answer.text()}`)
  return traceId
}

export async function api(endpoint: string, path: string, body?: object, key = ''): Promise<unknown> {
  const answer = await fetch(`${endpoint}/v1/api/${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', ...(key && { authorization: `Bearer ${key}` }) },
    ...(body && { body: JSON.stringify(body) }),
  })
  if (!answer.ok) throw new Error(`mcpd answered ${answer.status} to ${path}: ${await answer.text()}`)
  return answer.json()
}

export const tracesIn = async (endpoint: string): Promise<number> =>
  list(object(await api(endpoint, 'traces?project=*&limit=500')).traces).length
