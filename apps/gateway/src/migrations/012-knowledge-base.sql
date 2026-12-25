-- 012-knowledge-base.sql
-- 人读公共知识库：分类、文章、版本历史。
--
-- FTS5 trigram 索引（kb_articles_fts）不写进迁移：它依赖 SQLite 编译期
-- 能力，缺失时迁移失败会让网关无法启动。索引由 KbStore 启动时按可用性
-- 创建并自动重建；不可用时搜索降级为 LIKE（docs/runtime/knowledge-base.md）。
--
-- 文章按四级可见范围组织，每篇恰好属于其中一个归属键：
--   tenant  所有登录用户可读，全局管理员维护          —— 三个归属键都为 null
--   project 项目成员可读，项目 owner/admin 维护        —— project_id
--   group   组织单元成员可读，单元 manager 维护        —— org_unit_id
--   user    仅本人（与全局管理员）可见，本人维护        —— owner_user_id
-- 归属列各自 on delete cascade：项目/组织单元/用户删除时文章随之删除；
-- org_units 与 users 均在 001/009 已有迁移里先建。
--
-- import_source + import_path 是导入器的幂等键，手工文章两者为 null
-- （SQLite 唯一约束允许多个 NULL）。

create table kb_categories (
  id integer primary key autoincrement,
  slug text not null unique,
  name text not null,
  description text not null default '',
  sort_order integer not null default 0,
  created_at text not null,
  updated_at text not null
);

create table kb_articles (
  id integer primary key autoincrement,
  category_id integer references kb_categories(id) on delete set null,
  title text not null,
  summary text not null default '',
  body text not null default '',
  tags_json text not null default '[]',
  scope text not null check (scope in ('tenant', 'project', 'group', 'user')),
  project_id integer references projects(id) on delete cascade,
  org_unit_id integer references org_units(id) on delete cascade,
  owner_user_id integer references users(id) on delete cascade,
  status text not null default 'draft' check (status in ('draft', 'published', 'archived')),
  version integer not null default 1,
  import_source text,
  import_path text,
  content_hash text,
  created_by integer references users(id) on delete set null,
  updated_by integer references users(id) on delete set null,
  created_at text not null,
  updated_at text not null,
  published_at text,
  check (
    (scope = 'tenant' and project_id is null and org_unit_id is null and owner_user_id is null) or
    (scope = 'project' and project_id is not null and org_unit_id is null and owner_user_id is null) or
    (scope = 'group' and project_id is null and org_unit_id is not null and owner_user_id is null) or
    (scope = 'user' and project_id is null and org_unit_id is null and owner_user_id is not null)
  ),
  unique (import_source, import_path)
);
create index kb_articles_scope_idx on kb_articles(scope, status);
create index kb_articles_project_idx on kb_articles(project_id, status);
create index kb_articles_org_unit_idx on kb_articles(org_unit_id, status);
create index kb_articles_owner_idx on kb_articles(owner_user_id, status);
create index kb_articles_category_idx on kb_articles(category_id);

create table kb_article_revisions (
  id integer primary key autoincrement,
  article_id integer not null references kb_articles(id) on delete cascade,
  version integer not null,
  title text not null,
  summary text not null,
  body text not null,
  tags_json text not null,
  status text not null,
  changed_by integer references users(id) on delete set null,
  created_at text not null
);
create index kb_article_revisions_article_idx on kb_article_revisions(article_id, version);

-- 预置几个通用分类，避免首屏是一张没有导航结构的空页；管理员可改可删（归档文章
-- 的分类按 on delete set null 自动脱钩）。
insert into kb_categories (slug, name, description, sort_order, created_at, updated_at)
values
  ('general', '通用资料', '团队通用资料与约定', 10, '2026-12-10T00:00:00.000Z', '2026-12-10T00:00:00.000Z'),
  ('guides', '操作指南', '环境、工具与流程操作说明', 20, '2026-12-10T00:00:00.000Z', '2026-12-10T00:00:00.000Z'),
  ('troubleshooting', '故障排查', '常见问题与排障记录', 30, '2026-12-10T00:00:00.000Z', '2026-12-10T00:00:00.000Z');
