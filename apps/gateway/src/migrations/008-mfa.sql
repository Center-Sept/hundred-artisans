-- 008：TOTP 多因素认证（MFA）与会话管理。
--
-- user_mfa：每用户至多一条。TOTP 密钥用 secrets 主密钥派生的专用密钥做
-- AES-256-GCM 加密（AAD 绑定 userId），绝不落明文；confirmed_at 为空表示
-- 已生成但尚未完成验证的注册草稿，last_used_step 用于拒绝重放的验证码。
-- mfa_recovery_codes：恢复码只存 sha256（大写、去横线归一化），一次性使用。
-- mfa_challenges：密码通过后、TOTP 校验前的短时挑战（5 分钟、最多 5 次），
-- 只存 sha256(token)；ip 绑定发起登录的地址，consumed_at 表示已兑现/作废。
-- login_sessions.mfa_pending：1 = 该会话只允许完成 MFA 绑定（管理员强制场景）。
-- 纯增量迁移，旧版网关可在新增表/列之上继续运行。

create table user_mfa (
  user_id integer primary key references users(id) on delete cascade,
  secret_nonce text not null,
  secret_ciphertext text not null,
  secret_tag text not null,
  confirmed_at text,
  last_used_step integer not null default 0,
  created_at text not null,
  updated_at text not null
);

create table mfa_recovery_codes (
  id integer primary key autoincrement,
  user_id integer not null references users(id) on delete cascade,
  code_hash text not null,
  used_at text,
  created_at text not null
);
create index mfa_recovery_codes_user_idx on mfa_recovery_codes (user_id, used_at);

create table mfa_challenges (
  id text primary key,
  user_id integer not null references users(id) on delete cascade,
  ip text,
  created_at text not null,
  expires_at text not null,
  attempts integer not null default 0,
  consumed_at text
);
create index mfa_challenges_expires_idx on mfa_challenges (expires_at);

alter table login_sessions add column mfa_pending integer not null default 0;
