import { describe, expect, it, vi } from 'vitest'
import { checkRetention, describeRetention } from '../retention.js'

const DAY = 86_400_000
const NOW = Date.parse('2026-07-30T00:00:00Z')

const range = (fromDaysAgo: number, toDaysAgo: number, empty = false) => ({
  fromMs: NOW - fromDaysAgo * DAY,
  toMs: NOW - toDaysAgo * DAY,
  empty,
  nowMs: NOW,
})

describe('describeRetention', () => {
  const thirtyDays = { minDays: 30, maxDays: 30, source: 'indexes' as const }

  it('says nothing for ranges inside retention', () => {
    expect(describeRetention(thirtyDays, range(10, 0))).toBeUndefined()
  })

  it('flags a range that is entirely past retention so 0 is not read as "no logs"', () => {
    const note = describeRetention(thirtyDays, range(60, 40, true))
    expect(note).toContain('whole range is older than the log retention (30 days per index settings')
    expect(note).toContain('logs before 2026-06-30T00:00:00.000Z have expired')
    expect(note).toContain('The 0 result does NOT mean no logs were emitted')
  })

  it('flags a range that starts before retention as partial', () => {
    const note = describeRetention({ ...thirtyDays, source: 'config' }, range(45, 0))
    expect(note).toContain('starts before the log retention limit (30 days per DD_LOGS_RETENTION_DAYS)')
    expect(note).toContain('results only cover 2026-06-30T00:00:00.000Z')
  })

  it('names the shorter-lived indexes when retention differs per index', () => {
    const note = describeRetention(
      { minDays: 7, maxDays: 30, source: 'indexes', shortestIndexes: ['debug'] },
      range(10, 0)
    )
    expect(note).toContain('some indexes (debug) keep logs for only 7 days')
  })

  it('only speaks up for unknown retention when nothing matched', () => {
    expect(describeRetention(undefined, range(20, 0))).toBeUndefined()
    const note = describeRetention(undefined, range(20, 0, true))
    expect(note).toContain('range starts 20 days ago')
    expect(note).toContain('DD_LOGS_RETENTION_DAYS')
  })
})

describe('checkRetention', () => {
  it('skips the lookup for ranges within the last day', async () => {
    const client = { getLogsRetention: vi.fn() }
    expect(await checkRetention(client, range(0.5, 0, true))).toBeUndefined()
    expect(client.getLogsRetention).not.toHaveBeenCalled()
  })

  it('treats a failing lookup as unknown retention', async () => {
    const client = { getLogsRetention: vi.fn().mockRejectedValue(new Error('boom')) }
    expect(await checkRetention(client, range(20, 0, true))).toContain('Retention is unknown')
  })
})
