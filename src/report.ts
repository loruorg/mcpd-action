/** Collects what the job did, and decides whether it stays inside the limits. */
import { annotate, messageOf } from './actions.ts'
import type { Experiment, FailedStep, Mcpd, Run, Runs, ScorerDelta, Selection } from './mcpd.ts'
import type { Limits } from './settings.ts'

/** The most failed runs whose failing step is looked up. More than that do not fit in a report. */
const MAX_DETAILS = 50

export interface Totals {
  runs: number
  failed: number
  modelCalls: number
  toolCalls: number
  tokens: number
  cost: number
  /** Runs that called a model whose price mcpd does not know, so `cost` leaves them out. */
  unpriced: number
  slowestMs: number
}

export function totalsOf(runs: readonly Run[]): Totals {
  const totals: Totals = {
    runs: runs.length,
    failed: 0,
    modelCalls: 0,
    toolCalls: 0,
    tokens: 0,
    cost: 0,
    unpriced: 0,
    slowestMs: 0,
  }
  for (const run of runs) {
    if (run.outcome === 'failed') totals.failed++
    totals.modelCalls += run.modelCalls
    totals.toolCalls += run.toolCalls
    totals.tokens += run.tokens
    totals.cost += run.cost ?? 0
    if (run.cost === undefined && run.modelCalls > 0) totals.unpriced++
    totals.slowestMs = Math.max(totals.slowestMs, run.durationMs ?? 0)
  }
  return totals
}

export interface Comparison {
  baseline: Experiment
  candidate: Experiment
  scorers: ScorerDelta[]
  /** Why there is no decision. */
  problem?: string
}

export interface Baseline {
  branch: string
  commit: string
  totals: Totals
}

export interface Report {
  runs: Run[]
  totals: Totals
  others: number
  truncated: boolean
  failures: Map<string, FailedStep>
  baseline?: Baseline
  comparisons: Comparison[]
}

export interface Question {
  mcpd: Mcpd
  binary: string | undefined
  selection: Selection
  /** The branch whose runs were in the database before the job started. */
  baseline?: { branch: string; commit: string }
  /** The id of the experiment to compare with, from the settings. */
  baselineExperiment: string
}

/** The failed runs first, then the others, each in the order in which they started. */
export function inReadingOrder(runs: readonly Run[]): Run[] {
  const rank = (run: Run): number => (run.outcome === 'failed' ? 0 : 1)
  return [...runs].sort((a, b) => rank(a) - rank(b) || a.startedAt.localeCompare(b.startedAt))
}

/** The newest earlier experiment on the same dataset, and among those the one with the same name. */
export function findBaseline(candidate: Experiment, earlier: readonly Experiment[]): Experiment | undefined {
  const same = earlier
    .filter((other) => other.datasetId === candidate.datasetId && other.project === candidate.project)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
  return same.find((other) => other.name === candidate.name) ?? same[0]
}

async function compareExperiments(question: Question, runs: readonly Run[]): Promise<Comparison[]> {
  const recorded = runs.filter((run) => run.experimentId !== undefined)
  const mine = new Set(recorded.map((run) => run.experimentId))
  const projects = new Set(recorded.map((run) => run.project))
  const all: Experiment[] = []
  for (const project of projects) all.push(...(await question.mcpd.experiments(project)))
  const earlier = question.baseline ? all.filter((experiment) => !mine.has(experiment.id)) : []
  const comparisons: Comparison[] = []
  for (const candidate of all.filter((experiment) => mine.has(experiment.id))) {
    const wanted = question.baselineExperiment || candidate.baselineId
    const known = wanted
      ? all.find((experiment) => experiment.id === wanted)
      : findBaseline(candidate, earlier)
    const baseline = known ?? (wanted ? { ...candidate, id: wanted, name: wanted } : undefined)
    if (baseline === undefined || baseline.id === candidate.id) continue
    try {
      if (question.binary === undefined) throw new Error('mcpd is not installed on this runner')
      const scorers = await question.mcpd.compare(
        question.binary,
        candidate.project,
        baseline.id,
        candidate.id,
      )
      comparisons.push({ baseline, candidate, scorers })
    } catch (error) {
      comparisons.push({ baseline, candidate, scorers: [], problem: messageOf(error) })
    }
  }
  return comparisons
}

export async function collect(question: Question): Promise<Report> {
  const { mcpd, selection } = question
  const found: Runs = await mcpd.runs(selection)
  const runs = inReadingOrder(found.runs)
  const failures = new Map<string, FailedStep>()
  for (const run of runs.filter((run) => run.outcome === 'failed').slice(0, MAX_DETAILS)) {
    const step = await mcpd.failedStep(run)
    if (step) failures.set(run.traceId, step)
  }
  const report: Report = {
    runs,
    totals: totalsOf(runs),
    others: found.others,
    truncated: found.truncated,
    failures,
    comparisons: await compareExperiments(question, runs).catch((error: unknown) => {
      annotate('warning', `The experiments of the job could not be read: ${messageOf(error)}`)
      return []
    }),
  }
  if (question.baseline && selection.from !== undefined) {
    const before = await mcpd.runs({ to: selection.from })
    report.baseline = { ...question.baseline, totals: totalsOf(before.runs) }
  }
  return report
}

export interface Check {
  name: string
  passed: boolean
  /** One line without text from a run, so it is safe in a log. */
  detail: string
}

export interface Formats {
  cost: (value: number) => string
  time: (milliseconds: number) => string
}

/** Holds the job to its limits. */
export function check(report: Report, limits: Limits, failOnRegression: boolean, format: Formats): Check[] {
  const checks: Check[] = []
  const { totals } = report
  const { maxCost, maxFailedRuns, maxDurationMs } = limits
  if (maxFailedRuns !== undefined) {
    checks.push({
      name: 'Failed runs',
      passed: totals.failed <= maxFailedRuns,
      detail: `${totals.failed} of ${totals.runs}, limit ${maxFailedRuns}`,
    })
  }
  if (maxCost !== undefined) {
    const unpriced = totals.unpriced > 0 ? `, ${totals.unpriced} runs without a known price` : ''
    checks.push({
      name: 'Cost',
      passed: totals.cost <= maxCost,
      detail: `${format.cost(totals.cost)}, limit ${format.cost(maxCost)}${unpriced}`,
    })
  }
  if (maxDurationMs !== undefined) {
    checks.push({
      name: 'Slowest run',
      passed: totals.slowestMs <= maxDurationMs,
      detail: `${format.time(totals.slowestMs)}, limit ${format.time(maxDurationMs)}`,
    })
  }
  // An agent that recorded nothing would pass every limit.
  if (checks.length > 0 && totals.runs === 0) {
    return [{ name: 'Runs', passed: false, detail: 'none was recorded, so the limits say nothing' }]
  }
  const regressed = report.comparisons.flatMap((one) => one.scorers.filter((scorer) => scorer.regressed))
  if (failOnRegression && report.comparisons.some((one) => one.scorers.length > 0)) {
    checks.push({
      name: 'Scores',
      passed: regressed.length === 0,
      detail:
        regressed.length === 0 ? 'no scorer regressed' : `${regressed.length} regressed against the baseline`,
    })
  }
  return checks
}
