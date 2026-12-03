import { loadConfig } from './config'
import { AgentRegistry } from './agent/registry'
import { AgyProvider } from './agent/providers/agy'
import { FeishuBridgeClient } from './feishu/client'
import { MessageRouter } from './router'
import { SessionStore } from './session/store'
import { acquireSingleInstanceLock } from './utils/lock'

function main(): void {
  const config = loadConfig()
  const releaseLock = acquireSingleInstanceLock(config.lockFilePath)
  const store = new SessionStore(config.dbPath)

  const registry = new AgentRegistry()
  registry.register(
    new AgyProvider({
      bin: config.agyBin,
      sandbox: config.agySandbox,
    })
  )

  if (!registry.has(config.defaultProvider)) {
    throw new Error(
      `DEFAULT_PROVIDER="${config.defaultProvider}" 未注册，当前可用: ${registry.listNames().join(', ')}`
    )
  }

  const routerHolder: { current?: MessageRouter } = {}
  const feishu = new FeishuBridgeClient({
    appId: config.feishuAppId,
    appSecret: config.feishuAppSecret,
    onMessage: (msg) => {
      if (!routerHolder.current) {
        throw new Error('MessageRouter 尚未初始化完成')
      }
      return routerHolder.current.handleMessage(msg)
    },
  })

  const router = new MessageRouter({
    config,
    store,
    registry,
    feishu,
  })
  routerHolder.current = router

  const shutdown = (signal: string) => {
    console.log(`\n[Bridge] 收到 ${signal}，正在安全关闭...`)
    router.abortAll()
    store.close()
    releaseLock()
    process.exit(0)
  }

  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))

  console.log(
    `[Bridge] 启动成功 | 默认引擎=${config.defaultProvider} | 默认项目=${config.projectsConfig.defaultProjectKey} | 模式=${config.defaultMode} | 白名单人数=${config.allowedOpenIds.size}`
  )
  feishu.start()
}

main()
