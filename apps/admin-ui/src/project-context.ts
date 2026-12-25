/**
 * 最近访问的项目按 userId 分开保存，换账号不会看到上一个人的项目。
 * 它只影响项目切换器的排序/高亮，不参与任何授权判断。
 */

const RECENT_PREFIX = 'hundred-artisans.recent-project.'

function storage(): Storage | null {
  try {
    return window.localStorage
  } catch {
    return null
  }
}

export function rememberProject(userId: number, projectId: number): void {
  try {
    storage()?.setItem(`${RECENT_PREFIX}${userId}`, String(projectId))
  } catch {
    // 隐私模式或存储被禁用时静默降级。
  }
}

export function recentProjectId(userId: number): number | null {
  try {
    const raw = storage()?.getItem(`${RECENT_PREFIX}${userId}`)
    if (raw === undefined || raw === null || !/^[1-9]\d{0,9}$/.test(raw)) return null
    return Number(raw)
  } catch {
    return null
  }
}
