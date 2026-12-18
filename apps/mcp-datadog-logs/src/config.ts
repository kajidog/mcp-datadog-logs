import { existsSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

export interface DatadogConfig {
  apiKey: string
  appKey: string
  site: string
  indexes?: string[]
  /** Log index retention in days (DD_LOGS_RETENTION_DAYS); looked up via the API when unset */
  retentionDays?: number
}

export interface ServerConfig {
  exportDir: string
  maxRows: number
  /** IANA time zone used for timestamps in exported HTML reports */
  timeZone: string
  /** Directory where investigation sessions are persisted across restarts */
  sessionDir: string
  /** False disables on-disk session persistence (MCP_DATADOG_PERSIST_SESSIONS=false) */
  persistSessions: boolean
}

export const HARD_MAX_ROWS = 500

/**
 * Reads Datadog credentials from the environment. Called lazily from tool
 * handlers (not at startup) so the MCP server can start without credentials
 * and surface an actionable error only when a tool is actually invoked.
 */
export function getDatadogConfig(env: NodeJS.ProcessEnv = process.env): DatadogConfig {
  const apiKey = env.DD_API_KEY?.trim()
  const appKey = env.DD_APP_KEY?.trim()
  if (!apiKey || !appKey) {
    throw new Error(
      'Datadog credentials are not configured. Set DD_API_KEY and DD_APP_KEY environment variables ' +
        '(and optionally DD_SITE, e.g. "datadoghq.com", "ap1.datadoghq.com", "datadoghq.eu").'
    )
  }
  const indexes = env.DD_LOGS_INDEXES?.split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  const retentionDays = Number.parseInt(env.DD_LOGS_RETENTION_DAYS?.trim() ?? '', 10)
  return {
    apiKey,
    appKey,
    site: env.DD_SITE?.trim() || 'datadoghq.com',
    indexes: indexes && indexes.length > 0 ? indexes : undefined,
    ...(Number.isFinite(retentionDays) && retentionDays > 0 ? { retentionDays } : {}),
  }
}

export function getServerConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const parsed = Number.parseInt(env.MCP_DATADOG_MAX_ROWS ?? '', 10)
  const maxRows = Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, HARD_MAX_ROWS) : 200
  return {
    exportDir: resolveExportDir(env),
    maxRows,
    timeZone: resolveTimeZone(env),
    sessionDir: resolveSessionDir(env),
    persistSessions: env.MCP_DATADOG_PERSIST_SESSIONS?.trim().toLowerCase() !== 'false',
  }
}

function resolveTimeZone(env: NodeJS.ProcessEnv): string {
  const fromEnv = env.MCP_DATADOG_TIMEZONE?.trim()
  if (!fromEnv) {
    return 'UTC'
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: fromEnv })
    return fromEnv
  } catch {
    // stdout is the MCP channel — warnings go to stderr.
    console.error(`mcp-datadog-logs: invalid MCP_DATADOG_TIMEZONE "${fromEnv}", falling back to UTC`)
    return 'UTC'
  }
}

function resolveSessionDir(env: NodeJS.ProcessEnv): string {
  const fromEnv = env.MCP_DATADOG_SESSION_DIR?.trim()
  if (fromEnv) {
    return fromEnv
  }
  const cacheHome = env.XDG_CACHE_HOME?.trim() || safeCacheHome()
  return join(cacheHome, 'mcp-datadog-logs', 'sessions')
}

function safeCacheHome(): string {
  try {
    return join(homedir(), '.cache')
  } catch {
    return tmpdir()
  }
}

function resolveExportDir(env: NodeJS.ProcessEnv): string {
  const fromEnv = env.MCP_DATADOG_EXPORT_DIR?.trim()
  if (fromEnv) {
    return fromEnv
  }
  const downloads = join(homedir(), 'Downloads')
  if (existsSync(downloads)) {
    return downloads
  }
  return process.cwd()
}
