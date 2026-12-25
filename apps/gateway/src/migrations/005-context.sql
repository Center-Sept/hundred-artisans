-- 005：分层上下文笔记（system / role / project / user）。
--
-- 笔记是「受管的起始上下文」：网关按用户合成后注入租户 ~/.agents/AGENTS.md 的
-- 托管块，让反复出现的工具误用、工作区路径、安全边界在会话开始前就进入模型。
-- 本文件是纯增量迁移，旧版网关可以继续在新增表之上运行。
--
-- 时间戳统一 ISO 8601 UTC（与 JS Date#toISOString 一致）；seed 行沿用 004 的
-- strftime('%Y-%m-%dT%H:%M:%fZ','now') 写法。
--
-- 作用域与 scope_id：
--   system  → scope_id = 0
--   role    → roles.id
--   project → projects.id
--   user    → users.id
-- 不设跨表外键：删除角色/项目/用户时由应用层归档对应笔记，悬空 scope 由 lint 报孤儿。

create table context_notes (
  id integer primary key autoincrement,
  scope text not null check (scope in ('system','role','project','user')),
  scope_id integer not null default 0,
  slug text not null,
  title text not null,
  body text not null default '',
  status text not null default 'active' check (status in ('active','archived')),
  source text not null default 'manual' check (source in ('manual','nightly','seed')),
  version integer not null default 1,
  created_at text not null,
  updated_at text not null,
  unique (scope, scope_id, slug)
);
create index context_notes_scope_idx on context_notes(scope, scope_id);

-- 每次更新把上一版存进来；回滚 = 以旧内容写一个新版本。
create table context_note_revisions (
  id integer primary key autoincrement,
  note_id integer not null references context_notes(id) on delete cascade,
  version integer not null,
  title text not null,
  body text not null,
  source text not null,
  created_at text not null
);
create index context_note_revisions_note_idx on context_note_revisions(note_id, version);

-- 夜间任务对 user/project 层只能生成提议，由本人/项目负责人确认后才写入。
create table context_proposals (
  id integer primary key autoincrement,
  scope text not null check (scope in ('user','project')),
  scope_id integer not null,
  slug text not null,
  title text not null,
  body text not null,
  rationale text not null default '',
  evidence_json text not null default '{}',
  status text not null default 'pending' check (status in ('pending','applied','rejected')),
  created_by text not null default 'nightly',
  created_at text not null,
  reviewed_by integer references users(id) on delete set null,
  reviewed_at text
);
create index context_proposals_scope_idx on context_proposals(scope, scope_id, status);

-- 首日基线：三条系统笔记。夜间任务可以把它们当作人工基线做增量，
-- 但 system/safety 只允许人工修改（CLI/夜间任务强制拒绝）。
insert into context_notes (scope, scope_id, slug, title, body, status, source, version, created_at, updated_at)
values (
  'system',
  0,
  'workspace',
  '工作区布局与入口',
  '## 工作区布局
- 工作区根目录是 `~/workspace/enterprise`（不是 `/home/artisan/enterprise`），各子项目是独立的 git 仓库；
  顶层没有 `.git`，git 操作先 `cd` 进具体子项目。
- 首次使用或角色变更后，运行 `~/workspace/enterprise/scripts/deploy/enterprise-workspace-init`
  按角色浅克隆需要的仓库；已存在的仓库不要重复克隆。
- 部署、日志、工单、数据库只读查询的脚本都在 `~/workspace/enterprise/scripts/deploy/`，
  不要凭记忆猜其它路径。
- 需要仓库/项目清单时先查工作区里的说明文件；找不到就运行 `enterprise-workspace-init --list`，
  不要 glob 猜测不存在的目录。',
  'active',
  'seed',
  1,
  strftime('%Y-%m-%dT%H:%M:%fZ','now'),
  strftime('%Y-%m-%dT%H:%M:%fZ','now')
);

insert into context_notes (scope, scope_id, slug, title, body, status, source, version, created_at, updated_at)
values (
  'system',
  0,
  'tool-contracts',
  '工具契约与常见误用',
  '## 工具契约
- `enterprise-ops logs <group>`：第一个参数必须是子命令 `logs`，然后才是日志组名。
  直接写组名会被当作未知子命令；报错提示里会给出正确写法。
- 数据库只读查询需要团队只读口令，由部署时以 `DBQ_PASS` 注入。报「缺 DBQ_PASS」说明
  当前环境没有配置，不要向用户索要个人口令，也不要尝试用其它账号绕过。
- Nacos 查询先用 `enterprise_nacos_list` 列出 dataId / group / tenant，再按结果查询；
  404 通常说明参数猜错或该配置不存在，先列后查，不要连续猜。
- 沙箱默认 `workspace-write`；写文件时按提示批准。升级到 `danger-full-access`
  需要用户明确同意，不要自行申请。
- 工具报错先读错误文案里的下一步指引，不要重复同样的调用。',
  'active',
  'seed',
  1,
  strftime('%Y-%m-%dT%H:%M:%fZ','now'),
  strftime('%Y-%m-%dT%H:%M:%fZ','now')
);

insert into context_notes (scope, scope_id, slug, title, body, status, source, version, created_at, updated_at)
values (
  'system',
  0,
  'safety',
  '安全与授权边界（人工维护）',
  '## 安全与授权边界
- 不打印、不提交、不写入任何密钥、token、口令；不读取与本任务无关的密钥。
- 花钱、对外发布、联系客户、合并分支、修改全局或线上配置，必须先得到用户明确授权。
- `git add` 必须点名文件，禁用 `-A` / `.`；不 force push，不改写共享分支历史。
- 生产环境只读：库、Redis、Nacos、网关的任何写操作一律先停下询问。
- 对话内容与用户数据不外发；引用对话只保留必要的最小片段。
- 本笔记只允许人工修改，任何自动化任务不得改写。',
  'active',
  'seed',
  1,
  strftime('%Y-%m-%dT%H:%M:%fZ','now'),
  strftime('%Y-%m-%dT%H:%M:%fZ','now')
);
