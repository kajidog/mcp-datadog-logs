import { VIEW_UUID_PATTERN } from '@kajidog/investigation-shared'
import { describe, expect, it } from 'vitest'
import { formatInvestigationSummary } from '../investigate/summary.js'
import { fixtureResult, fixtureRow } from './fixtures.js'

const VIEW_UUID = '11111111-2222-3333-4444-555555555555'

describe('formatInvestigationSummary', () => {
  it('starts with the viewUUID contract line', () => {
    const summary = formatInvestigationSummary(fixtureResult(), VIEW_UUID)
    const [first] = summary.split('\n')
    const match = first.match(new RegExp(VIEW_UUID_PATTERN))
    expect(match?.[1]).toBe(VIEW_UUID)
  })

  it('includes totals, status counts and top facet values', () => {
    const summary = formatInvestigationSummary(fixtureResult(), VIEW_UUID)
    expect(summary).toContain('Query: service:payments status:error | Range: now-1h → now')
    expect(summary).toContain('Total: ~1,234 logs — error: 120, warn: 90, info: 980')
    expect(summary).toContain('service: payments (400), checkout (330), auth (260), +1 more stored, (other values) 42')
    expect(summary).toContain('host: i-0a1b2c (500)')
  })

  it('reports logs without a facet value and points to the full distribution', () => {
    const result = fixtureResult({
      facets: [
        { facet: 'status', values: [{ value: 'error', count: 100 }] },
        { facet: 'host', values: [{ value: 'web-1', count: 60 }], missingCount: 40 },
        { facet: 'service', values: [], missingCount: 100 },
      ],
    })
    const summary = formatInvestigationSummary(result, VIEW_UUID)
    expect(summary).toContain('host: web-1 (60), (no value) 40')
    expect(summary).toContain('service: (no value) 100')
    // Nothing truncated → no "more values" hint.
    expect(summary).not.toContain('More facet values')

    const truncated = formatInvestigationSummary(fixtureResult(), VIEW_UUID)
    expect(truncated).toContain('More facet values: topFacetValues=N (up to 15 stored per facet)')
    expect(truncated).toContain('datadog_aggregate_logs groupBy="service" limit=N')
  })

  it('lists more facet values with topFacetValues', () => {
    const summary = formatInvestigationSummary(fixtureResult(), VIEW_UUID, { topFacetValues: 10 })
    expect(summary).toContain('service: payments (400), checkout (330), auth (260), search (110), (other values) 42')
    expect(summary).not.toContain('more stored')
  })

  it('inlines sample rows with collapsed whitespace and honors sampleRows: 0', () => {
    const result = fixtureResult({
      rows: [fixtureRow('log-1', { message: 'line one\n  line two\ttabbed' }), fixtureRow('log-2')],
    })
    const withSamples = formatInvestigationSummary(result, VIEW_UUID, { sampleRows: 1 })
    expect(withSamples).toContain('Sample logs (1 of 2 stored, errors first):')
    expect(withSamples).toContain('line one line two tabbed')
    expect(withSamples).not.toContain('log-2)')

    const noSamples = formatInvestigationSummary(result, VIEW_UUID, { sampleRows: 0 })
    expect(noSamples).not.toContain('Sample logs')
    expect(noSamples).toContain('2 log rows stored in the session.')
  })

  it('picks error rows first and prefixes samples with their absolute row index', () => {
    const result = fixtureResult({
      rows: [
        fixtureRow('log-1', { status: 'info', message: 'info row' }),
        fixtureRow('log-2', { status: 'warn', message: 'warn row' }),
        fixtureRow('log-3', { status: 'error', message: 'error row' }),
      ],
    })
    const summary = formatInvestigationSummary(result, VIEW_UUID, { sampleRows: 2 })
    const lines = summary.split('\n')
    const sampleStart = lines.findIndex((line) => line.startsWith('Sample logs'))
    expect(lines[sampleStart + 1]).toContain('[2]')
    expect(lines[sampleStart + 1]).toContain('error row')
    expect(lines[sampleStart + 2]).toContain('[1]')
    expect(lines[sampleStart + 2]).toContain('warn row')
  })

  it('truncates long sample messages', () => {
    const result = fixtureResult({ rows: [fixtureRow('log-1', { message: 'x'.repeat(400) })] })
    const summary = formatInvestigationSummary(result, VIEW_UUID, { sampleRows: 1 })
    expect(summary).toContain(`${'x'.repeat(200)}…`)
    expect(summary).not.toContain('x'.repeat(201))
  })

  it('lists top patterns without rowIds and honors topPatterns: 0', () => {
    const result = fixtureResult({
      patterns: [
        {
          template: 'Payment failed for <*>',
          count: 3,
          ratio: 0.75,
          example: 'Payment failed for A',
          rowIds: ['log-1'],
        },
        { template: `Cache ${'y'.repeat(200)}`, count: 1, ratio: 0.25, example: 'Cache …', rowIds: ['log-4'] },
      ],
    })
    const summary = formatInvestigationSummary(result, VIEW_UUID, { topPatterns: 5 })
    expect(summary).toContain('Top patterns (of 4 fetched rows):')
    expect(summary).toContain('#1 3 (75%) Payment failed for <*>')
    expect(summary).toContain(`#2 1 (25%) Cache ${'y'.repeat(114)}…`)
    expect(summary).not.toContain('rowIds')
    expect(summary).not.toContain('y'.repeat(115))

    const capped = formatInvestigationSummary(result, VIEW_UUID, { topPatterns: 1 })
    expect(capped).toContain('Top patterns (of 4 fetched rows) +1 more:')
    expect(capped).not.toContain('Cache')

    expect(formatInvestigationSummary(result, VIEW_UUID, { topPatterns: 0 })).not.toContain('Top patterns')
    expect(formatInvestigationSummary(fixtureResult(), VIEW_UUID)).not.toContain('Top patterns')
  })

  it('appends nextCursor only when present', () => {
    expect(formatInvestigationSummary(fixtureResult(), VIEW_UUID)).not.toContain('nextCursor:')
    expect(formatInvestigationSummary(fixtureResult({ nextCursor: 'abc123' }), VIEW_UUID)).toContain(
      'nextCursor: abc123'
    )
  })

  it('lists events chronologically and flags those near the error spike', () => {
    const result = fixtureResult({
      timeline: [
        { time: '2026-07-06T10:00:00.000Z', counts: { error: 2 } },
        { time: '2026-07-06T10:05:00.000Z', counts: { error: 50 } },
        { time: '2026-07-06T10:10:00.000Z', counts: { error: 3 } },
      ],
      events: [
        { id: 'e1', time: '2026-07-06T10:06:00.000Z', kind: 'deploy', title: 'Deploy v2', source: 'github' },
        { id: 'e2', time: '2026-07-06T10:40:00.000Z', kind: 'other', title: 'Unrelated event' },
      ],
    })
    const summary = formatInvestigationSummary(result, VIEW_UUID)
    expect(summary).toContain('Events in window (2):')
    expect(summary).toContain('2026-07-06T10:06:00.000Z [deploy] github — Deploy v2 (near error spike)')
    expect(summary).toContain('2026-07-06T10:40:00.000Z [other] Unrelated event')
    expect(summary).not.toContain('Unrelated event (near error spike)')
  })

  it('lists one stats line per metric series', () => {
    const result = fixtureResult({
      metrics: [
        {
          query: 'avg:system.cpu.user{*}',
          metric: 'avg:system.cpu.user',
          scope: 'service:payments',
          unit: '%',
          points: [{ time: '2026-07-06T10:00:00.000Z', value: 45.6 }],
          stats: { min: 12.3, max: 98.7, avg: 45.6, last: 50.1 },
        },
      ],
    })
    const summary = formatInvestigationSummary(result, VIEW_UUID)
    expect(summary).toContain('Metrics:')
    expect(summary).toContain('avg:system.cpu.user service:payments [%] min 12.3 avg 45.6 max 98.7 last 50.1')
  })

  it('lists trace candidates with a ready-to-use pivot', () => {
    const result = fixtureResult({
      traceCandidates: [
        {
          traceId: 'abc123',
          count: 5,
          errorCount: 4,
          firstSeen: '2026-07-06T10:01:00.000Z',
          services: ['payments', 'checkout'],
        },
      ],
    })
    const summary = formatInvestigationSummary(result, VIEW_UUID)
    expect(summary).toContain('Trace candidates (from stored rows):')
    expect(summary).toContain(
      'abc123 — 5 rows (4 errors) services=payments,checkout → datadog_get_trace trace_id=abc123'
    )
  })

  it('prefixes notices with Note:', () => {
    const summary = formatInvestigationSummary(fixtureResult({ notices: ['Events unavailable: 403'] }), VIEW_UUID)
    expect(summary).toContain('Note: Events unavailable: 403')
  })

  it('produces byte-identical output for results without cross-source fields', () => {
    const legacy = fixtureResult()
    const summary = formatInvestigationSummary(legacy, VIEW_UUID)
    expect(summary).not.toContain('Events in window')
    expect(summary).not.toContain('Metrics:')
    expect(summary).not.toContain('Trace candidates')
    expect(summary).not.toContain('Note:')
    // Explicitly-empty arrays must render the same as absent fields.
    const withEmpty = fixtureResult({ events: [], metrics: [], traceCandidates: [], notices: [] })
    expect(formatInvestigationSummary(withEmpty, VIEW_UUID)).toBe(summary)
  })
})
