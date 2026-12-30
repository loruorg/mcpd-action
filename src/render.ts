/**
 * Writes the report. Names and errors come from an agent, so they can hold anything. They stand inside
 * `<code>` in an HTML block, which GitHub shows as it is: no Markdown, no link, no mention, no reference.
 */
import type { Outcome, Run, ScorerDelta } from './mcpd.ts'
import type { Baseline, Check, Comparison, Formats, Report } from './report.ts'

const MAX_NAME = 80
const MAX_ERROR = 400

const count = new Intl.NumberFormat('en-US')
const cents = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const smallAmount = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 })
const tinyAmount = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 2 })

export const formats: Formats = {
  cost(value) {
    const format = value === 0 || value >= 1 ? cents : value < 0.01 ? tinyAmount : smallAmount
    return `$${format.format(value)}`
  },
  time(milliseconds) {
    if (milliseconds > 0 && milliseconds < 1) return 'under 1 ms'
    if (milliseconds < 1000) return `${Math.round(milliseconds)} ms`
    if (milliseconds < 59_950) return `${(milliseconds / 1000).toFixed(1).replace('.0', '')} s`
    const seconds = Math.round(milliseconds / 1000)
    const hours = Math.floor(seconds / 3600)
    const minutes = Math.floor((seconds % 3600) / 60)
    if (hours > 0) return minutes === 0 ? `${hours} h` : `${hours} h ${minutes} min`
    return seconds % 60 === 0 ? `${minutes} min` : `${minutes} min ${seconds % 60} s`
  },
}

/** Control characters, and the ones that change the direction or the place of the text after them. */
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu
const ENTITIES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}

