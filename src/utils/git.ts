import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const GIT_TIMEOUT_MS = 2_000

export type GitWorkspaceSummary = {
  branch: string
  statusLines: string[]
  diffStat: string
}

async function runGit(cwd: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: 256 * 1024,
    })
    return stdout.trimEnd()
  } catch {
    return null
  }
}

/**
 * 仅读取指定目录的当前 Git 分支名；非 Git 目录时返回 null。
 */
export async function getGitBranch(cwd: string): Promise<string | null> {
  const branch =
    (await runGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'])) ??
    (await runGit(cwd, ['symbolic-ref', '--short', 'HEAD']))
  if (branch === null) return null
  return branch || 'HEAD'
}

/**
 * 读取指定目录的 Git 分支与未提交变更摘要；非 Git 目录时返回 null。
 */
export async function getGitWorkspaceSummary(cwd: string): Promise<GitWorkspaceSummary | null> {
  const branch = await getGitBranch(cwd)
  if (branch === null) return null

  const [statusRaw, diffStatRaw] = await Promise.all([
    runGit(cwd, ['status', '--short']),
    runGit(cwd, ['diff', '--stat']),
  ])

  const statusLines = (statusRaw ?? '')
    .split('\n')
    .map((line) => line.trimEnd())
    .filter(Boolean)

  return {
    branch,
    statusLines,
    diffStat: diffStatRaw ?? '',
  }
}

export function formatGitChangeBlock(summary: GitWorkspaceSummary | null): string {
  if (!summary) return ''
  if (summary.statusLines.length === 0) {
    return `📂 **工作区状态**（分支 \`${summary.branch}\`）：无未提交修改`
  }

  const maxLines = 15
  const visible = summary.statusLines.slice(0, maxLines)
  const extraCount = summary.statusLines.length - visible.length
  const statusBlock = [
    ...visible,
    ...(extraCount > 0 ? [`... 另有 ${extraCount} 项变更`] : []),
  ].join('\n')

  const parts = [
    `📝 **工作区修改情况**（分支 \`${summary.branch}\`，共 ${summary.statusLines.length} 项）：`,
    `\`\`\`\n${statusBlock}\n\`\`\``,
  ]

  if (summary.diffStat) {
    parts.push(`\`\`\`\n${summary.diffStat}\n\`\`\``)
  }

  return parts.join('\n')
}
