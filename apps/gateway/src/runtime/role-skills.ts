import type { Database } from 'better-sqlite3'
import { resolveCapabilities } from '@hundred-artisans/shared'
import { RoleStore } from '../roles/store.js'
import type { SkillResolution } from './types.js'

/**
 * 用户角色允许的 skill 列表：用户 → role_id → 全部角色 → 继承解析 → 排序去重。
 *
 * 未知用户是「解析成功但没有 skill」（`ok: true`）。角色树损坏（缺父、环、角色
 * 不存在）或 DB 错误返回 `ok: false`，只写一条固定文案的告警——调用方必须据此
 * 跳过按 skill 指纹重建容器，也不能新建容器；不打印任何用户/角色数据或异常详情。
 */
export function resolveSkillsForUser(db: Database, userId: number): SkillResolution {
  try {
    const row = db.prepare('select role_id from users where id = ?').get(userId) as
      | { role_id: number }
      | undefined
    if (row === undefined) return { ok: true, skills: [] }
    const roles = new RoleStore(db).list()
    const capabilities = resolveCapabilities(roles, row.role_id)
    const skills = [...new Set(capabilities.skills ?? [])].sort()
    // 角色名供租户容器做按角色的工作区初始化（HA_ROLE_NAME）。
    // capabilities/roleId 供服务层生成 dsh 角色 patch（能力字段未定义时不生成）。
    const roleName = roles.find((role) => role.id === row.role_id)?.name
    return {
      ok: true,
      skills,
      capabilities,
      roleId: row.role_id,
      ...(roleName === undefined ? {} : { roleName }),
    }
  } catch {
    process.stderr.write(
      'gateway: role resolution failed; tenant skills disabled (role_resolve_error)\n',
    )
    return { ok: false, skills: [] }
  }
}
