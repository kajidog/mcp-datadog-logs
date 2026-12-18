import { describe, expect, it, vi } from 'vitest'
import { DatadogLogsClient } from '../client.js'

function createClient() {
  const aggregateLogs = vi.fn().mockResolvedValue({ data: { buckets: [] } })
  const client = new DatadogLogsClient({
    apiKey: 'test-api-key',
    appKey: 'test-app-key',
    site: 'datadoghq.com',
  })
  ;(client as unknown as { api: { aggregateLogs: typeof aggregateLogs } }).api = { aggregateLogs }
  return { client, aggregateLogs }
}

function createSpansClient() {
  const listSpans = vi.fn()
  const client = new DatadogLogsClient({
    apiKey: 'test-api-key',
    appKey: 'test-app-key',
    site: 'datadoghq.com',
  })
  ;(client as unknown as { spansApi: { listSpans: typeof listSpans } }).spansApi = { listSpans }
  return { client, listSpans }
}

function createEventsClient() {
  const searchEvents = vi.fn()
  const client = new DatadogLogsClient({
    apiKey: 'test-api-key',
    appKey: 'test-app-key',
    site: 'datadoghq.com',
  })
  ;(client as unknown as { eventsApi: { searchEvents: typeof searchEvents } }).eventsApi = { searchEvents }
  return { client, searchEvents }
}

describe('DatadogLogsClient aggregation', () => {
  it('uses the requested facet for a timeseries aggregation', async () => {
    const { client, aggregateLogs } = createClient()

    await client.aggregateTimeseriesByFacet({
      query: 'service:web',
      from: 'now-1h',
      to: 'now',
      interval: '15m',
      facet: 'host',
    })

    expect(aggregateLogs).toHaveBeenCalledWith({
      body: {
        compute: [{ aggregation: 'count', type: 'timeseries', interval: '15m' }],
        filter: { query: 'service:web', from: 'now-1h', to: 'now' },
        groupBy: [{ facet: 'host', limit: 50 }],
      },
    })
  })

  it('keeps the investigation status timeline capped at 10 values', async () => {
    const { client, aggregateLogs } = createClient()

    await client.aggregateTimeseriesByStatus({ query: '*', from: 'now-15m', to: 'now', interval: '5m' })

    expect(aggregateLogs.mock.calls[0][0].body.groupBy).toEqual([{ facet: 'status', limit: 10 }])
  })
})

