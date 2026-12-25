# 组织模型（P1）

组织模型回答三个问题：谁在哪个组织单元、担任何种职务（一人可多岗，保留历史），
以及项目归属哪个单元。它同时为 PDP 提供**组织层授权**与**组织数据范围**。

组织归属**不替代项目成员制**：绑定项目只表示归属与统计，项目访问仍由
`project_members` 决定（见 [projects-and-integrations.md](projects-and-integrations.md)）。

## 1. 数据模型（迁移 `009-org.sql`）

| 表 | 作用 | 关键列 |
|---|---|---|
| `org_units` | 组织树 | `parent_id`、`kind`（`group`/`company`/`department`/`virtual`）、`path`、`depth`、`sort`、`status`（`active`/`archived`） |
| `user_org_memberships` | 任职（多岗） | `user_id`、`org_unit_id`、`title`、`role`（`member`/`manager`）、`is_primary`、`effective_from`、`effective_to` |
| `projects.org_unit_id` | 项目归属 | 可空；只能指向 `active` 单元，归档前必须解绑 |

- 树用**物化路径** `/1/4/9/` 维护；移动单元时在同一事务里用
  `path like oldPath || '%'` + `substr` 更新整棵子树。
- 迁移是纯增量的：旧库直接 `migrate` 即可，旧网关可在新表上继续运行。
- 同一父节点下活动单元不允许重名（`ifnull(parent_id,0), name` 唯一索引，
  仅约束 `status='active'`；归档单元不占名）。

## 2. 树规则

- **移动**：目标上级不能是自己或自己的后代（`parent_cycle`）；上级必须存在且未归档。
- **归档**：只有同时满足以下条件才允许，否则返回对应冲突码：
  - 没有活动子单元（`unit_has_children`）；
  - 没有未结束的任职，**未来生效的任职也算未结束**（`unit_has_members`）；
  - 没有绑定项目（`unit_has_projects`）。
- 归档只改状态：任职历史、项目解绑记录都保留，审计可追溯。
- 新建/编辑/移动/归档全部仅**全局管理员**可做（组织树本身所有登录用户可读）。

## 3. 任职语义

- **有效期**：`effective_from <= now and (effective_to is null or effective_to > now)`
  为「生效中」。API 接受 `YYYY-MM-DD`：开始日展开为 `T00:00:00.000Z`，结束日展开为
  `T23:59:59.999Z`；数据库中统一存 ISO-8601 UTC。
- **多岗**：同一用户可在多个单元任职；同一用户+同一单元的时间段不允许重叠
  （`membership_overlap`）。
- **主岗**：每人至多一个 `is_primary=1`。用户第一段任职自动成为主岗；显式设主岗会
  清掉其他主岗；结束主岗后，系统自动把最早生效的另一段活动任职升为主岗。
- **结束任职**：写 `effective_to = now`（保留历史行）。结束一段尚未生效的未来任职时
  同样写 `now`，语义是「从未生效」，否则会永久阻止单元归档。
- 停用用户不能新增任职（`user_disabled`）；结束日期早于生效日期返回
  `invalid_effective_range`。
- **角色**：`manager` 表示该单元的负责人；负责人权限沿树向下覆盖（见 §4）。
  只有全局管理员能授予/撤销 `manager`、调整主岗；负责人只能管理普通成员的任职。

## 4. 授权（PDP 组织层）

`authorize()` 在全局角色之后、项目角色之前增加组织层，资源为 `{ type: 'org', unitId }`：

| 主体 | 读单元详情（成员名单） | 管理单元 | 管理任职 |
|---|---|---|---|
| 全局管理员 | ✅ | ✅ | ✅（含 manager/主岗） |
| 单元或祖先单元的负责人 | ✅ | ❌ | ✅ 普通成员 |
| 单元或祖先单元的普通成员 | ✅ | ❌ | ❌ |
| 其他登录用户 | ❌（403） | ❌ | ❌ |

