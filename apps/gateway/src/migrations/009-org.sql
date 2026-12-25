-- 009：组织模型（P1）。
--
-- org_units：组织单元树（集团 / 公司 / 部门 / 虚拟组）。path 是物化路径
-- `/<id>/`（根为 `/<id>/`，子单元为 `/<父路径><id>/`），移动子树时一次
-- 前缀更新即可让数据范围即时生效，不需要递归查询。
-- user_org_memberships：任职记录。一人可多岗（多行），is_primary 标记主岗；
-- effective_from/to 保留历史，结束任职只写 effective_to、不删行。
-- projects.org_unit_id：项目可绑定组织单元（可空），用于归属与组织范围统计；
-- 不改变项目成员制的访问控制。
--
-- 纯增量迁移：旧版网关可继续在新增表/列之上运行。

create table org_units (
  id integer primary key autoincrement,
  parent_id integer references org_units(id) on delete restrict,
  name text not null,
  kind text not null default 'department' check (kind in ('group','company','department','virtual')),
  path text not null,
  depth integer not null default 0,
  sort integer not null default 0,
  status text not null default 'active' check (status in ('active','archived')),
  created_at text not null,
  updated_at text not null
);

-- 同一父单元下活动单元不能重名；归档后名称可以被复用。
create unique index org_units_sibling_name_uq
  on org_units (ifnull(parent_id, 0), name)
  where status = 'active';
create index org_units_parent_idx on org_units (parent_id, sort, id);
create index org_units_path_idx on org_units (path);

create table user_org_memberships (
  id integer primary key autoincrement,
  user_id integer not null references users(id) on delete cascade,
  org_unit_id integer not null references org_units(id) on delete restrict,
  title text not null default '',
  role text not null default 'member' check (role in ('member','manager')),
  is_primary integer not null default 0 check (is_primary in (0,1)),
  effective_from text not null,
  effective_to text,
  created_at text not null,
  updated_at text not null
);
create index user_org_memberships_user_idx on user_org_memberships (user_id);
create index user_org_memberships_unit_idx on user_org_memberships (org_unit_id);
create index user_org_memberships_window_idx
  on user_org_memberships (user_id, effective_from, effective_to);

alter table projects add column org_unit_id integer references org_units(id) on delete set null;
create index projects_org_unit_idx on projects (org_unit_id);
