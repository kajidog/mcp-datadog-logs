import { client, v1, v2 } from '@datadog/datadog-api-client'
import type { DatadogConfig } from '../config.js'
import { getDatadogConfig } from '../config.js'
import type { RawAggregateBucket, RawEvent, RawLog, RawMetricSeries, RawSpan } from './normalize.js'

export interface SearchLogsParams {
  query: string
  from: string
  to: string
  limit: number
  sort?: 'timestamp' | '-timestamp'
  cursor?: string
}

export interface SearchLogsResult {
  logs: RawLog[]
  nextCursor?: string
  /** Non-fatal Datadog warnings (e.g. unknown index, partial results) */
  warnings?: string[]
}

export interface AggregateParams {
  query: string
  from: string
  to: string
}

export type LogsAggregation =
  | 'count'
  | 'cardinality'
  | 'sum'
  | 'avg'
  | 'min'
  | 'max'
  | 'median'
  | 'pc75'
  | 'pc90'
  | 'pc95'
  | 'pc98'
  | 'pc99'

export interface AggregateCompute {
  aggregation: LogsAggregation
  /** Attribute to aggregate (required for everything except count), e.g. "@usr.id" or "@duration" */
  metric?: string
}

export interface AggregateLogsParams extends AggregateParams {
  /** Computes c0, c1, … in order; group-by values are sorted by the first one */
  computes: AggregateCompute[]
  /** Set for a timeseries (bucket size, e.g. "1h"); omit for totals */
  interval?: string
  /** Nested group-by facets, outermost first; limit applies per parent bucket */
  groupBy?: Array<{ facet: string; limit: number }>
  /** Group-by value order by the first compute. Default desc (top N). */
  order?: 'asc' | 'desc'
  /** Bucket value for logs that lack a group-by facet (Datadog `missing`) */
  missing?: string
  /** Datadog options.timezone — aligns timeseries buckets to this zone */
  timezone?: string
}

export interface AggregateLogsResult {
  buckets: RawAggregateBucket[]
  /** Non-fatal Datadog warnings (e.g. unknown index, partial results) */
  warnings: string[]
  /**
   * False when `missing` was requested but Datadog rejected it (it must match
   * the facet type, so numeric facets refuse a string) and the request was
   * retried without it: logs lacking the facet are then not in any bucket.
   */
  missingApplied: boolean
}

/** Index retention as seen by this server; drives the "older than retention" notices. */
export interface LogsRetention {
  /** Shortest retention among the searched indexes, in days */
  minDays: number
  /** Longest retention among the searched indexes, in days */
  maxDays: number
  source: 'config' | 'indexes'
  /** Index names with the shortest retention when it differs from the longest */
  shortestIndexes?: string[]
}

export interface ListTraceSpansParams {
  traceId: string
  from: string
  to: string
  /** Fetch cap across pages. Default 500. */
  maxSpans?: number
}

export interface ListTraceSpansResult {
  spans: RawSpan[]
  /** True when the cap was hit and more spans exist. */
  truncated: boolean
}

export interface SearchEventsParams {
  query: string
  from: string
  to: string
  limit: number
}

export interface QueryMetricsParams {
  /** Classic metric query string, e.g. "avg:system.cpu.user{service:web} by {host}" */
  query: string
  /** Epoch seconds — the v1 query API does not accept time-math strings */
  fromSec: number
  toSec: number
}

const SPANS_PAGE_LIMIT = 200

/** Datadog API client wrapper. Despite the name it also covers spans, events, and metrics. */
export class DatadogLogsClient {
  private readonly api: v2.LogsApi
  private readonly spansApi: v2.SpansApi
  private readonly eventsApi: v2.EventsApi
  private readonly metricsApi: v1.MetricsApi
  private readonly indexesApi: v1.LogsIndexesApi
  private readonly indexes?: string[]
  private readonly retentionDays?: number
  private retention?: Promise<LogsRetention | undefined>
  readonly site: string

  constructor(config: DatadogConfig) {
    const configuration = client.createConfiguration({
      authMethods: {
        apiKeyAuth: config.apiKey,
        appKeyAuth: config.appKey,
      },
      // The Datadog SDK retries 429/5xx responses and honors
      // X-RateLimit-Reset when Datadog returns it.
      enableRetry: true,
      maxRetries: 3,
      backoffBase: 2,
      backoffMultiplier: 2,
    })
    configuration.setServerVariables({ site: config.site })
    this.api = new v2.LogsApi(configuration)
    this.spansApi = new v2.SpansApi(configuration)
    this.eventsApi = new v2.EventsApi(configuration)
    this.metricsApi = new v1.MetricsApi(configuration)
    this.indexesApi = new v1.LogsIndexesApi(configuration)
    this.indexes = config.indexes
    this.retentionDays = config.retentionDays
    this.site = config.site
  }

  private filter(params: AggregateParams): v2.LogsQueryFilter {
    return {
      query: params.query,
      from: params.from,
      to: params.to,
      ...(this.indexes ? { indexes: this.indexes } : {}),
    }
  }