describe('DatadogLogsClient.aggregateLogs', () => {
  it('builds computes, nested group-bys with a measure sort, missing and timezone', async () => {
    const { client, aggregateLogs } = createClient()
    aggregateLogs.mockResolvedValue({
      data: { buckets: [{ by: { service: 'web' }, computes: { c0: 3 } }] },
      meta: { warnings: [{ code: 'unknown_index', title: 'Unknown index', detail: 'main2' }] },
    })

    const result = await client.aggregateLogs({
      query: '*',
      from: 'now-1d',
      to: 'now',
      computes: [{ aggregation: 'cardinality', metric: '@usr.id' }],
      interval: '1h',
      groupBy: [
        { facet: 'service', limit: 20 },
        { facet: '@evt.name', limit: 5 },
      ],
      order: 'asc',
      missing: '(no value)',
      timezone: 'Asia/Tokyo',
    })

    const sort = { aggregation: 'cardinality', metric: '@usr.id', order: 'asc', type: 'measure' }
    expect(aggregateLogs).toHaveBeenCalledWith({
      body: {
        compute: [{ aggregation: 'cardinality', type: 'timeseries', interval: '1h', metric: '@usr.id' }],
        filter: { query: '*', from: 'now-1d', to: 'now' },
        groupBy: [
          { facet: 'service', limit: 20, sort, missing: '(no value)' },
          { facet: '@evt.name', limit: 5, sort, missing: '(no value)' },
        ],
        options: { timezone: 'Asia/Tokyo' },
      },
    })
    expect(result).toEqual({
      buckets: [{ by: { service: 'web' }, computes: { c0: 3 } }],
      warnings: ['Unknown index: main2'],
      missingApplied: true,
    })
  })

  it('sends an ungrouped totals request without groupBy or options', async () => {
    const { client, aggregateLogs } = createClient()
    await client.aggregateLogs({ query: '*', from: 'now-1h', to: 'now', computes: [{ aggregation: 'count' }] })
    expect(aggregateLogs).toHaveBeenCalledWith({
      body: { compute: [{ aggregation: 'count', type: 'total' }], filter: { query: '*', from: 'now-1h', to: 'now' } },
    })
  })

  it('retries without the missing placeholder when Datadog rejects it (numeric facet)', async () => {
    const { client, aggregateLogs } = createClient()
    aggregateLogs.mockRejectedValueOnce({ code: 400, message: 'missing must be a number' })

    const result = await client.aggregateLogs({
      query: '*',
      from: 'now-1h',
      to: 'now',
      computes: [{ aggregation: 'count' }],
      groupBy: [{ facet: '@http.status_code', limit: 10 }],
      missing: '(no value)',
    })

    expect(aggregateLogs).toHaveBeenCalledTimes(2)
    expect(aggregateLogs.mock.calls[0][0].body.groupBy[0].missing).toBe('(no value)')
    expect(aggregateLogs.mock.calls[1][0].body.groupBy[0]).not.toHaveProperty('missing')
    expect(result.missingApplied).toBe(false)
  })

  it('does not retry other failures', async () => {
    const { client, aggregateLogs } = createClient()
    aggregateLogs.mockRejectedValueOnce({ code: 403, message: 'Forbidden' })
    await expect(
      client.aggregateLogs({
        query: '*',
        from: 'now-1h',
        to: 'now',
        computes: [{ aggregation: 'count' }],
        groupBy: [{ facet: 'host', limit: 10 }],
        missing: '(no value)',
      })
    ).rejects.toMatchObject({ code: 403 })
    expect(aggregateLogs).toHaveBeenCalledTimes(1)
  })

  it('keeps the investigation facet request shape and adds missing only when asked', async () => {
    const { client, aggregateLogs } = createClient()
    await client.aggregateByFacet({ query: '*', from: 'now-1h', to: 'now', facet: 'host' })
    expect(aggregateLogs.mock.calls[0][0].body.groupBy).toEqual([
      { facet: 'host', limit: 50, sort: { aggregation: 'count', order: 'desc', type: 'measure' } },
    ])
  })
})

describe('DatadogLogsClient.getLogsRetention', () => {
  function createIndexesClient(config: { indexes?: string[]; retentionDays?: number } = {}) {
    const listLogIndexes = vi.fn()
    const client = new DatadogLogsClient({ apiKey: 'k', appKey: 'a', site: 'datadoghq.com', ...config })
    ;(client as unknown as { indexesApi: { listLogIndexes: typeof listLogIndexes } }).indexesApi = { listLogIndexes }
    return { client, listLogIndexes }
  }

  it('prefers DD_LOGS_RETENTION_DAYS without calling the API', async () => {
    const { client, listLogIndexes } = createIndexesClient({ retentionDays: 30 })
    await expect(client.getLogsRetention()).resolves.toEqual({ minDays: 30, maxDays: 30, source: 'config' })
    expect(listLogIndexes).not.toHaveBeenCalled()
  })

  it('summarizes the searched indexes once and caches the result', async () => {
    const { client, listLogIndexes } = createIndexesClient({ indexes: ['main', 'debug'] })
    listLogIndexes.mockResolvedValue({
      indexes: [
        { name: 'main', numRetentionDays: 30 },
        { name: 'debug', numRetentionDays: 3 },
        { name: 'audit', numRetentionDays: 360 },
      ],
    })
    const expected = { minDays: 3, maxDays: 30, source: 'indexes', shortestIndexes: ['debug'] }
    await expect(client.getLogsRetention()).resolves.toEqual(expected)
    await expect(client.getLogsRetention()).resolves.toEqual(expected)
    expect(listLogIndexes).toHaveBeenCalledTimes(1)
  })

  it('resolves undefined without the logs_read_config scope and does not ask again', async () => {
    const { client, listLogIndexes } = createIndexesClient()
    listLogIndexes.mockRejectedValue({ code: 403, message: 'Forbidden' })
    await expect(client.getLogsRetention()).resolves.toBeUndefined()
    await expect(client.getLogsRetention()).resolves.toBeUndefined()
    expect(listLogIndexes).toHaveBeenCalledTimes(1)
  })
})

