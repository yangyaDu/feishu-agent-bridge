import type { AgentProvider } from './types'

export class AgentRegistry {
  private readonly providers = new Map<string, AgentProvider>()

  register(provider: AgentProvider): void {
    this.providers.set(provider.name, provider)
  }

  get(name: string): AgentProvider {
    const provider = this.providers.get(name)
    if (!provider) {
      const available = this.listNames().join(', ')
      throw new Error(`未找到 Agent Provider "${name}"，当前可用: ${available || '无'}`)
    }
    return provider
  }

  has(name: string): boolean {
    return this.providers.has(name)
  }

  listNames(): string[] {
    return Array.from(this.providers.keys())
  }
}
