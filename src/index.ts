import { AgyProvider } from './agent/providers/agy'
import { AgentRegistry } from './agent/registry'
import { loadConfig } from './config'
import { FeishuBridgeClient } from './feishu/client'
import { MessageRouter } from './router'
import { SessionStore } from './session/store'
import { acquireSingleInstanceLock } from './utils/lock'
import { logger } from './utils/logger'

function main(): void {
  const config = loadConfig()
  const releaseLock = acquireSingleInstanceLock(config.lockFilePath)
  const store = new SessionStore(config.dbPath)

  const registry = new AgentRegistry()
  registry.register(
    new AgyProvider({
      bin: config.agyBin,
      sandbox: config.agySandbox,
      executeMode: config.agyExecuteMode,
      skipPermissions: config.agySkipPermissions,
    })
  )

  if (!registry.has(config.defaultProvider)) {
    throw new Error(
      `DEFAULT_PROVIDER="${config.defaultProvider}" 未注册，当前可用: ${registry.listNames().join(', ')}`
    )
  }

  const feishu = new FeishuBridgeClient({
    appId: config.feishuAppId,
    appSecret: config.feishuAppSecret,
  })

  const router = new MessageRouter({
    config,
    store,
    registry,
    feishu,
  })

  const shutdown = (signal: string) => {
    logger.info(`[Bridge] 收到 ${signal}，正在安全关闭...`)
    router.abortAll()
    store.close()
    releaseLock()
    process.exit(0)
  }

  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))

  logger.info(
    `[Bridge] 启动成功 | 默认引擎=${config.defaultProvider} | 默认项目=${config.projectsConfig.defaultProjectKey} | 模式=${config.defaultMode} | 白名单人数=${config.allowedOpenIds.size}`
  )
  feishu.start((msg) => router.handleMessage(msg))
}

main()
