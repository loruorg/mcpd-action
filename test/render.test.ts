import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Experiment, Run } from '../src/mcpd.ts'
import { code, formats, render } from '../src/render.ts'
import { check, findBaseline, inReadingOrder, type Report, totalsOf } from '../src/report.ts'

const run = (fields: Partial<Run>): Run => ({
  traceId: 'a'.repeat(32),
  project: 'default',
  name: 'support_agent',
  outcome: 'succeeded',
  startedAt: '2026-12-30T10:00:00Z',
  durationMs: 1200,
  modelCalls: 1,
  toolCalls: 0,
  tokens: 100,
  cost: 0.01,
  ...fields,
})

const report = (runs: Run[], fields: Partial<Report> = {}): Report => ({
  runs: inReadingOrder(runs),
  totals: totalsOf(runs),
  others: 0,
  truncated: false,
  failures: new Map(),
  cases: new Map(),
  comparisons: [],
  ...fields,
})

const view = { checks: [], maxRuns: 100, footer: '' }

const HOSTILE = [
  '@octocat closes #1 https://evil.example ![x](https://evil.example/x.png)',
  '</code></td></table><script>alert(1)</script>',
  'a\n\n# heading\n\n::set-env name=X::y\n- [ ] item',
  '`` ` ``` | \\| **bold** <!-- mcpd-action x 9 -->',
  '\u202Eevil\u2066 \u0000 \u2028 \u0085 text',
]

test('text of a run cannot leave its place', () => {
  for (const hostile of HOSTILE) {
    const failed = run({ name: hostile, outcome: 'failed' })
    const page = render(
      report([failed], {
        failures: new Map([
          [failed.traceId, { name: hostile, kind: 'tool_call', message: hostile, others: 0 }],
        ]),
      }),
      view,
    )
    const table = page.slice(page.indexOf('<table>'), page.indexOf('</table>') + 8)
    // Without an empty line the whole table is one HTML block, in which GitHub reads no Markdown.
    assert.doesNotMatch(table, /\n\s*\n/)
    // What is left without the code elements is the table that the action wrote.
    const rest = table.replace(/<code>[^<]*<\/code>/g, '')
    assert.doesNotMatch(rest, /evil|octocat|script|heading|bold|item/)
    assert.doesNotMatch(table.replaceAll('\n', ''), /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u)
    assert.equal(page.slice(page.indexOf('</table>') + 8).trim(), '')
  }
})

test('a long text is cut at a whole character', () => {
  assert.equal(code('😀'.repeat(20), 5), '<code>😀😀😀😀…</code>')
  assert.equal(code(''), '<code> </code>')
  assert.equal(code('a & b'), '<code>a &amp; b</code>')
})

test('failed runs come first', () => {
  const runs = [
    run({ traceId: '1', startedAt: '2026-01-01T00:00:01Z' }),
    run({ traceId: '2', startedAt: '2026-01-01T00:00:03Z', outcome: 'failed' }),
    run({ traceId: '3', startedAt: '2026-01-01T00:00:02Z', outcome: 'failed' }),
    run({ traceId: '4', startedAt: '2026-01-01T00:00:04Z', outcome: 'running' }),
  ]
  assert.deepEqual(
    inReadingOrder(runs).map((one) => one.traceId),
    ['3', '2', '4', '1'],
  )
})

test('the limits', () => {
  const runs = [run({}), run({ outcome: 'failed', cost: 0.5, durationMs: 90_000 })]
  const results = (limits: Parameters<typeof check>[1], list = runs) =>
    check(report(list), limits, true, formats).map((one) => `${one.passed} ${one.detail}`)
  assert.deepEqual(results({}), [])
  assert.deepEqual(results({ maxCost: 0.51, maxFailedRuns: 1, maxDurationMs: 90_000 }), [
    'true 1 of 2, limit 1',
    'true $0.51, limit $0.51',
    'true 1 min 30 s, limit 1 min 30 s',
  ])
  assert.deepEqual(results({ maxCost: 0.5, maxFailedRuns: 0, maxDurationMs: 60_000 }), [
    'false 1 of 2, limit 0',
    'false $0.51, limit $0.50',
    'false 1 min 30 s, limit 1 min',
  ])
  assert.deepEqual(results({ maxFailedRuns: 0 }, []), ['false none was recorded, so the limits say nothing'])
})

test('a run whose model has no price says so', () => {
  const { cost: _, ...unpriced } = run({})
  const page = render(report([unpriced, run({})]), {
    ...view,
    checks: check(report([unpriced]), { maxCost: 1 }, true, formats),
  })
  assert.match(page, /unpriced/)
  assert.match(page, /1 runs? without a known price/)
})

test('a list that is cut says how many are missing', () => {
  const page = render(report(Array.from({ length: 5 }, () => run({}))), { ...view, maxRuns: 2 })
  assert.match(page, /3 more runs not shown\./)
})

test('the baseline of an experiment', () => {
  const experiment = (id: string, name: string, day: number, datasetId = 'd'): Experiment => ({
    id,
    name,
    project: 'default',
    datasetId,
    startedAt: `2026-01-0${day}T00:00:00Z`,
  })
  const mine = experiment('x', 'agent', 9)
  const others = [experiment('1', 'agent', 1), experiment('2', 'agent', 2), experiment('3', 'ci-abc', 3)]
  assert.equal(findBaseline(mine, others)?.id, '2')
  assert.equal(findBaseline({ ...mine, name: 'ci-def' }, others)?.id, '3')
  assert.equal(findBaseline({ ...mine, datasetId: 'other' }, others), undefined)
})

test('numbers a person reads', () => {
  assert.deepEqual([0, 0.00000123, 0.0008, 0.25, 3].map(formats.cost), [
    '$0.00',
    '$0.0000012',
    '$0.0008',
    '$0.25',
    '$3.00',
  ])
  assert.deepEqual([0.2, 12.4, 1500, 59_990, 61_000, 3_700_000].map(formats.time), [
    'under 1 ms',
    '12 ms',
    '1.5 s',
    '1 min',
    '1 min 1 s',
    '1 h 1 min',
  ])
})
