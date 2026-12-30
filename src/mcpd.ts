/** Reads runs and experiments from an mcpd, local or not. */
import { execFile } from 'node:child_process'
import { requestJson } from './http.ts'
import { list, number, object, text } from './json.ts'

const PAGE_SIZE = 500
/** A job with more runs than this is reported on its newest ones. */
const MAX_RUNS = 5000
const COMPARE_LIMIT_MS = 90_000

export type Outcome = 'running' | 'succeeded' | 'failed' | 'cancelled' | 'blocked'

const OUTCOMES: ReadonlySet<string> = new Set<Outcome>([
  'running',
  'succeeded',
  'failed',
  'cancelled',
  'blocked',
])
const isOutcome = (value: string): value is Outcome => OUTCOMES.has(value)

export interface Run {
  traceId: string
  project: string
  name: string
  outcome: Outcome
  startedAt: string
  durationMs?: number
  modelCalls: number
  toolCalls: number
  tokens: number
  /** Absent when mcpd has no price for the model. */
  cost?: number
  experimentId?: string
}

export interface FailedStep {
  name: string
  kind: string
  message: string
  /** How many other steps of the run failed on their own. */
  others: number
}

export interface Experiment {
  id: string
  name: string
  project: string
  datasetId: string
  startedAt: string
  baselineId?: string
}

/** How a scorer moved from one experiment to the other, as `mcpd eval` decides it. */
export interface ScorerDelta {
  scorer: string
  baselineMean?: number
  baselineCount: number
  candidateMean?: number
  candidateCount: number
  delta?: number
  low?: number
  high?: number
  decidable: boolean
  regressed: boolean
}

/** Which runs belong to the job. */
export interface Selection {
  /** Only runs that started at or after this. */
  from?: string
  /** Only runs that started before this. */
  to?: string
  /** Only runs with this service version. */
  marker?: string
}

export interface Address {
  endpoint: string
  apiKey: string
  /** One project, or `*` for each project that the key reaches. */
  project: string
}

function readRun(value: unknown): Run | undefined {
  const trace = object(value)
  const traceId = text(trace.trace_id)
  if (traceId === undefined) return undefined
  const usage = object(trace.usage)
  const correlation = object(trace.correlation)
  const outcome = text(trace.outcome) ?? 'running'
  const durationNs = number(trace.duration_ns)
  const cost = number(object(trace.cost).total_cost)
  const experimentId = text(correlation.experiment_id)
  return {
    traceId,
    project: text(correlation.project) ?? 'default',
    name: text(trace.name) ?? traceId,
    outcome: isOutcome(outcome) ? outcome : 'running',
    startedAt: text(trace.start_time) ?? '',
    modelCalls: number(trace.model_count) ?? 0,
    toolCalls: number(trace.tool_count) ?? 0,
    tokens:
      number(usage.total_tokens) ?? (number(usage.input_tokens) ?? 0) + (number(usage.output_tokens) ?? 0),
    ...(durationNs !== undefined && { durationMs: durationNs / 1e6 }),
    ...(cost !== undefined && { cost }),
    ...(experimentId !== undefined && { experimentId }),
  }
}

/** What other programs of the job send too, such as the requests of a web server or a build. */
const OTHER_KINDS: ReadonlySet<string> = new Set(['generic', 'http_request'])

function isAgentRun(value: unknown): boolean {
  const trace = object(value)
  const steps = (number(trace.model_count) ?? 0) + (number(trace.tool_count) ?? 0)
  return steps > 0 || !OTHER_KINDS.has(text(trace.kind) ?? 'generic')
}

export interface Runs {
  runs: Run[]
  /** Traces without an agent, a model call or a tool call. */
  others: number
  /** There are more runs than the ones here. */
  truncated: boolean
}

export class Mcpd {
  readonly #address: Address

  constructor(address: Address) {
    this.#address = address
  }

