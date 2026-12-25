-- 014-identity-providers-ldap.sql
-- 身份源支持 LDAP/AD：允许 type='ldap'，新增目录连接/过滤/属性映射/CA 字段，
-- 同时把 OIDC 专属列改为可空，并用按类型的完整性 CHECK 保证两类行互不混淆。
--
-- 重建原因：013 的 type check 只允许 'oidc'，且 OIDC 列 NOT NULL；SQLite 无法
-- 直接放宽 CHECK。迁移器把每个文件包在 BEGIN IMMEDIATE 里，事务内关闭/延迟外键
-- 都无效（本机 SQLite 3.54.1 实测：FK ON 时 DROP 父表会经 CASCADE 静默删掉子表行，
-- foreign_key_check 反而是空的）。因此必须按下面的顺序无损重建：
--   1. 建新父表并复制 OIDC 行；
--   2. 把两个子表的数据暂存到主 schema 的 _014_* 表；
--   3. 先删两个子表（否则第 4 步会 CASCADE 清空它们）；
--   4. 再删旧父表（此时已没有任何表引用它）；
--   5. 新父表改名为 identity_providers；
--   6. 按 013 原 DDL 重建子表与索引，回填暂存行；
--   7. 删除暂存表，重建父表索引。
-- 显式 id 插入会推进 sqlite_sequence，迁移后自增从 max(id)+1 继续。
--
-- 未来任何重建 identity_providers 的迁移都必须先暂存所有引用它的子表数据；
-- 不要在迁移文件里写 BEGIN/COMMIT/PRAGMA foreign_keys。

create table identity_providers_new (
  id integer primary key autoincrement,
  slug text not null unique,
  name text not null,
  type text not null default 'oidc' check (type in ('oidc', 'ldap')),
  issuer text,
  client_id text,
  client_secret_nonce blob,
  client_secret_ciphertext blob,
  client_secret_tag blob,
  token_auth_method text not null default 'client_secret_post'
    check (token_auth_method in ('client_secret_post', 'client_secret_basic')),
  scopes text not null default 'openid profile email',
  ldap_url text,
  ldap_base_dn text,
  ldap_bind_dn text,
  ldap_bind_secret_nonce blob,
  ldap_bind_secret_ciphertext blob,
  ldap_bind_secret_tag blob,
  ldap_user_filter text,
  ldap_attr_username text,
  ldap_attr_email text,
  ldap_attr_display_name text,
  ldap_ca_pem text,
  auto_provision integer not null default 0,
  default_role_id integer references roles(id) on delete restrict,
  enabled integer not null default 1,
  created_by integer references users(id) on delete set null,
  created_at text not null,
  updated_at text not null,
  check (
    (type = 'oidc'
      and issuer is not null
      and client_id is not null
      and client_secret_nonce is not null
      and client_secret_ciphertext is not null
      and client_secret_tag is not null
      and ldap_url is null
      and ldap_base_dn is null
      and ldap_bind_dn is null
      and ldap_bind_secret_nonce is null
      and ldap_bind_secret_ciphertext is null
      and ldap_bind_secret_tag is null
      and ldap_user_filter is null
      and ldap_attr_username is null
      and ldap_attr_email is null
      and ldap_attr_display_name is null
      and ldap_ca_pem is null)
    or
    (type = 'ldap'
      and issuer is null
      and client_id is null
      and client_secret_nonce is null
      and client_secret_ciphertext is null
      and client_secret_tag is null
      and ldap_url is not null
      and ldap_base_dn is not null
      and ldap_user_filter is not null
      and ldap_attr_username is not null
      and ((ldap_bind_dn is null
            and ldap_bind_secret_nonce is null
            and ldap_bind_secret_ciphertext is null
            and ldap_bind_secret_tag is null)
        or (ldap_bind_dn is not null
            and ldap_bind_secret_nonce is not null
            and ldap_bind_secret_ciphertext is not null
            and ldap_bind_secret_tag is not null)))
  )
);

insert into identity_providers_new
  (id, slug, name, type, issuer, client_id,
   client_secret_nonce, client_secret_ciphertext, client_secret_tag,
   token_auth_method, scopes, auto_provision, default_role_id, enabled,
   created_by, created_at, updated_at)
select id, slug, name, type, issuer, client_id,
       client_secret_nonce, client_secret_ciphertext, client_secret_tag,
       token_auth_method, scopes, auto_provision, default_role_id, enabled,
       created_by, created_at, updated_at
from identity_providers;

create table _014_user_identities (
  id integer,
  user_id integer,
  provider_id integer,
  subject text,
  email text,
  display_name text,
  created_at text,
  last_login_at text
);
insert into _014_user_identities
  (id, user_id, provider_id, subject, email, display_name, created_at, last_login_at)
select id, user_id, provider_id, subject, email, display_name, created_at, last_login_at
from user_identities;

create table _014_sso_login_states (
  state text,
  provider_id integer,
  code_verifier text,
  nonce text,
  redirect_path text,
  created_at text,
  expires_at text,
  consumed_at text
);
insert into _014_sso_login_states
  (state, provider_id, code_verifier, nonce, redirect_path, created_at, expires_at, consumed_at)
select state, provider_id, code_verifier, nonce, redirect_path, created_at, expires_at, consumed_at
from sso_login_states;

drop table user_identities;
drop table sso_login_states;
drop table identity_providers;
alter table identity_providers_new rename to identity_providers;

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

insert into user_identities
  (id, user_id, provider_id, subject, email, display_name, created_at, last_login_at)
select id, user_id, provider_id, subject, email, display_name, created_at, last_login_at
from _014_user_identities;

insert into sso_login_states
  (state, provider_id, code_verifier, nonce, redirect_path, created_at, expires_at, consumed_at)
select state, provider_id, code_verifier, nonce, redirect_path, created_at, expires_at, consumed_at
from _014_sso_login_states;

drop table _014_user_identities;
drop table _014_sso_login_states;

create index identity_providers_enabled_idx on identity_providers (enabled);
