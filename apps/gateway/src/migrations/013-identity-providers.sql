-- 013-identity-providers.sql
-- P1 SSO（OIDC）：身份源、外部身份绑定、一次性登录 state。
--
-- identity_providers 只允许 type='oidc'（LDAP/SAML 是后续增量，届时放宽 check）。
-- client_secret 三段式 AES-256-GCM 落库：nonce/ciphertext/tag 分开存，AAD 绑定
-- provider id（`oidc-provider:<id>`）；领域派生密钥见 sso/store.ts。
-- 明文 client secret 只在创建/轮换的请求体里出现，任何响应、审计、日志都不含它。
--
-- user_identities 的 (provider_id, subject) 是 IdP 侧唯一身份；(user_id, provider_id)
-- 限制一个本地账号在同一身份源下只能绑定一个 subject，避免自动关联出多义账号。
-- 禁止在身份源仍有关联身份时删除（路由层先查再删），停用用 enabled=0。
--
-- sso_login_states 保存一次授权码流程的 code_verifier/nonce 与服务端 redirect，
-- TTL 10 分钟、单次消费（consumed_at）；过期行在下次发起登录时惰性清理。

create table identity_providers (
  id integer primary key autoincrement,
  slug text not null unique,
  name text not null,
  type text not null default 'oidc' check (type in ('oidc')),
  issuer text not null,
  client_id text not null,
  client_secret_nonce blob not null,
  client_secret_ciphertext blob not null,
  client_secret_tag blob not null,
  token_auth_method text not null default 'client_secret_post'
    check (token_auth_method in ('client_secret_post', 'client_secret_basic')),
  scopes text not null default 'openid profile email',
  auto_provision integer not null default 0,
  default_role_id integer references roles(id) on delete restrict,
  enabled integer not null default 1,
  created_by integer references users(id) on delete set null,
  created_at text not null,
  updated_at text not null
);
create index identity_providers_enabled_idx on identity_providers (enabled);

create table user_identities (
  id integer primary key autoincrement,
  user_id integer not null references users(id) on delete cascade,
  provider_id integer not null references identity_providers(id) on delete cascade,
  subject text not null,
  email text,
  display_name text,
  created_at text not null,
  last_login_at text,
  unique (provider_id, subject),
  unique (user_id, provider_id)
);
create index user_identities_user_idx on user_identities (user_id);

create table sso_login_states (
  state text primary key,
  provider_id integer not null references identity_providers(id) on delete cascade,
  code_verifier text not null,
  nonce text not null,
  redirect_path text,
  created_at text not null,
  expires_at text not null,
  consumed_at text
);
create index sso_login_states_expiry_idx on sso_login_states (expires_at);