/** Makes one safe line of a text. A line break would end the HTML block, and Markdown would start again. */
export function code(text: string, limit = MAX_NAME): string {
  const line = text
    .slice(0, limit * 4)
    .replace(INVISIBLE, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const characters = Array.from(line)
  const short = characters.length > limit ? `${characters.slice(0, limit - 1).join('')}…` : line
  return `<code>${(short || ' ').replace(/[&<>"']/g, (character) => ENTITIES[character] ?? '')}</code>`
}

const cell = (html: string, tag = 'td', align = ''): string =>
  `<${tag}${align && ` align="${align}"`}>${html}</${tag}>`
const row = (cells: readonly string[], tag = 'td'): string =>
  `<tr>${cells.map((html, index) => cell(html, tag, index === 0 ? 'left' : 'right')).join('')}</tr>`
const table = (head: readonly string[], rows: readonly string[]): string =>
  `<table>\n<thead>${row(head, 'th')}</thead>\n<tbody>\n${rows.join('\n')}\n</tbody>\n</table>`

const plural = (amount: number, one: string, many = `${one}s`): string =>
  `${count.format(amount)} ${amount === 1 ? one : many}`

const OUTCOMES: Record<Outcome, string> = {
  failed: '<b>Failed</b>',
  succeeded: 'Succeeded',
  cancelled: 'Cancelled',
  blocked: 'Blocked',
  running: 'Unfinished',
}

export interface View {
  /** The job that is reported, where that is not clear from the place of the report. */
  job?: string
  checks: readonly Check[]
  /** The page of a run in mcpd. Absent for the mcpd of the job, which ends with it. */
  runLink?: (run: Run) => string
  maxRuns: number
  /** Markdown under the report: how to open the runs. */
  footer: string
}

const costOf = (run: Run): string =>
  run.cost !== undefined ? formats.cost(run.cost) : run.modelCalls > 0 ? 'unpriced' : ''

function runRow(run: Run, report: Report, view: View): string {
  const link = view.runLink?.(run)
  let name = link
    ? `<a href="${link.replaceAll('&', '&amp;').replaceAll('"', '%22')}">${code(run.name)}</a>`
    : code(run.name)
  const item = report.cases.get(run.traceId)
  if (item !== undefined) name += ` ${code(item)}`
  const step = report.failures.get(run.traceId)
  if (step) {
    const others = step.others > 0 ? `<br>${plural(step.others, 'more failed step')}` : ''
    const at = step.name === run.name ? '' : `at ${code(step.name)} `
    name += `<br>Failed ${at}with ${code(step.message, MAX_ERROR)}${others}`
  }
  return row([
    name,
    OUTCOMES[run.outcome],
    count.format(run.modelCalls),
    count.format(run.toolCalls),
    count.format(run.tokens),
    costOf(run),
    run.durationMs === undefined ? '' : formats.time(run.durationMs),
  ])
}

function runsTable(report: Report, view: View): string {
  const shown = report.runs.slice(0, view.maxRuns)
  const rows = shown.map((run) => runRow(run, report, view))
  const hidden = report.runs.length - shown.length
  const more =
    hidden > 0 || report.truncated
      ? `\n\n${report.truncated ? 'More' : plural(hidden, 'more run')} not shown.`
      : ''
  return table(['Run', 'Outcome', 'Model calls', 'Tool calls', 'Tokens', 'Cost', 'Time'], rows) + more
}

const average = (total: number, runs: number): number => (runs === 0 ? 0 : total / runs)

function baselineTable(report: Report, baseline: Baseline): string {
  const now = report.totals
  const before = baseline.totals
  const line = (name: string, value: (totals: typeof now) => string) => row([name, value(before), value(now)])
  return `<h3>Against ${code(baseline.branch)}</h3>\n${table(
    ['', `${code(baseline.branch)} at ${code(baseline.commit.slice(0, 7))}`, 'This job'],
    [
      line('Failed runs', (totals) => `${count.format(totals.failed)} of ${count.format(totals.runs)}`),
      line('Cost of a run', (totals) => formats.cost(average(totals.cost, totals.runs - totals.unpriced))),
      line('Tokens of a run', (totals) => count.format(Math.round(average(totals.tokens, totals.runs)))),
      line('Slowest run', (totals) => formats.time(totals.slowestMs)),
    ],
  )}`
}

const mean = (value: number | undefined, amount: number): string =>
  value === undefined ? '' : `${value.toFixed(3)} (${count.format(amount)})`

function reading(scorer: ScorerDelta): string {
  if (!scorer.decidable) return 'Too few runs to decide'
  return scorer.regressed ? '<b>Regressed</b>' : 'No regression'
}

function comparisonTable({ baseline, branch, candidate, scorers, problem }: Comparison): string {
  const title = `<h3>Experiment ${code(candidate.name)} against ${code(branch ?? baseline.name)}</h3>`
  if (problem !== undefined) return `${title}\n<p>No comparison: ${code(problem, MAX_ERROR)}</p>`
  const rows = scorers.map((scorer) =>
    row([
      code(scorer.scorer),
      mean(scorer.baselineMean, scorer.baselineCount),
      mean(scorer.candidateMean, scorer.candidateCount),
      scorer.delta === undefined ? '' : scorer.delta.toFixed(3),
      scorer.low === undefined || scorer.high === undefined
        ? ''
        : `${scorer.low.toFixed(3)} to ${scorer.high.toFixed(3)}`,
      reading(scorer),
    ]),
  )
  return `${title}\n${table(['Scorer', 'Baseline (runs)', 'This job (runs)', 'Change', '95% interval', 'Reading'], rows)}`
}

function headline(report: Report): string {
  const { runs, failed } = report.totals
  if (runs === 0) return 'no runs'
  if (failed > 0) return `${count.format(failed)} of ${plural(runs, 'run')} failed`
  return runs === 1 ? 'the run did not fail' : `${plural(runs, 'run')}, none failed`
}

const NOTHING = `No agent run reached mcpd. The action sets \`MCPD_ENDPOINT\` and \`OTEL_EXPORTER_OTLP_ENDPOINT\` for the steps after it. Put it before the step that runs the agent, and [instrument the agent](https://mcpd.sh/docs/integrating).`

export function render(report: Report, view: View): string {
  const { totals } = report
  const parts = [`## mcpd: ${headline(report)}${view.job === undefined ? '' : ` in ${code(view.job)}`}`]
  if (view.checks.length > 0) {
    parts.push(
      view.checks
        .map((one) => `- ${one.name}: ${one.detail}.${one.passed ? '' : ' **Not passed.**'}`)
        .join('\n'),
    )
  }
  if (totals.runs === 0) {
    parts.push(NOTHING)
  } else {
    const cost = totals.unpriced === totals.runs ? 'no known price' : formats.cost(totals.cost)
    parts.push(
      `${plural(totals.modelCalls, 'model call')}, ${plural(totals.toolCalls, 'tool call')}, ${plural(totals.tokens, 'token')}, ${cost}.`,
      ...report.comparisons.map(comparisonTable),
      ...(report.baseline ? [baselineTable(report, report.baseline)] : []),
      '### Runs',
      runsTable(report, view),
    )
  }
  if (report.others > 0) {
    parts.push(`${plural(report.others, 'other trace')} without an agent, a model call or a tool call.`)
  }
  parts.push(view.footer)
  return `${parts.filter((part) => part !== '').join('\n\n')}\n`
}
