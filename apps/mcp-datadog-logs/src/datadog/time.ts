const TIME_MATH_PATTERN = /^now(?:\s*-\s*(\d+)\s*(s|m|h|d|w))?$/i

const UNIT_MS: Record<string, number> = {
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
}

/**
 * Parses a Datadog-style time input into epoch milliseconds.
 * Accepts "now", "now-15m" (s/m/h/d/w), ISO 8601, and epoch seconds/millis.
 * Datadog's API accepts the original strings directly; this local parse is
 * used only for interval selection and report labels.
 */
export function parseTimeInput(input: string, nowMs: number = Date.now()): number {
  const trimmed = input.trim()
  const math = trimmed.match(TIME_MATH_PATTERN)
  if (math) {
    if (!math[1]) {
      return nowMs
    }
    const amount = Number.parseInt(math[1], 10)
    const unit = math[2].toLowerCase()
    return nowMs - amount * UNIT_MS[unit]
  }
  if (/^\d{13}$/.test(trimmed)) {
    return Number.parseInt(trimmed, 10)
  }
  if (/^\d{10}$/.test(trimmed)) {
    return Number.parseInt(trimmed, 10) * 1_000
  }
  if (looksLikeIsoDate(trimmed) && !hasExplicitTimeZone(trimmed)) {
    throw new Error(
      `Ambiguous time value: "${input}". Absolute timestamps must include a time zone (for example "Z" or "+09:00").`
    )
  }
  const parsed = Date.parse(trimmed)
  if (!Number.isNaN(parsed)) {
    return parsed
  }
  throw new Error(`Unrecognized time value: "${input}". Use Datadog time math ("now-4h") or ISO 8601.`)
}

function looksLikeIsoDate(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}(?:T|$)/i.test(value)
}

function hasExplicitTimeZone(value: string): boolean {
  return /T.*(?:Z|[+-]\d{2}:?\d{2})$/i.test(value)
}

export interface ResolvedRange {
  fromMs: number
  toMs: number
}

export function resolveRange(from: string, to: string, nowMs: number = Date.now()): ResolvedRange {
  const fromMs = parseTimeInput(from, nowMs)
  const toMs = parseTimeInput(to, nowMs)
  if (fromMs >= toMs) {
    throw new Error(`Invalid time range: from (${from}) must be before to (${to}).`)
  }
  return { fromMs, toMs }
}

const INTERVAL_STEPS: Array<{ label: string; ms: number }> = [
  { label: '10s', ms: 10_000 },
  { label: '30s', ms: 30_000 },
  { label: '1m', ms: 60_000 },
  { label: '5m', ms: 300_000 },
  { label: '15m', ms: 900_000 },
  { label: '30m', ms: 1_800_000 },
  { label: '1h', ms: 3_600_000 },
  { label: '4h', ms: 14_400_000 },
  { label: '1d', ms: 86_400_000 },
]

/**
 * Picks a timeline bucket interval targeting ~60 buckets across the range,
 * snapped to a human-friendly step.
 */
export function pickInterval(rangeMs: number): { label: string; ms: number } {
  const target = rangeMs / 60
  for (const step of INTERVAL_STEPS) {
    if (step.ms >= target) {
      return step
    }
  }
  return INTERVAL_STEPS[INTERVAL_STEPS.length - 1]
}

/**
 * A user-supplied time zone resolved for two purposes: the value sent to
 * Datadog as `options.timezone` (so interval buckets align to local
 * midnight/hours instead of UTC) and local formatting of bucket times.
 */
export interface ResolvedTimeZone {
  /** Value for Datadog's options.timezone (GMT/UTC, "UTC+9", or a tz database name) */
  datadog: string
  /** Label for output headers */
  label: string
  /** True for UTC/GMT/+00:00 — formatting then keeps the "Z" suffix */
  isUtc: boolean
  /** Offset from UTC in minutes (east positive) at the given instant */
  offsetMinutes(ms: number): number
}

const OFFSET_PATTERN = /^(?:UTC|GMT)?\s*([+-])(\d{1,2})(?::?(\d{2}))?$/i

/**
 * Accepts an IANA name ("Asia/Tokyo"), "UTC"/"GMT"/"Z", or a fixed offset
 * ("UTC+9", "+09:00", "-0530"). Throws an actionable error otherwise.
 */
export function resolveTimeZone(input: string): ResolvedTimeZone {
  const trimmed = input.trim()
  if (/^(?:utc|gmt|z|etc\/utc)$/i.test(trimmed)) {
    return { datadog: 'UTC', label: 'UTC', isUtc: true, offsetMinutes: () => 0 }
  }
  const offset = trimmed.match(OFFSET_PATTERN)
  if (offset) {
    const sign = offset[1] === '-' ? -1 : 1
    const hours = Number.parseInt(offset[2], 10)
    const minutes = offset[3] ? Number.parseInt(offset[3], 10) : 0
    if (hours > 14 || minutes > 59) {
      throw new Error(`Invalid UTC offset "${input}". Offsets range from UTC-12 to UTC+14.`)
    }
    const total = sign * (hours * 60 + minutes)
    if (total === 0) {
      return resolveTimeZone('UTC')
    }
    const label =
      minutes === 0
        ? `UTC${offset[1]}${hours}`
        : `UTC${offset[1]}${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`
    return { datadog: label, label, isUtc: false, offsetMinutes: () => total }
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed })
  } catch {
    throw new Error(
      `Unknown time zone "${input}". Use an IANA name (e.g. "Asia/Tokyo"), "UTC", or an offset like "UTC+9" / "+09:00".`
    )
  }
  return { datadog: trimmed, label: trimmed, isUtc: false, offsetMinutes: (ms) => ianaOffsetMinutes(trimmed, ms) }
}

function ianaOffsetMinutes(timeZone: string, ms: number): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(ms))
  const get = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((p) => p.type === type)?.value ?? 0)
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'))
  return Math.round((asUtc - Math.floor(ms / 1000) * 1000) / 60_000)
}

/** Formats an ISO instant as local wall-clock time with an explicit offset, e.g. "2026-07-06T00:00:00+09:00". */
export function formatInTimeZone(iso: string, tz: ResolvedTimeZone): string {
  const ms = Date.parse(iso)
  if (Number.isNaN(ms)) {
    return iso
  }
  const offset = tz.offsetMinutes(ms)
  const local = new Date(ms + offset * 60_000).toISOString().slice(0, 19)
  if (offset === 0 && tz.isUtc) {
    return `${local}Z`
  }
  const sign = offset < 0 ? '-' : '+'
  const abs = Math.abs(offset)
  return `${local}${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`
}
