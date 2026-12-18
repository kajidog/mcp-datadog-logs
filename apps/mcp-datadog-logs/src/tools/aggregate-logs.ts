import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import * as z from 'zod'
import { getServerConfig } from '../config.js'
import {
  type AggregateCompute,
  type DatadogLogsClient,
  getDatadogClient,
  type LogsAggregation,
} from '../datadog/client.js'
import { MISSING_FACET_VALUE as MISSING_VALUE, type RawAggregateBucket, toIso } from '../datadog/normalize.js'
import { checkRetention } from '../datadog/retention.js'
import { formatInTimeZone, type ResolvedTimeZone, resolveRange, resolveTimeZone } from '../datadog/time.js'
import { registerPrefixedTool } from './registration.js'
import { createErrorResponse, stringListParam, textResult, toStringList } from './utils.js'

const AGGREGATIONS = [
  'count',
  'cardinality',
  'sum',
  'avg',
  'min',
  'max',
  'median',
  'pc75',
  'pc90',
  'pc95',
  'pc98',
  'pc99',
] as const satisfies readonly LogsAggregation[]

const MAX_GROUP_BY = 4
const MAX_LIMIT = 1000
/** Datadog rejects group-bys whose limits multiply past this. */
const MAX_BUCKET_PRODUCT = 10_000
const DEFAULT_LIMIT_SINGLE = 50
const DEFAULT_LIMIT_NESTED = 10
const MAX_TIMESERIES_ROWS = 200
const MAX_COLUMN_WIDTH = 48

interface AggregateArgs {
  query: string
  from: string
  to: string
  groupBy?: string[] | string
  aggregation: LogsAggregation
  metric?: string
  limit?: number
  order: 'desc' | 'asc'
  interval?: string
  timezone?: string
}

export function registerAggregateLogsTool(server: McpServer): void {
  registerPrefixedTool(
    server,
    'aggregate_logs',
    {
      title: 'Aggregate Datadog Logs',
      description:
        'Aggregate Datadog logs server-side and return a text table: counts or other aggregations ' +
        '(unique count via cardinality, sum/avg/min/max/median, percentiles) grouped by up to 4 nested facets ' +
        '(e.g. per user × message type), or a timeseries when interval is set. Every result has an ' +
        'overall line; values beyond the limit are rolled into "(other)" and logs without a facet appear as ' +
        `"${MISSING_VALUE}" instead of being dropped.`,
      inputSchema: {
        query: z.string().default('*').describe('Datadog logs search query'),
        from: z
          .string()
          .default('now-15m')
          .describe('Start time: Datadog time math or ISO 8601 with a time zone (Z or offset)'),
        to: z.string().default('now').describe('End time: time math or ISO 8601 with a time zone (Z or offset)'),
        groupBy: stringListParam(MAX_GROUP_BY)
          .optional()
          .describe(
            'Facet(s) to group by, outermost first: "service", or ["@usr.id", "@evt.name"] for per-user × ' +
              'per-event-type (a comma-separated string also works; up to 4). Defaults to "status". ' +
              'Pass "none" for a single overall value, e.g. the number of distinct users.'
          ),
        aggregation: z
          .enum(AGGREGATIONS)
          .default('count')
          .describe(
            'count (default); cardinality = number of distinct values of metric (e.g. how many users logged); ' +
              'sum/avg/min/max/median or pc75…pc99 of a numeric measure. Totals also include a count column.'
          ),
        metric: z
          .string()
          .optional()
          .describe(
            'Attribute to aggregate; required unless aggregation is count. e.g. "@usr.id" for cardinality, ' +
              '"@duration" for avg/pc99'
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_LIMIT)
          .optional()
          .describe(
            `Max values per group-by facet (top N by the aggregation; nested facets get N per parent value). ` +
              `Default ${DEFAULT_LIMIT_SINGLE} for one facet, ${DEFAULT_LIMIT_NESTED} per facet for several. ` +
              `Datadog caps the product across facets at ${MAX_BUCKET_PRODUCT}.`
          ),
        order: z.enum(['desc', 'asc']).default('desc').describe('desc = top N (default), asc = bottom N'),
        interval: z
          .string()
          .optional()
          .describe('When set (e.g. "5m", "1h", "1d"), returns a timeseries per bucket instead of totals'),
        timezone: z
          .string()
          .optional()
          .describe(
            'Time zone for interval buckets and output times: IANA name ("Asia/Tokyo"), "UTC", or an offset ' +
              '("UTC+9"). With interval "1d", buckets then start at local midnight. Default: MCP_DATADOG_TIMEZONE ' +
              'or UTC.'
          ),
      },
      annotations: {
        readOnlyHint: true,
        openWorldHint: true,
      },
    },
    async (args: AggregateArgs): Promise<CallToolResult> => {
      try {
        return await runAggregation(args)
      } catch (error) {
        return createErrorResponse(error)
      }
    }
  )
}

