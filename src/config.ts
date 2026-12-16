import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { logger } from './utils/logger'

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
  agySkipPermissions: boolean
  agentTimeoutMs: number
  messageMaxAgeMs: number
  dbPath: string
  lockFilePath: string
  projectsConfig: ProjectsConfig
}

const DEFAULT_DB_PATH = './data/bridge.sqlite'
const DEFAULT_LOCK_FILE_PATH = './data/bridge.lock'
export const DEFAULT_PROJECTS_CONFIG_PATH = './projects.json'
const DEFAULT_AGENT_TIMEOUT_MS = 600_000
const DEFAULT_MESSAGE_MAX_AGE_MS = 300_000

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

export function reloadProjectsConfig(
  config: AppConfig,
  filePath: string = DEFAULT_PROJECTS_CONFIG_PATH
): boolean {
  try {
    config.projectsConfig = loadProjectsConfig(filePath)
    return true
  } catch (err) {
    logger.warn('[Config] 重载 projects.json 失败，保留当前配置', { err })
    return false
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

  return {
    feishuAppId,
    feishuAppSecret,
    allowedOpenIds,
    defaultProvider: 'agy',
    defaultMode: 'plan',
    agySandbox: true,
    agySkipPermissions: false,
    agentTimeoutMs: DEFAULT_AGENT_TIMEOUT_MS,
    messageMaxAgeMs: DEFAULT_MESSAGE_MAX_AGE_MS,
    dbPath: resolve(DEFAULT_DB_PATH),
    lockFilePath: resolve(DEFAULT_LOCK_FILE_PATH),
    projectsConfig: loadProjectsConfig(DEFAULT_PROJECTS_CONFIG_PATH),
  }
}
