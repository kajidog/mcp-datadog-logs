import type { LogsRetention } from './client.js'

const DAY_MS = 86_400_000

/**
 * Datadog's shortest index retention is 1 day — ranges starting later than
 * this can never be cut by retention, so no lookup is needed for them.
 */
const LOOKUP_THRESHOLD_MS = DAY_MS

export interface RetentionCheckInput {
  fromMs: number
  toMs: number
  /** True when the query returned nothing — the case where "expired" and "none happened" look the same */
  empty: boolean
  nowMs?: number
}

interface RetentionSource {
  getLogsRetention(): Promise<LogsRetention | undefined>
}

/**
 * Explains when a time range reaches past log index retention, so the model
 * does not read a 0 (or a low count) as "nothing happened". Returns
 * undefined when the range is fully inside retention. Never throws.
 */
export async function checkRetention(client: RetentionSource, input: RetentionCheckInput): Promise<string | undefined> {
  const nowMs = input.nowMs ?? Date.now()
  if (input.fromMs >= nowMs - LOOKUP_THRESHOLD_MS) {
    return undefined
  }
  let retention: LogsRetention | undefined
  try {
    retention = await client.getLogsRetention()
  } catch {
    retention = undefined
  }
  return describeRetention(retention, { ...input, nowMs })
}

export function describeRetention(
  retention: LogsRetention | undefined,
  input: RetentionCheckInput & { nowMs: number }
): string | undefined {
  const { fromMs, toMs, nowMs, empty } = input
  if (!retention) {
    if (!empty) {
      return undefined
    }
    const daysAgo = Math.floor((nowMs - fromMs) / DAY_MS)
    return (
      `Retention: no logs matched, but the range starts ${daysAgo} days ago. If that is beyond your log index ` +
      'retention the logs have expired, which looks the same as "no logs". Retention is unknown to this server: ' +
      'set DD_LOGS_RETENTION_DAYS, or give the application key the logs_read_config scope, so it can tell the two apart.'
    )
  }
  const source = retention.source === 'config' ? 'DD_LOGS_RETENTION_DAYS' : 'index settings'
  const maxCutoff = nowMs - retention.maxDays * DAY_MS
  const minCutoff = nowMs - retention.minDays * DAY_MS
  const iso = (ms: number) => new Date(ms).toISOString()
  if (toMs <= maxCutoff) {
    return (
      `Retention: the whole range is older than the log retention (${retention.maxDays} days per ${source}; ` +
      `logs before ${iso(maxCutoff)} have expired). ${empty ? 'The 0 result' : 'Any result'} does NOT mean no ` +
      'logs were emitted — the data is no longer searchable. Use Flex Logs, rehydration or Archive Search for older data.'
    )
  }
  if (fromMs < maxCutoff) {
    return (
      `Retention: the range starts before the log retention limit (${retention.maxDays} days per ${source}). ` +
      `Logs before ${iso(maxCutoff)} have expired, so results only cover ${iso(maxCutoff)} → end of range.`
    )
  }
  if (fromMs < minCutoff) {
    const which = retention.shortestIndexes?.length ? ` (${retention.shortestIndexes.join(', ')})` : ''
    return (
      `Retention: some indexes${which} keep logs for only ${retention.minDays} days, so their logs before ` +
      `${iso(minCutoff)} have expired; results for that part of the range may be incomplete.`
    )
  }
  return undefined
}