- 组织树 `/api/org/tree` 对所有登录用户开放，只含名称、类型与计数，不含成员名单。
- 祖先单元负责人可读/管理后代单元；子单元成员不能反推到祖先。
- 负责人不能修改自己的 manager 任职、不能改单元本身、不能把别人提为 manager，
  避免自我扩权与同僚互授。
- 所有写操作要求双提交 CSRF；失败返回稳定错误码（如 `name_taken`、`unit_cycle`、
  `membership_overlap`）。

## 5. 数据范围

`GET /api/me/audit?scope=org`：

- 负责人：本人事件 + 自己以 manager 身份管理的单元**子树内**成员的事件；
- 普通成员：仅本人事件（不因为同单元就互相可见）。

`projectScopePredicate('org')`：主体任一有效任职单元的**祖先或后代**单元所绑定的项目。
数据范围只用于列表/审计过滤；访问某个项目仍要过项目成员校验。

## 6. API

| 方法 | 路径 | 权限 | 说明 |
|---|---|---|---|
| GET | `/api/org/tree` | 登录 | 活动单元树（含成员/项目计数） |
| GET | `/api/me/org` | 登录 | 我的生效岗位（含根到单元的 `unitPath`） |
| GET | `/api/org/units/:id` | 成员/负责人/管理员 | 单元详情：成员名单、绑定项目、服务端计算的操作能力 |
| POST | `/api/org/units` | 管理员 | 新建单元（`parentId` 可空） |
| PATCH | `/api/org/units/:id` | 管理员 | 改名/类型/排序 |
| POST | `/api/org/units/:id/move` | 管理员 | 移动整棵子树 |
| POST | `/api/org/units/:id/archive` | 管理员 | 归档（带三类守卫） |
| GET | `/api/org/units/:id/member-candidates?q=` | 负责人/管理员 | 候选人搜索（不含已任职者，只返回最小字段） |
| POST | `/api/org/units/:id/members` | 负责人/管理员 | 新增任职 |
| PATCH | `/api/org/memberships/:id` | 负责人/管理员 | 改职务；manager/主岗仅管理员 |
| POST | `/api/org/memberships/:id/end` | 负责人/管理员 | 结束任职（保留历史） |

项目侧：`POST /api/projects` 与 `PATCH /api/projects/:id` 接受 `orgUnitId`
（`null` 解绑）；目标必须是活动单元，否则 `invalid_org_unit`。项目详情返回
`orgUnitId` / `orgUnitName`。

## 7. 审计事件

| kind | 触发 |
|---|---|
| `org.unit.create` | 新建单元 |
| `org.unit.update` | 改名/类型/排序 |
| `org.unit.move` | 移动子树（记录父节点前后值） |
| `org.unit.archive` | 归档 |
| `org.membership.assign` | 新增任职 |
| `org.membership.update` | 改职务/角色/主岗 |
| `org.membership.end` | 结束任职 |

detail 只记录单元 id、用户 id、角色、主岗与时间窗，不记录自由文本以外的敏感字段。

## 8. 管理台

「组织」页（`/org`，登录可见）：

- 左侧组织树（含类型与成员数）；
- 「我的岗位」卡片：`unitPath`、职务、角色、主岗；
- 右侧单元详情：成员表（职务、角色、主岗、有效期、状态）、添加成员（远程搜索候选人）、
  编辑/结束任职；管理员另有新建子单元、编辑、移动、归档，以及项目绑定/解绑。
- 项目详情页统计区展示「所属组织」。

## 9. 本期边界与下一增量

本期不做：组织成员 CSV 导入、SCIM/HR 系统同步、多组织（`orgs` 表 + `org_id` 隔离）、
单元合并、独立组织负责人仪表盘。当前模型假定单组织；跨组织隔离需要新增 `org_id`
并在所有查询上加租户条件。

组织数据 scope 不会放宽项目访问；若组织与项目成员长期不一致，应以项目成员制为准，
或后续评估「组织绑定项目自动授权」的显式开关。