  #request(path: string, params: Record<string, string>, body?: object): Promise<unknown> {
    const { endpoint, apiKey } = this.#address
    const query = new URLSearchParams(params).toString()
    return requestJson(`${endpoint}/v1/api/${path}${query === '' ? '' : `?${query}`}`, {
      method: body ? 'POST' : 'GET',
      headers: {
        ...(apiKey !== '' && { authorization: `Bearer ${apiKey}` }),
        ...(body && { 'content-type': 'application/json' }),
      },
      ...(body && { body: JSON.stringify(body) }),
    })
  }

  /** Asks for nothing much, to find a wrong address or key before the job runs. */
  async check(): Promise<void> {
    await this.#request('traces', { project: this.#address.project, limit: '1' })
  }

  async runs(selection: Selection): Promise<Runs> {
    const { from, to, marker } = selection
    const found: Runs = { runs: [], others: 0, truncated: false }
    let cursor: string | undefined
    do {
      const page = object(
        await this.#request(
          'traces/query',
          {},
          {
            project: this.#address.project,
            limit: PAGE_SIZE,
            ...(from !== undefined && { from }),
            ...(to !== undefined && { to }),
            ...(marker !== undefined && { filter: { field: 'service_version', value: marker } }),
            ...(cursor !== undefined && { cursor }),
          },
        ),
      )
      for (const trace of list(page.traces)) {
        const run = readRun(trace)
        if (run === undefined) continue
        if (isAgentRun(trace)) found.runs.push(run)
        else found.others++
      }
      cursor = text(object(page.page).next_cursor)
    } while (cursor !== undefined && found.runs.length + found.others < MAX_RUNS)
    found.truncated = cursor !== undefined
    return found
  }

  /**
   * The step that a run failed at. An error travels up through the steps around it, so it is a failed step
   * with no failed step inside, and the last one, because an agent can go on after an earlier one.
   */
  async failedStep(run: Run): Promise<FailedStep | undefined> {
    const answer = object(
      await this.#request('spans', {
        project: run.project,
        trace_id: run.traceId,
        status: 'error',
        order: 'asc',
        limit: String(PAGE_SIZE),
      }),
    )
    const spans = list(answer.spans).map(object)
    const parents = new Set(spans.map((span) => span.parent_span_id))
    const origins = spans
      .filter((span) => !parents.has(span.span_id))
      .sort((a, b) => (text(a.end_time) ?? '').localeCompare(text(b.end_time) ?? ''))
    const last = origins.at(-1)
    if (last === undefined) return undefined
    return {
      name: text(last.name) ?? '',
      kind: text(last.kind) ?? 'generic',
      message: text(object(last.error).message) ?? 'unspecified error',
      others: origins.length - 1,
    }
  }

  async experiments(project: string): Promise<Experiment[]> {
    const answer = await this.#request('experiments', { project })
    return list(answer).flatMap((value) => {
      const item = object(value)
      const id = text(item.experiment_id)
      if (id === undefined) return []
      const baselineId = text(item.baseline_id)
      return {
        id,
        name: text(item.name) ?? id,
        project: text(object(item.correlation).project) ?? 'default',
        datasetId: text(item.dataset_id) ?? '',
        startedAt: text(item.started_at) ?? '',
        ...(baselineId !== undefined && { baselineId }),
      }
    })
  }

  /** The case of the dataset that each run of an experiment answered, by trace id. */
  async cases(project: string, experiment: string): Promise<Map<string, string>> {
    const answer = object(
      await this.#request(`experiments/${encodeURIComponent(experiment)}/results`, { project }),
    )
    const cases = new Map<string, string>()
    for (const value of list(answer.items)) {
      const item = object(value)
      const traceId = text(item.trace_id)
      const itemId = text(item.item_id)
      if (traceId !== undefined && itemId !== undefined) cases.set(traceId, itemId)
    }
    return cases
  }

  /** Compares two experiments with `mcpd eval`, so the decision is the same as on a command line. */
  async compare(
    binary: string,
    project: string,
    baseline: string,
    candidate: string,
  ): Promise<ScorerDelta[]> {
    const { endpoint, apiKey } = this.#address
    const output = await new Promise<string>((resolve, reject) => {
      execFile(
        binary,
        ['eval', `--baseline=${baseline}`, `--candidate=${candidate}`, '--json'],
        {
          timeout: COMPARE_LIMIT_MS,
          maxBuffer: 16 * 1024 * 1024,
          env: {
            PATH: process.env.PATH,
            MCPD_ENDPOINT: endpoint,
            MCPD_PROJECT: project,
            ...(apiKey !== '' && { MCPD_API_KEY: apiKey }),
          },
        },
        (error, stdout, stderr) => {
          // 0 says that nothing regressed and 1 that something did. Both print the comparison.
          if (!error || error.code === 1) resolve(stdout)
          else reject(new Error(stderr.trim() || error.message))
        },
      )
    })
    return list(object(JSON.parse(output)).scorers).map((value) => {
      const row = object(value)
      const optional = (key: string, from: string) => {
        const amount = number(row[from])
        return amount === undefined ? {} : { [key]: amount }
      }
      return {
        scorer: text(row.scorer_id) ?? '',
        baselineCount: number(row.baseline_n) ?? 0,
        candidateCount: number(row.candidate_n) ?? 0,
        decidable: row.decidable === true,
        regressed: row.regressed === true,
        ...optional('baselineMean', 'baseline_mean'),
        ...optional('candidateMean', 'candidate_mean'),
        ...optional('delta', 'delta'),
        ...optional('low', 'ci_low'),
        ...optional('high', 'ci_high'),
      }
    })
  }
}