  async searchLogs(params: SearchLogsParams): Promise<SearchLogsResult> {
    const response = await this.api.listLogs({
      body: {
        filter: this.filter(params),
        sort: params.sort ?? '-timestamp',
        page: {
          limit: params.limit,
          ...(params.cursor ? { cursor: params.cursor } : {}),
        },
      },
    })
    const warnings = formatWarnings(response.meta?.warnings)
    return {
      logs: (response.data ?? []) as RawLog[],
      nextCursor: response.meta?.page?.after,
      ...(warnings.length > 0 ? { warnings } : {}),
    }
  }

  /**
   * General log aggregation: any compute (count, cardinality, percentiles…),
   * zero or more nested group-bys, totals or a timeseries. When `missing` is
   * set and Datadog rejects it with 400 (numeric facet), retries once without
   * it so the call still succeeds.
   */
  async aggregateLogs(params: AggregateLogsParams): Promise<AggregateLogsResult> {
    const type = params.interval ? 'timeseries' : 'total'
    const compute = params.computes.map((c) => ({
      aggregation: c.aggregation,
      type,
      ...(params.interval ? { interval: params.interval } : {}),
      ...(c.metric ? { metric: c.metric } : {}),
    })) as v2.LogsCompute[]
    const sortBy = params.computes[0]
    const groupBys = params.groupBy ?? []
    const buildBody = (missing: string | undefined): v2.LogsAggregateRequest => ({
      compute,
      filter: this.filter(params),
      ...(groupBys.length > 0
        ? {
            groupBy: groupBys.map((g) => ({
              facet: g.facet,
              limit: g.limit,
              sort: {
                aggregation: sortBy.aggregation,
                ...(sortBy.metric ? { metric: sortBy.metric } : {}),
                order: params.order ?? 'desc',
                type: 'measure',
              },
              ...(missing !== undefined ? { missing } : {}),
            })),
          }
        : {}),
      ...(params.timezone ? { options: { timezone: params.timezone } } : {}),
    })
    const useMissing = params.missing !== undefined && groupBys.length > 0
    let response: v2.LogsAggregateResponse
    let missingApplied = useMissing
    try {
      response = await this.api.aggregateLogs({ body: buildBody(useMissing ? params.missing : undefined) })
    } catch (error) {
      if (!useMissing || (error as { code?: number })?.code !== 400) {
        throw error
      }
      response = await this.api.aggregateLogs({ body: buildBody(undefined) })
      missingApplied = false
    }
    return {
      buckets: (response.data?.buckets ?? []) as RawAggregateBucket[],
      warnings: formatWarnings(response.meta?.warnings),
      missingApplied,
    }
  }

  /** Timeseries log counts grouped by a single facet. */
  async aggregateTimeseriesByFacet(
    params: AggregateParams & { interval: string; facet: string; limit?: number }
  ): Promise<RawAggregateBucket[]> {
    const response = await this.api.aggregateLogs({
      body: {
        compute: [{ aggregation: 'count', type: 'timeseries', interval: params.interval }],
        filter: this.filter(params),
        groupBy: [{ facet: params.facet, limit: params.limit ?? 50 }],
      },
    })
    return (response.data?.buckets ?? []) as RawAggregateBucket[]
  }

  /** Status-grouped timeline used by the investigation UI. */
  async aggregateTimeseriesByStatus(params: AggregateParams & { interval: string }): Promise<RawAggregateBucket[]> {
    return this.aggregateTimeseriesByFacet({ ...params, facet: 'status', limit: 10 })
  }

  /**
   * Total log counts grouped by a single facet (e.g. service, host,
   * @http.status_code). With `missing`, logs lacking the facet are counted
   * under that placeholder value instead of being dropped.
   */
  async aggregateByFacet(
    params: AggregateParams & { facet: string; limit?: number; missing?: string }
  ): Promise<RawAggregateBucket[]> {
    const { buckets } = await this.aggregateLogs({
      query: params.query,
      from: params.from,
      to: params.to,
      computes: [{ aggregation: 'count' }],
      groupBy: [{ facet: params.facet, limit: params.limit ?? 50 }],
      ...(params.missing !== undefined ? { missing: params.missing } : {}),
    })
    return buckets
  }

  /**
   * Retention of the searched indexes: DD_LOGS_RETENTION_DAYS when set,
   * otherwise looked up once via the Logs Indexes API (needs the
   * logs_read_config scope). Resolves undefined when unknown — never throws.
   */
  getLogsRetention(): Promise<LogsRetention | undefined> {
    if (this.retentionDays !== undefined) {
      return Promise.resolve({ minDays: this.retentionDays, maxDays: this.retentionDays, source: 'config' })
    }
    if (!this.retention) {
      this.retention = this.indexesApi.listLogIndexes().then(
        (response) => summarizeRetention(response.indexes ?? [], this.indexes),
        (error: unknown) => {
          // Permission/config errors won't fix themselves — cache "unknown".
          // Anything else (network, 5xx) may: allow a later retry.
          const code = (error as { code?: number })?.code
          if (code === undefined || code >= 500) {
            this.retention = undefined
          }
          return undefined
        }
      )
    }
    return this.retention
  }