interface Plan {
  args: AggregateArgs
  facets: string[]
  limit: number
  computes: AggregateCompute[]
  labels: string[]
  tz: ResolvedTimeZone
  notes: string[]
  /** Absolute bounds sent to Datadog, resolved once so every request sees the same window */
  window: { from: string; to: string }
}

async function runAggregation(args: AggregateArgs): Promise<CallToolResult> {
  const range = resolveRange(args.from, args.to)
  const aggregation = args.aggregation ?? 'count'
  const metric = args.metric?.trim() || undefined
  if (aggregation !== 'count' && !metric) {
    return {
      content: [
        {
          type: 'text',
          text:
            `metric is required for aggregation "${aggregation}" — the attribute to aggregate, ` +
            'e.g. metric "@usr.id" with cardinality, or "@duration" with avg/pc99.',
        },
      ],
      isError: true,
    }
  }
  const tz = resolveTimeZone(args.timezone ?? getServerConfig().timeZone)
  const facets = resolveFacets(args.groupBy)
  const notes: string[] = []

  const requestedLimit = args.limit ?? (facets.length > 1 ? DEFAULT_LIMIT_NESTED : DEFAULT_LIMIT_SINGLE)
  const maxPerFacet = facets.length > 0 ? Math.floor(MAX_BUCKET_PRODUCT ** (1 / facets.length) + 1e-9) : MAX_LIMIT
  const limit = Math.min(requestedLimit, maxPerFacet)
  if (limit < requestedLimit) {
    notes.push(
      `limit lowered to ${limit} per facet: Datadog allows at most ${MAX_BUCKET_PRODUCT} buckets across ` +
        `${facets.length} nested facets.`
    )
  }

  const primary: AggregateCompute = aggregation === 'count' ? { aggregation } : { aggregation, metric }
  // Totals get a count column next to any other aggregation; timeseries
  // lines stay single-valued to keep them compact.
  const computes: AggregateCompute[] =
    aggregation !== 'count' && !args.interval ? [primary, { aggregation: 'count' }] : [primary]
  // Relative times ("now-15m") would be re-evaluated by each request, so the
  // grouped and overall requests could see different windows and their
  // difference would show up as a fabricated "(other)"/"(no value)" row.
  const window = { from: new Date(range.fromMs).toISOString(), to: new Date(range.toMs).toISOString() }
  const plan: Plan = { args, facets, limit, computes, labels: computes.map(computeLabel), tz, notes, window }

  const client = getDatadogClient()
  const result = await client.aggregateLogs({
    query: args.query,
    from: window.from,
    to: window.to,
    computes,
    groupBy: facets.map((facet) => ({ facet, limit })),
    order: args.order ?? 'desc',
    missing: MISSING_VALUE,
    ...(args.interval ? { interval: args.interval, timezone: tz.datadog } : {}),
  })
  if (facets.length > 0 && !result.missingApplied) {
    notes.push(
      `Datadog rejected the "${MISSING_VALUE}" placeholder for ${facets.join(' / ')} (numeric facet?), so logs ` +
        'without a value could not be grouped' +
        (args.interval
          ? ' and are left out of the series.'
          : '; they are in the remainder row derived from the overall count.')
    )
  }
  addWarnings(notes, result.warnings)

  const output = args.interval
    ? formatTimeseries(plan, result.buckets)
    : await formatTotals(plan, result.buckets, client, result.missingApplied)

  const retention = await checkRetention(client, { fromMs: range.fromMs, toMs: range.toMs, empty: output.empty })
  if (retention) {
    notes.unshift(retention)
  }
  const noteLines = notes.map((note) => `Note: ${note}`)
  return textResult([...output.header, ...noteLines, ...output.body].join('\n'))
}

/** Adds Datadog warnings as notes, skipping ones already reported by an earlier request. */
function addWarnings(notes: string[], warnings: string[]): void {
  for (const warning of warnings) {
    const note = `Datadog warning: ${warning}`
    if (!notes.includes(note)) {
      notes.push(note)
    }
  }
}

function resolveFacets(groupBy: string[] | string | undefined): string[] {
  if (Array.isArray(groupBy) && groupBy.length === 0) {
    return []
  }
  const list = toStringList(groupBy, MAX_GROUP_BY)
  if (!list) {
    return ['status']
  }
  if (list.some((facet) => facet.toLowerCase() === 'none')) {
    return []
  }
  return [...new Set(list)]
}

