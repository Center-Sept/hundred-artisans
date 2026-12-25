# 授权与脱敏（PDP）

管理 API 的权限判断收敛为一个策略决策点（policy decision point，PDP）：
`apps/gateway/src/authz/policy.ts` 的 `authorize(lookups, subject, action, resource)`。
路由守卫只负责把结论翻译成 HTTP 状态码，不再各自维护判断逻辑。

## 1. 四层求值

| 层 | 数据来源 | 作用 |
|---|---|---|
| 全局角色 | `roles.kind = 'admin'`（每次请求读库，不缓存会话） | 管理员放行一切，数据范围 `all` |
| 组织 | `user_org_memberships` 的有效任职（见 [organization.md](organization.md)） | 成员可读；负责人可读/管理本单元与后代单元 |
| 项目角色 | `project_members.role`（`member` / `owner`） | `member` 可读；`owner` 可写、删除、管理成员与集成、导出 |
| 资源归属 | `self` 资源的 owner；审计事件的 actor | 本人只能操作自己的资源；审计允许本人读自己的事件（范围 `self`） |

求值顺序固定，且**只收紧不放宽**。拒绝原因区分 `not_member`（路由回 404，
避免枚举项目 id）与 `insufficient_role`（回 403）；匿名一律 401。

## 2. 动作与资源

```ts
type Action = 'read' | 'write' | 'delete' | 'manage' | 'export' | 'verify'
type Resource =
  | { type: 'global' }
  | { type: 'self'; ownerId: number }
  | { type: 'project'; projectId: number }
  | { type: 'org'; unitId: number }
  | { type: 'audit'; actorId: number | null }
```

- `requireAdmin`：`authorize(..., 'manage', { type: 'global' })`，`/api/admin/**`
  与 `/metrics` 的会话访问统一走这里。
- `project-auth.ts`：`requireProjectAccess` / `requireProjectOwnerOrAdmin` /
  `requireGlobalAdmin` 都委托同一个求值器；项目读=member、其余=owner。
- 审计：管理员在第一层放行；非管理员只能以 `read` 读取 `actorId === 自己` 的事件。
- 组织：`requireOrgAccess` 以 `{ type: 'org', unitId }` 求值——非成员 `not_member`（403），
  成员可 `read`，只有负责人（本级或祖先单元）可 `manage`。成员名单只对成员/负责人/管理员可见。

授权矩阵用例在 `apps/gateway/test/authz-policy.spec.ts`（37 条，覆盖匿名/管理员/
成员/owner/陌生人 × 六种动作 × 四类资源）。

## 3. 数据范围（SQL 谓词）

`apps/gateway/src/authz/data-scope.ts` 把范围落成绑定参数的 WHERE 片段：

| 范围 | 审计事件 | 项目列表 |
|---|---|---|
| `all` | 不加条件 | 不加条件 |
| `self` | `actor_id = 当前用户` | 恒假（项目没有「本人」语义） |
| `project` | 同项目成员产生的事件 | `p.id in (select project_id from project_members where user_id = ?)` |
| `org` | 本人 + 自己管理的单元子树内成员（负责人） | 本人有效任职单元的上、下级单元绑定的项目 |

- `ProjectStore.listFor` 的非管理员分支使用 `project` 谓词（原本就是成员过滤，
  现在由共享模块生成，并有单测锁定）。
- 新增 `GET /api/me/audit`：任何登录用户读取**自己的**审计事件（`self` 范围），
  分页参数 `limit`（默认 50，上限 200）与 `offset`。返回结构与全局审计列表一致，
  详情已脱敏；`?scope=org` 时按上表组织范围过滤（普通成员仍只看自己）。
- `org` 谓词只用于列表/审计过滤，不放宽任何项目访问；没有有效任职时自然得到零行。

## 4. 统一敏感字段与脱敏

`packages/shared/src/masking.ts` 是网关与管理台共用的唯一清单：

| 类别 | 规则 | 处理 |
|---|---|---|
| 凭据类 | `password` / `pwd` / `api_key` / `private_key` / `secret` / `token` / `cookie` / `hash` / `authorization` / `credential` / `salt` / `session` / `otp` / `csrf` / `signature` / `bearer` / `jwt` / `auth` | 整条键丢弃 |
| 个人信息类 | `email` / `phone` / `mobile` / `employee_no|id` / `staff_no|id` / `job_number` / `id_card` / 身份证 / 手机号 / 邮箱 / 工号 | 键保留，值打码 |

打码规则（均幂等）：

- 邮箱：保留首字符与域名，`alice@example.com` → `a***@example.com`；
- 手机号：仅保留数字，前 3 + `****` + 后 4；
- 工号/证件号：保留末尾 2 位，`EMP-0012` → `***12`；
- 普通字符串里内嵌的 `Authorization:` / `Bearer` / 带口令的 URL / userinfo 整体替换为 `***`。

应用位置：

1. **审计写入**：`sanitizeDetail` 对 detail 与 before/after 快照执行
   （凭据丢弃、PII 打码、深度 8、32KB 预算）。
2. **审计读取**：`parseDetail` / `parseSnapshot` 再跑一次 `maskDeep`，覆盖规则
   上线前的历史行；幂等所以不会二次污染。
3. **管理台 CSV**：`audit-csv.ts` 导出前对 detail 再跑 `maskDeep`，即使服务端
   返回了历史未脱敏数据，导出文件里也只有打码值。
4. 页面直接渲染 API 返回值，因此表格与 CSV、API 三者一致。

当前用户模型只有 `username` / `display_name`，没有邮箱/手机号字段；个人信息
规则先覆盖审计 detail、导出与后续组织同步字段（邮箱/手机号/工号），字段接入
时无需再改序列化层。

## 5. 验证

- `apps/gateway/test/authz-policy.spec.ts`：37 条授权矩阵。
- `apps/gateway/test/authz-data-scope.spec.ts`：范围谓词与审计列表过滤
  （self / project / org / all）、项目列表成员过滤。
- `apps/gateway/test/masking.spec.ts`：脱敏函数、幂等、嵌套与内嵌凭据。
- `apps/gateway/test/me-audit.spec.ts`：`/api/me/audit` 只返回本人事件、
  PII 打码、匿名 401、管理员同样只看自己。
- `apps/admin-ui/test/audit-csv.spec.ts`：CSV 与 API 使用同一脱敏规则。

## 6. 边界

- 组织模型与部门数据范围属于 P1；本版本 `org` 范围恒为空。
- ABAC（部门/时间/风险等级）属 P2，本版本未实现；`authorize()` 的接口保持不变。
- 管理台的按钮隐藏只是表现层，权限一律以网关求值为准。
- 审计写入的凭据键匹配包含 `auth` 子串（如 `authorName` 也会被丢弃）；这是沿用
  审计 2.0 的保守策略，宁可少记，不冒险落凭据。