  /** All spans of one APM trace, ascending by start time, following cursors up to maxSpans. */
  async listTraceSpans(params: ListTraceSpansParams): Promise<ListTraceSpansResult> {
    const cap = params.maxSpans ?? 500
    const spans: RawSpan[] = []
    let cursor: string | undefined
    do {
      const response = await this.spansApi.listSpans({
        body: {
          data: {
            type: 'search_request',
            attributes: {
              filter: { query: `trace_id:${params.traceId}`, from: params.from, to: params.to },
              sort: 'timestamp',
              page: {
                limit: Math.min(SPANS_PAGE_LIMIT, cap - spans.length),
                ...(cursor ? { cursor } : {}),
              },
            },
          },
        },
      })
      spans.push(...((response.data ?? []) as RawSpan[]))
      cursor = response.meta?.page?.after
    } while (cursor && spans.length < cap)
    return { spans, truncated: Boolean(cursor) && spans.length >= cap }
  }

  /**
   * Timeseries points for a classic metric query (v1 query API — the stable
   * "query string in, series out" endpoint; the v2 equivalent is still
   * marked unstable in the SDK).
   */
  async queryMetrics(params: QueryMetricsParams): Promise<RawMetricSeries[]> {
    const response = await this.metricsApi.queryMetrics({
      from: params.fromSec,
      to: params.toSec,
      query: params.query,
    })
    return (response.series ?? []) as RawMetricSeries[]
  }

  /** Single page of Datadog events (deployments, monitor alerts, ...) matching an events search query. */
  async searchEvents(params: SearchEventsParams): Promise<RawEvent[]> {
    const response = await this.eventsApi.searchEvents({
      body: {
        filter: { query: params.query, from: params.from, to: params.to },
        sort: 'timestamp',
        page: { limit: params.limit },
      },
    })
    return (response.data ?? []) as RawEvent[]
  }
}

function formatWarnings(warnings: v2.LogsWarning[] | undefined): string[] {
  return (warnings ?? [])
    .map((w) => [w.title ?? w.code, w.detail].filter(Boolean).join(': '))
    .filter((text) => text.length > 0)
}

function summarizeRetention(
  indexes: Array<{ name?: string; numRetentionDays?: number }>,
  searched: string[] | undefined
): LogsRetention | undefined {
  const relevant = indexes.filter(
    (index): index is { name: string; numRetentionDays: number } =>
      typeof index.name === 'string' &&
      typeof index.numRetentionDays === 'number' &&
      index.numRetentionDays > 0 &&
      (!searched || searched.includes(index.name))
  )
  if (relevant.length === 0) {
    return undefined
  }
  const days = relevant.map((index) => index.numRetentionDays)
  const minDays = Math.min(...days)
  const maxDays = Math.max(...days)
  return {
    minDays,
    maxDays,
    source: 'indexes',
    ...(minDays < maxDays
      ? { shortestIndexes: relevant.filter((index) => index.numRetentionDays === minDays).map((index) => index.name) }
      : {}),
  }
}

let cached: DatadogLogsClient | undefined

/** Lazy singleton so the server can start without credentials. */
export function getDatadogClient(): DatadogLogsClient {
  if (!cached) {
    cached = new DatadogLogsClient(getDatadogConfig())
  }
  return cached
}

/** Test hook. */
export function resetDatadogClient(): void {
  cached = undefined
}

/**
 * Maps Datadog API failures to actionable messages for the model/user.
 * `requiredScope` names the application-key scope the failing API needs
 * (logs tools: logs_read_data, spans: apm_read, events: events_read,
 * metrics: timeseries_query).
 */
export function describeDatadogError(error: unknown, requiredScope = 'logs_read_data'): string {
  const err = error as { code?: number; message?: string } | undefined
  const code = err?.code
  const message = err?.message ?? String(error)
  if (code === 403) {
    return (
      'Datadog API returned 403 Forbidden. Check that DD_API_KEY and DD_APP_KEY are valid, ' +
      `the application key has the ${requiredScope} scope, and DD_SITE matches your Datadog region.`
    )
  }
  if (code === 401) {
    return (
      'Datadog API returned 401 Unauthorized. Check that DD_API_KEY is valid, ' +
      'DD_SITE matches the Datadog region where the key was created, and DD_APP_KEY belongs to the same org.'
    )
  }
  if (code === 429) {
    return (
      'Datadog API rate limit exceeded (429). Wait for the Datadog rate-limit window to reset, ' +
      'then retry with a narrower time range, fewer repeated refreshes, or fewer concurrent MCP clients.'
    )
  }
  if (code === 400) {
    return `Datadog API rejected the request (400). Check the query syntax and time range. Details: ${message}`
  }
  if (/fetch failed|ENOTFOUND|ECONNREFUSED/i.test(message)) {
    return `Could not reach the Datadog API. Check network access and DD_SITE. Details: ${message}`
  }
  // Config/validation errors raised by this server already carry actionable text.
  if (
    /credentials are not configured|Unrecognized time value|Ambiguous time value|Invalid time range|Unknown time zone|Invalid UTC offset/.test(
      message
    )
  ) {
    return message
  }
  return `Datadog API error: ${message}`
}