function computeLabel(compute: AggregateCompute): string {
  return compute.aggregation === 'count' ? 'count' : `${compute.aggregation}(${compute.metric})`
}

function describeScope(plan: Plan): string {
  const by = plan.facets.length > 0 ? ` by ${plan.facets.join(' × ')}` : ''
  const per = plan.args.interval ? ` per ${plan.args.interval}` : ''
  const tz = plan.args.interval ? `, timezone: ${plan.tz.label}` : ''
  return `${plan.labels[0]}${by}${per} (query: ${plan.args.query}, range: ${plan.args.from} → ${plan.args.to}${tz})`
}

interface FormattedOutput {
  header: string[]
  body: string[]
  empty: boolean
}

interface TotalsRow {
  keys: string[]
  values: Array<number | undefined>
}

async function formatTotals(
  plan: Plan,
  buckets: RawAggregateBucket[],
  client: DatadogLogsClient,
  missingApplied: boolean
): Promise<FormattedOutput> {
  const countIndex = plan.computes.findIndex((c) => c.aggregation === 'count')
  const rows: TotalsRow[] = buckets.map((bucket) => ({
    keys: plan.facets.map((facet) => facetValue(bucket, facet)),
    values: plan.computes.map((_, i) => totalValue(bucket, i)),
  }))

  if (plan.facets.length === 0) {
    const values = rows[0]?.values ?? plan.computes.map(() => undefined)
    const total = values[countIndex] ?? 0
    return {
      header: [describeScope(plan), `Overall: ${formatOverall(plan.labels, values)}`],
      body: [],
      empty: total === 0,
    }
  }

  if (plan.facets.length === 1) {
    const sign = plan.args.order === 'asc' ? 1 : -1
    rows.sort((a, b) => sign * ((a.values[0] ?? 0) - (b.values[0] ?? 0)))
  }

  const truncated = hitsLimit(
    rows.map((row) => row.keys),
    plan.limit
  )
  const summedCount = rows.reduce((sum, row) => sum + (row.values[countIndex] ?? 0), 0)
  // The grouped buckets only add up to the overall count when nothing was
  // cut by the limit and every log landed in a bucket (multi-valued facets
  // such as tags can still overcount — accepted to save a request); other
  // aggregations (e.g. distinct users) never add up across groups, so fetch
  // them overall.
  let overall: Array<number | undefined>
  if (plan.computes.length === 1 && plan.computes[0].aggregation === 'count' && !truncated && missingApplied) {
    overall = [summedCount]
  } else {
    const overallResult = await client.aggregateLogs({
      query: plan.args.query,
      from: plan.window.from,
      to: plan.window.to,
      computes: plan.computes,
    })
    // The overall line and the remainder row depend on this request too.
    addWarnings(plan.notes, overallResult.warnings)
    const bucket = overallResult.buckets[0]
    overall = plan.computes.map((_, i) => (bucket ? totalValue(bucket, i) : undefined))
  }
  const overallCount = overall[countIndex] ?? 0
  const header = [describeScope(plan), `Overall: ${formatOverall(plan.labels, overall)}`]
  // Rows can be empty while logs matched: e.g. every log lacks a numeric
  // facet whose placeholder Datadog rejected. The remainder row covers them.
  if (overallCount === 0) {
    return {
      header,
      body: [`No logs matched query "${plan.args.query}" between ${plan.args.from} and ${plan.args.to}.`],
      empty: overallCount === 0,
    }
  }

  const otherCount = overallCount - summedCount
  const body: string[] = []
  if (otherCount > 0) {
    const label = truncated ? (missingApplied ? '(other)' : '(other / no value)') : MISSING_VALUE
    rows.push({
      keys: [label, ...plan.facets.slice(1).map(() => '')],
      values: plan.computes.map((_, i) => (i === countIndex ? otherCount : undefined)),
    })
    if (truncated) {
      const which = plan.args.order === 'asc' ? 'bottom' : 'top'
      body.push(
        `Showing the ${which} ${plan.limit} values per facet; "(other)" holds the remaining ${otherCount} logs` +
          (plan.limit < MAX_LIMIT ? ` — raise limit (max ${MAX_LIMIT}) to list more.` : '.')
      )
    }
  } else if (truncated) {
    body.push(`Reached limit=${plan.limit} for a facet; more values may exist — raise limit to check.`)
  }
  body.push(...formatTable([...plan.facets, ...plan.labels], rows, plan.facets.length))
  return { header, body, empty: false }
}