describe('DatadogLogsClient.listTraceSpans', () => {
  it('queries by trace_id in ascending timestamp order', async () => {
    const { client, listSpans } = createSpansClient()
    listSpans.mockResolvedValue({ data: [{ id: 's1' }], meta: { page: {} } })

    const result = await client.listTraceSpans({ traceId: 'abc123', from: 'now-1h', to: 'now' })

    expect(listSpans).toHaveBeenCalledWith({
      body: {
        data: {
          type: 'search_request',
          attributes: {
            filter: { query: 'trace_id:abc123', from: 'now-1h', to: 'now' },
            sort: 'timestamp',
            page: { limit: 200 },
          },
        },
      },
    })
    expect(result).toEqual({ spans: [{ id: 's1' }], truncated: false })
  })

  it('follows pagination cursors and concatenates pages', async () => {
    const { client, listSpans } = createSpansClient()
    listSpans
      .mockResolvedValueOnce({ data: [{ id: 's1' }], meta: { page: { after: 'cursor-1' } } })
      .mockResolvedValueOnce({ data: [{ id: 's2' }], meta: { page: {} } })

    const result = await client.listTraceSpans({ traceId: 'abc123', from: 'now-1h', to: 'now' })

    expect(listSpans).toHaveBeenCalledTimes(2)
    expect(listSpans.mock.calls[1][0].body.data.attributes.page).toEqual({ limit: 200, cursor: 'cursor-1' })
    expect(result.spans.map((span: { id?: string }) => span.id)).toEqual(['s1', 's2'])
    expect(result.truncated).toBe(false)
  })

  it('stops at the span cap and reports truncation', async () => {
    const { client, listSpans } = createSpansClient()
    listSpans
      .mockResolvedValueOnce({ data: [{ id: 's1' }, { id: 's2' }], meta: { page: { after: 'cursor-1' } } })
      .mockResolvedValueOnce({ data: [{ id: 's3' }], meta: { page: { after: 'cursor-2' } } })

    const result = await client.listTraceSpans({ traceId: 'abc123', from: 'now-1h', to: 'now', maxSpans: 3 })

    expect(listSpans).toHaveBeenCalledTimes(2)
    expect(listSpans.mock.calls[1][0].body.data.attributes.page).toEqual({ limit: 1, cursor: 'cursor-1' })
    expect(result.spans).toHaveLength(3)
    expect(result.truncated).toBe(true)
  })
})

describe('DatadogLogsClient.searchEvents', () => {
  it('sends a single-page events search in ascending timestamp order', async () => {
    const { client, searchEvents } = createEventsClient()
    searchEvents.mockResolvedValue({ data: [{ id: 'e1' }] })

    const events = await client.searchEvents({ query: 'source:github', from: 'now-1d', to: 'now', limit: 25 })

    expect(searchEvents).toHaveBeenCalledWith({
      body: {
        filter: { query: 'source:github', from: 'now-1d', to: 'now' },
        sort: 'timestamp',
        page: { limit: 25 },
      },
    })
    expect(events).toEqual([{ id: 'e1' }])
  })

  it('returns an empty array when the response has no data', async () => {
    const { client, searchEvents } = createEventsClient()
    searchEvents.mockResolvedValue({})

    await expect(client.searchEvents({ query: '*', from: 'now-1d', to: 'now', limit: 5 })).resolves.toEqual([])
  })
})
