-- 010: 对外 Open API 的 API Key。
--
-- 明文只在创建响应中出现一次；库里只存前缀（用于定位 key）与 sha256 摘要。
-- `org_id` 为多组织隔离预留：当前单组织部署恒为 null，鉴权查询不依赖它。
-- 撤销只写 `revoked_at`，保留行以便审计追溯，不物理删除。
create table api_keys (
  id integer primary key autoincrement,
  name text not null,
  prefix text not null unique,
  secret_hash text not null,
  scopes_json text not null default '[]',
  org_id integer,
  created_by integer references users(id) on delete set null,
  created_at text not null,
  expires_at text,
  last_used_at text,
  revoked_at text,
  revoked_by integer references users(id) on delete set null
);

create index api_keys_created_by_idx on api_keys(created_by);
create index api_keys_revoked_idx on api_keys(revoked_at);