function formatTimeseries(plan: Plan, buckets: RawAggregateBucket[]): FormattedOutput {
  const isCount = plan.computes[0].aggregation === 'count'
  // Map keys are JSON tuples so values containing "|" can't collide; the
  // "|"-joined form is only the display label.
  const seriesKeys: string[] = []
  const seriesParts: string[][] = []
  const byTime = new Map<string, Map<string, number>>()
  for (const bucket of buckets) {
    const parts = plan.facets.map((facet) => facetValue(bucket, facet))
    const key = JSON.stringify(parts)
    if (!seriesKeys.includes(key)) {
      seriesKeys.push(key)
      seriesParts.push(parts)
    }
    const points = bucket.computes?.c0
    if (!Array.isArray(points)) {
      continue
    }
    for (const point of points) {
      const time = toIso(point.time)
      if (!time || typeof point.value !== 'number' || !Number.isFinite(point.value)) {
        continue
      }
      const values = byTime.get(time) ?? new Map<string, number>()
      values.set(key, (values.get(key) ?? 0) + point.value)
      byTime.set(time, values)
    }
  }
  const header = [describeScope(plan)]
  if (plan.facets.length > 1) {
    header.push(`Series: ${plan.facets.join('|')}`)
  }
  const times = [...byTime.keys()].sort()
  const hasData = [...byTime.values()].some((values) => [...values.values()].some((v) => !isCount || v !== 0))
  if (!hasData) {
    return {
      header,
      body: [`No logs matched query "${plan.args.query}" between ${plan.args.from} and ${plan.args.to}.`],
      empty: true,
    }
  }
  const body: string[] = []
  if (plan.facets.length > 0 && hitsLimit(seriesParts, plan.limit)) {
    body.push(`Reached limit=${plan.limit} series per facet; more values may exist — raise limit to include them.`)
  }
  const shown = times.slice(0, MAX_TIMESERIES_ROWS)
  if (shown.length < times.length) {
    body.push(
      `Showing the first ${shown.length} of ${times.length} buckets — use a larger interval or a narrower range.`
    )
  }
  for (const time of shown) {
    const values = byTime.get(time) ?? new Map<string, number>()
    const cells = seriesKeys.map((key, i) => {
      const label = plan.facets.length > 0 ? seriesParts[i].join('|') : plan.labels[0]
      const value = values.get(key)
      return `${label}=${value === undefined ? (isCount ? '0' : '-') : formatNumber(value)}`
    })
    body.push(`${formatInTimeZone(time, plan.tz)}  ${cells.join(' ')}`)
  }
  return { header, body, empty: false }
}

function facetValue(bucket: RawAggregateBucket, facet: string): string {
  const raw = bucket.by?.[facet]
  return raw === undefined || raw === null || raw === '' ? MISSING_VALUE : String(raw)
}

function totalValue(bucket: RawAggregateBucket, index: number): number | undefined {
  const raw = bucket.computes?.[`c${index}`]
  if (raw === undefined || raw === null || Array.isArray(raw)) {
    return undefined
  }
  const value = typeof raw === 'number' ? raw : Number(raw)
  return Number.isFinite(value) ? value : undefined
}

/**
 * True when any facet level returned `limit` distinct values under one
 * parent — Datadog may have cut further values at that level.
 */
function hitsLimit(keys: string[][], limit: number): boolean {
  const levels = keys[0]?.length ?? 0
  for (let level = 0; level < levels; level++) {
    const children = new Map<string, Set<string>>()
    for (const key of keys) {
      const parent = JSON.stringify(key.slice(0, level))
      const set = children.get(parent) ?? new Set<string>()
      set.add(key[level])
      children.set(parent, set)
    }
    for (const set of children.values()) {
      if (set.size >= limit) {
        return true
      }
    }
  }
  return false
}

function formatOverall(labels: string[], values: Array<number | undefined>): string {
  return labels.map((label, i) => `${label}=${values[i] === undefined ? '-' : formatNumber(values[i])}`).join(', ')
}

/** Integers verbatim; other values to 6 significant digits so small measures (e.g. 0.00004 s) stay nonzero. */
function formatNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Number(value.toPrecision(6)))
}

function formatTable(columns: string[], rows: TotalsRow[], keyCount: number): string[] {
  const cells = rows.map((row) => [
    ...row.keys,
    ...row.values.map((value) => (value === undefined ? '-' : formatNumber(value))),
  ])
  const widths = columns.map((column, i) =>
    Math.min(Math.max(column.length, ...cells.map((cell) => cell[i].length)), MAX_COLUMN_WIDTH)
  )
  const render = (cell: string[]) =>
    cell
      .map((text, i) => (i < keyCount ? text.padEnd(widths[i]) : text.padStart(widths[i])))
      .join('  ')
      .trimEnd()
  return [render(columns), ...cells.map(render)]
}
