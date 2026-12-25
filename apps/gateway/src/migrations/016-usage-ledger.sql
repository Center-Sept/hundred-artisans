-- 016：用量账本（P1 v1，网关口径）。
--
-- usage_http_minute：按分钟预聚合的 HTTP 用量。手机号/Key 等维度用 0 哨兵而不是
-- NULL：NULL 在 SQLite 的唯一约束/主键里互不相等，用 NULL 会让同一匿名的每一行都
-- 变成新行，聚合彻底失效。写路径是批量 upsert（on conflict do update 累加）。
--
-- tenant_sessions：租户容器的运行区间。网关只能观测「ensure/stop/restart/remove
-- 何时发生」，容器自愈或网关停机期间的变化不在账本内，文档按网关口径说明。
-- username 是快照：用户被删除后历史用量仍可读。不设外键：历史用量独立于账号生命周期。
-- 部分唯一索引保证同一用户最多一个未结束区间（ended_at is null）。
--
-- 启动对账需要按用户找最近一次 tenant.start/tenant.restart 审计时间，
-- 因此给审计表补一个只覆盖这两类 kind 的部分索引。
--
-- 纯增量迁移：旧版网关可在新增表/索引之上继续运行。

create table usage_http_minute (
  bucket_minute integer not null,
  user_id integer not null default 0,
  api_key_id integer not null default 0,
  route_class text not null,
  status_class text not null check (status_class in ('2xx','3xx','4xx','5xx','other')),
  request_count integer not null default 0,
  duration_ms_sum integer not null default 0,
  duration_ms_max integer not null default 0,
  primary key (bucket_minute, user_id, api_key_id, route_class, status_class)
);

create index usage_http_minute_user_idx on usage_http_minute (user_id, bucket_minute);

create table tenant_sessions (
  id integer primary key autoincrement,
  user_id integer not null,
  username text not null,
  started_at text not null,
  ended_at text,
  end_reason text check (end_reason in ('stop','idle_stop','restart','error','remove','reconcile')),
  started_by integer,
  created_at text not null,
  updated_at text not null
);

create index tenant_sessions_user_idx on tenant_sessions (user_id, started_at);
create index tenant_sessions_started_idx on tenant_sessions (started_at);
create unique index tenant_sessions_user_open_uq on tenant_sessions (user_id) where ended_at is null;

create index audit_events_tenant_kind_idx on audit_events (kind, id)
  where kind in ('tenant.start','tenant.restart');
