import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * 获取单实例进程锁，防止同一台 Mac 启动多个 Bridge 实例导致飞书长连接消息分流。
 */
export function acquireSingleInstanceLock(lockFilePath: string): () => void {
  mkdirSync(dirname(lockFilePath), { recursive: true })

  if (existsSync(lockFilePath)) {
    const rawPid = readFileSync(lockFilePath, 'utf-8').trim()
    const existingPid = Number.parseInt(rawPid, 10)
    if (isProcessAlive(existingPid) && existingPid !== process.pid) {
      throw new Error(
        `检测到已有 Bridge 实例正在运行 (PID=${existingPid})。飞书长连接为集群模式，请勿重复启动；如需重启请先停止旧进程。`
      )
    }
  }

  writeFileSync(lockFilePath, `${process.pid}\n`, 'utf-8')

  let released = false
  return () => {
    if (released) return
    released = true
    try {
      if (existsSync(lockFilePath)) {
        const currentPid = Number.parseInt(readFileSync(lockFilePath, 'utf-8').trim(), 10)
        if (currentPid === process.pid) {
          unlinkSync(lockFilePath)
        }
      }
    } catch {
      // 忽略清理锁文件时的非致命异常
    }
  }
}
