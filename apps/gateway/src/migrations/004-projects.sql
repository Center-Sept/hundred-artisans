-- 004：多项目 + 项目级集成配置。
--
-- 项目只是“用户分组 + 非敏感集成配置”的管理面：不改 tenant_state、users、
-- roles、user_secrets，也不改变每个用户只有一个 workspace 的运行时模型。
-- 本文件是纯增量迁移，旧版网关可以继续在新增表之上运行。
--
-- 时间戳统一 ISO 8601 UTC（与 JS Date#toISOString 一致），不使用 datetime('now')
-- 的空格格式。

create table projects (
  id integer primary key autoincrement,
  name text not null unique,
  description text not null default '',
  is_system integer not null default 0 check (is_system in (0,1)),
  created_by integer references users(id) on delete set null,
  created_at text not null,
  updated_at text not null
);

create table project_members (
  project_id integer not null references projects(id) on delete cascade,
  user_id integer not null references users(id) on delete cascade,
  role text not null check (role in ('owner','member')),
  created_at text not null,
  primary key (project_id, user_id)
);
create index project_members_user_idx on project_members(user_id);

-- system_key 不做 DB CHECK：固定 7 个系统由应用层 registry 校验，后续扩系统
-- 不需要重建表。
create table project_integrations (
  project_id integer not null references projects(id) on delete cascade,
  system_key text not null,
  enabled integer not null default 0 check (enabled in (0,1)),
  config_json text not null default '{}',
  updated_by integer references users(id) on delete set null,
  updated_at text not null,
  primary key (project_id, system_key)
);

-- 默认项目：迁移时纳入全部既有用户；之后的建号流程也会自动加入。
insert into projects (name, description, is_system, created_by, created_at, updated_at)
values (
  '默认项目',
  '系统默认项目：迁移时纳入全部既有用户，新用户自动加入',
  1,
  null,
  strftime('%Y-%m-%dT%H:%M:%fZ','now'),
  strftime('%Y-%m-%dT%H:%M:%fZ','now')
);

-- admin 成为默认项目 owner，其他用户为 member。角色树为空的全新库不会插入成员，
-- 之后 bootstrap-admin 会在同一事务内把首个管理员加为 owner。
insert into project_members (project_id, user_id, role, created_at)
select
  p.id,
  u.id,
  case when r.kind = 'admin' then 'owner' else 'member' end,
  strftime('%Y-%m-%dT%H:%M:%fZ','now')
from users u
join roles r on r.id = u.role_id
join projects p on p.is_system = 1;
