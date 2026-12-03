import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

export type ExecutionMode = 'plan' | 'execute'
export type AgyExecuteMode = 'accept-edits' | 'auto'

export type ProjectEntry = {
  key: string
  path: string
  description: string
}

export type ProjectsConfig = {
  defaultProjectKey: string
  projects: Map<string, ProjectEntry>
}

export type AppConfig = {
  feishuAppId: string
  feishuAppSecret: string
  allowedOpenIds: Set<string>
  defaultProvider: string
  defaultMode: ExecutionMode
  agySandbox: boolean
  agyExecuteMode: AgyExecuteMode
  agySkipPermissions: boolean
  agyBin: string
  agentTimeoutMs: number
  messageMaxAgeMs: number
  dbPath: string
  projectsConfigPath: string
  lockFilePath: string
  projectsConfig: ProjectsConfig
}

function parseBoolean(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === '') return fallback
  return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase())
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback
  const parsed = Number.parseInt(value, 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

function parseMode(value: string | undefined): ExecutionMode {
  return value?.trim().toLowerCase() === 'execute' ? 'execute' : 'plan'
}

function parseAgyExecuteMode(value: string | undefined): AgyExecuteMode {
  return value?.trim().toLowerCase() === 'accept-edits' ? 'accept-edits' : 'auto'
}

export function loadProjectsConfig(filePath: string): ProjectsConfig {
  const absPath = resolve(filePath)
  if (!existsSync(absPath)) {
    throw new Error(
      `未找到项目白名单配置: ${absPath}。请先复制 projects.example.json 为 projects.json 并配置允许操作的本地项目目录。`
    )
  }

  const raw = JSON.parse(readFileSync(absPath, 'utf-8')) as {
    default?: string
    projects?: Record<string, { path: string; description?: string }>
  }

  const projects = new Map<string, ProjectEntry>()
  const entries = raw.projects ?? {}

  for (const [key, item] of Object.entries(entries)) {
    if (!item?.path) {
      throw new Error(`projects.json 中项目 "${key}" 缺少 path 字段`)
    }
    const resolvedPath = resolve(item.path)
    projects.set(key, {
      key,
      path: resolvedPath,
      description: item.description?.trim() || '',
    })
  }

  if (projects.size === 0) {
    throw new Error(`projects.json 中至少需要配置一个项目目录`)
  }

  const defaultKey =
    raw.default && projects.has(raw.default) ? raw.default : Array.from(projects.keys())[0]!
  return {
    defaultProjectKey: defaultKey,
    projects,
  }
}

export function loadConfig(): AppConfig {
  const feishuAppId = process.env.FEISHU_APP_ID?.trim() ?? ''
  const feishuAppSecret = process.env.FEISHU_APP_SECRET?.trim() ?? ''

  if (!feishuAppId || !feishuAppSecret) {
    throw new Error(
      '缺少环境变量 FEISHU_APP_ID 或 FEISHU_APP_SECRET，请先复制 .env.example 为 .env 并填入飞书应用凭证。'
    )
  }

  const allowedOpenIds = new Set(
    (process.env.ALLOWED_OPEN_IDS ?? '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean)
  )

  const projectsConfigPath = process.env.PROJECTS_CONFIG_PATH?.trim() || './projects.json'
  const projectsConfig = loadProjectsConfig(projectsConfigPath)

  return {
    feishuAppId,
    feishuAppSecret,
    allowedOpenIds,
    defaultProvider: process.env.DEFAULT_PROVIDER?.trim() || 'agy',
    defaultMode: parseMode(process.env.DEFAULT_MODE),
    agySandbox: parseBoolean(process.env.AGY_SANDBOX, true),
    agyExecuteMode: parseAgyExecuteMode(process.env.AGY_EXECUTE_MODE),
    agySkipPermissions: parseBoolean(process.env.AGY_SKIP_PERMISSIONS, false),
    agyBin: process.env.AGY_BIN?.trim() || 'agy',
    agentTimeoutMs: parsePositiveInt(process.env.AGENT_TIMEOUT_MS, 600_000),
    messageMaxAgeMs: parsePositiveInt(process.env.MESSAGE_MAX_AGE_MS, 300_000),
    dbPath: resolve(process.env.DB_PATH?.trim() || './data/bridge.sqlite'),
    projectsConfigPath: resolve(projectsConfigPath),
    lockFilePath: resolve(process.env.LOCK_FILE_PATH?.trim() || './data/bridge.lock'),
    projectsConfig,
  }
}
