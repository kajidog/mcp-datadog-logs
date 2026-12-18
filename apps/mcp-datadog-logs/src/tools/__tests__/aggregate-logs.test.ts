import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { aggregateLogs, getLogsRetention } = vi.hoisted(() => ({
  aggregateLogs: vi.fn(),
  getLogsRetention: vi.fn(),
}))

vi.mock('../../datadog/client.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../datadog/client.js')>()),
  getDatadogClient: () => ({ aggregateLogs, getLogsRetention }),
}))

import { createServer } from '../../server.js'

type Args = Record<string, unknown>

async function callTool(args: Args) {
  const server = createServer()
  const tool = (server as any)._registeredTools.datadog_aggregate_logs
  // The SDK applies schema defaults before calling the handler; mirror that.
  const parsed = tool.inputSchema.parse({ ...args })
  return tool.handler(parsed)
}

function response(buckets: unknown[], extra: Partial<{ warnings: string[]; missingApplied: boolean }> = {}) {
  return { buckets, warnings: [], missingApplied: true, ...extra }
}

describe('datadog_aggregate_logs', () => {
  beforeEach(() => {
    aggregateLogs.mockReset()
    getLogsRetention.mockReset()
    getLogsRetention.mockResolvedValue(undefined)
    vi.stubEnv('MCP_DATADOG_TIMEZONE', '')
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-07-06T12:00:00Z'))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('applies groupBy to interval aggregations and labels the result with that facet', async () => {
    aggregateLogs.mockResolvedValue(
      response([{ by: { host: 'API-HOST-01' }, computes: { c0: [{ time: '2026-07-06T10:00:00Z', value: 7 }] } }])
    )

    const result = await callTool({ query: 'service:web', from: 'now-1h', to: 'now', groupBy: 'host', interval: '15m' })

    // Relative times are resolved once and sent as absolute bounds.
    expect(aggregateLogs).toHaveBeenCalledWith({
      query: 'service:web',
      from: '2026-07-06T11:00:00.000Z',
      to: '2026-07-06T12:00:00.000Z',
      computes: [{ aggregation: 'count' }],
      groupBy: [{ facet: 'host', limit: 50 }],
      order: 'desc',
      missing: '(no value)',
      interval: '15m',
      timezone: 'UTC',
    })
    expect(result.content[0].text).toBe(
      'count by host per 15m (query: service:web, range: now-1h → now, timezone: UTC)\n' +
        '2026-07-06T10:00:00Z  API-HOST-01=7'
    )
  })

  it('rejects timezone-less absolute timestamps before calling Datadog', async () => {
    const result = await callTool({ query: '*', from: '2026-07-06T10:00:00', to: '2026-07-06T11:00:00' })

    expect(aggregateLogs).not.toHaveBeenCalled()
    expect(result.isError).toBe(true)
    expect(result.content[0].text).toContain('must include a time zone')
  })

  it('lists every value up to limit with an exact total when nothing was cut', async () => {
    const buckets = Array.from({ length: 20 }, (_, i) => ({ by: { service: `svc-${i}` }, computes: { c0: i + 1 } }))
    buckets.push({ by: { service: '(no value)' }, computes: { c0: 4 } })
    aggregateLogs.mockResolvedValue(response(buckets))

    const result = await callTool({ groupBy: 'service' })
    const text: string = result.content[0].text

    // Complete result → no second (overall) request.
    expect(aggregateLogs).toHaveBeenCalledTimes(1)
    expect(text).toContain('Overall: count=214')
    expect(text).toContain('svc-0')
    expect(text).toContain('svc-19')
    expect(text).toMatch(/\(no value\)\s+4/)
    expect(text).not.toContain('(other)')
  })

  it('groups by several facets and rolls values beyond the limit into (other) using an exact overall count', async () => {
    aggregateLogs
      .mockResolvedValueOnce(
        response([
          { by: { '@usr.id': 'u1', '@evt.name': 'login' }, computes: { c0: 5 } },
          { by: { '@usr.id': 'u1', '@evt.name': 'logout' }, computes: { c0: 3 } },
          { by: { '@usr.id': 'u2', '@evt.name': 'login' }, computes: { c0: 2 } },
        ])
      )
      .mockResolvedValueOnce(response([{ by: {}, computes: { c0: 15 } }]))

    const result = await callTool({ groupBy: ['@usr.id', '@evt.name'], limit: 2 })
    const text: string = result.content[0].text

    expect(aggregateLogs.mock.calls[0][0].groupBy).toEqual([
      { facet: '@usr.id', limit: 2 },
      { facet: '@evt.name', limit: 2 },
    ])
    // The overall request must cover exactly the grouped request's window,
    // or the subtraction would report logs that arrived in between.
    expect(aggregateLogs.mock.calls[1][0]).toEqual({
      query: '*',
      from: '2026-07-06T11:45:00.000Z',
      to: '2026-07-06T12:00:00.000Z',
      computes: [{ aggregation: 'count' }],
    })
    expect(aggregateLogs.mock.calls[0][0]).toMatchObject({
      from: '2026-07-06T11:45:00.000Z',
      to: '2026-07-06T12:00:00.000Z',
    })
    expect(text).toContain('count by @usr.id × @evt.name')
    expect(text).toContain('Overall: count=15')
    expect(text).toContain('"(other)" holds the remaining 5 logs')
    const table = text.slice(text.indexOf('@usr.id  '))
    expect(table.split('\n')).toEqual([
      '@usr.id  @evt.name  count',
      'u1       login          5',
      'u1       logout         3',
      'u2       login          2',
      '(other)                 5',
    ])
  })

  it("reports warnings from the overall request once, next to the grouped request's", async () => {
    aggregateLogs
      .mockResolvedValueOnce(
        response([{ by: { service: 'web' }, computes: { c0: 3, c1: 9 } }], { warnings: ['Partial results: timeout'] })
      )
      .mockResolvedValueOnce(
        response([{ by: {}, computes: { c0: 3, c1: 10 } }], {
          warnings: ['Partial results: timeout', 'Unknown index: main2'],
        })
      )

    const result = await callTool({ groupBy: 'service', aggregation: 'cardinality', metric: '@usr.id' })
    const notes = result.content[0].text.split('\n').filter((line: string) => line.startsWith('Note:'))

    expect(notes).toEqual([
      'Note: Datadog warning: Partial results: timeout',
      'Note: Datadog warning: Unknown index: main2',
    ])
  })

  it('computes distinct counts overall with groupBy "none"', async () => {
    aggregateLogs.mockResolvedValue(response([{ by: {}, computes: { c0: 42, c1: 1000 } }]))

    const result = await callTool({ groupBy: 'none', aggregation: 'cardinality', metric: '@usr.id' })

    expect(aggregateLogs).toHaveBeenCalledTimes(1)
    expect(aggregateLogs.mock.calls[0][0]).toMatchObject({
      computes: [{ aggregation: 'cardinality', metric: '@usr.id' }, { aggregation: 'count' }],
      groupBy: [],
    })
    expect(result.content[0].text).toBe(
      'cardinality(@usr.id) (query: *, range: now-15m → now)\nOverall: cardinality(@usr.id)=42, count=1000'
    )
  })

  it('adds an overall row for non-additive aggregations grouped by a facet', async () => {
    aggregateLogs
      .mockResolvedValueOnce(
        response([
          { by: { service: 'web' }, computes: { c0: 30, c1: 500 } },
          { by: { service: 'api' }, computes: { c0: 20, c1: 400 } },
        ])
      )
      .mockResolvedValueOnce(response([{ by: {}, computes: { c0: 41, c1: 900 } }]))

    const result = await callTool({ groupBy: 'service', aggregation: 'cardinality', metric: '@usr.id' })
    const text: string = result.content[0].text

    expect(aggregateLogs).toHaveBeenCalledTimes(2)
    expect(text).toContain('Overall: cardinality(@usr.id)=41, count=900')
    expect(text).toContain('service  cardinality(@usr.id)  count')
    expect(text).toMatch(/web\s+30\s+500/)
  })

  it('requires metric for aggregations other than count', async () => {
    const result = await callTool({ aggregation: 'avg' })
    expect(result.isError).toBe(true)
    expect(result.content[0].text).toMatch(/^metric is required for aggregation "avg"/)
    expect(aggregateLogs).not.toHaveBeenCalled()
  })

  it('reports logs without the facet when Datadog rejects the missing placeholder', async () => {
    aggregateLogs
      .mockResolvedValueOnce(
        response([{ by: { '@http.status_code': 500 }, computes: { c0: 8 } }], { missingApplied: false })
      )
      .mockResolvedValueOnce(response([{ by: {}, computes: { c0: 10 } }]))

    const result = await callTool({ groupBy: '@http.status_code' })
    const text: string = result.content[0].text

    expect(text).toContain('Datadog rejected the "(no value)" placeholder for @http.status_code')
    expect(text).toMatch(/\n500\s+8\n\(no value\)\s+2$/)
  })

  it('shows the remainder when every log lacks a facet Datadog would not placeholder', async () => {
    aggregateLogs
      .mockResolvedValueOnce(response([], { missingApplied: false }))
      .mockResolvedValueOnce(response([{ by: {}, computes: { c0: 10 } }]))

    const result = await callTool({ groupBy: '@http.status_code' })
    const text: string = result.content[0].text

    expect(text).toContain('Overall: count=10')
    expect(text).not.toContain('No logs matched')
    expect(text).toMatch(/\n\(no value\)\s+10$/)
  })

  it('keeps multi-facet series apart when values contain "|"', async () => {
    const point = (value: number) => ({ c0: [{ time: '2026-07-06T10:00:00Z', value }] })
    aggregateLogs.mockResolvedValue(
      response([
        { by: { a: 'x|y', b: 'z' }, computes: point(1) },
        { by: { a: 'x', b: 'y|z' }, computes: point(2) },
      ])
    )

    const result = await callTool({ groupBy: ['a', 'b'], interval: '1h' })

    expect(result.content[0].text.split('\n').at(-1)).toBe('2026-07-06T10:00:00Z  x|y|z=1 x|y|z=2')
  })

  it('keeps small non-integer values instead of rounding them to 0', async () => {
    aggregateLogs.mockResolvedValue(response([{ by: {}, computes: { c0: 0.00004, c1: 100 } }]))

    const result = await callTool({ groupBy: 'none', aggregation: 'avg', metric: '@duration' })

    expect(result.content[0].text).toContain('Overall: avg(@duration)=0.00004, count=100')
  })

  it('aligns interval buckets to the requested time zone', async () => {
    aggregateLogs.mockResolvedValue(
      response([
        {
          by: { status: 'error' },
          computes: {
            c0: [
              { time: '2026-07-05T15:00:00Z', value: 3 },
              { time: '2026-07-06T15:00:00Z', value: 1 },
            ],
          },
        },
      ])
    )

    const result = await callTool({ interval: '1d', timezone: 'Asia/Tokyo' })

    expect(aggregateLogs.mock.calls[0][0].timezone).toBe('Asia/Tokyo')
    expect(result.content[0].text.split('\n').slice(1)).toEqual([
      '2026-07-06T00:00:00+09:00  error=3',
      '2026-07-07T00:00:00+09:00  error=1',
    ])
  })

  it('rejects unknown time zones without calling Datadog', async () => {
    const result = await callTool({ interval: '1h', timezone: 'Tokyo' })
    expect(result.isError).toBe(true)
    expect(result.content[0].text).toMatch(/^Unknown time zone "Tokyo"/)
    expect(aggregateLogs).not.toHaveBeenCalled()
  })

  it('defaults the time zone to MCP_DATADOG_TIMEZONE', async () => {
    vi.stubEnv('MCP_DATADOG_TIMEZONE', 'Asia/Tokyo')
    aggregateLogs.mockResolvedValue(response([]))
    await callTool({ interval: '1h' })
    expect(aggregateLogs.mock.calls[0][0].timezone).toBe('Asia/Tokyo')
  })

  it('keeps nested limits within the Datadog bucket cap', async () => {
    aggregateLogs.mockResolvedValue(response([]))
    const result = await callTool({ groupBy: 'service,host,status', limit: 1000, interval: '1h' })
    expect(aggregateLogs.mock.calls[0][0].groupBy.map((g: { limit: number }) => g.limit)).toEqual([21, 21, 21])
    expect(result.content[0].text).toContain('limit lowered to 21 per facet')
  })

  it('warns that an empty result may be expired data, not an absence of logs', async () => {
    getLogsRetention.mockResolvedValue({ minDays: 15, maxDays: 15, source: 'indexes' })
    aggregateLogs.mockResolvedValue(response([], { warnings: ['Unknown index: main2'] }))

    const result = await callTool({ from: '2026-01-01T00:00:00Z', to: '2026-01-02T00:00:00Z' })
    const text: string = result.content[0].text

    expect(text).toContain('No logs matched')
    expect(text).toContain('Note: Retention: the whole range is older than the log retention (15 days')
    expect(text).toContain('Note: Datadog warning: Unknown index: main2')
  })
})
