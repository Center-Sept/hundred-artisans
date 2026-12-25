-- 011: 对外 Webhook 订阅与投递。
--
-- 签名密钥用 HA_SECRETS_KEY 派生的 AES-256-GCM 加密落库，
-- AAD 绑定订阅 id；列表接口永不读取密文列。
-- 项目级订阅随项目删除级联清理（避免项目删除后误变成全局订阅）；
-- 全局订阅 project_id 为 null，只接收不带项目维度的事件。
create table webhook_subscriptions (
  id integer primary key autoincrement,
  name text not null,
  url text not null,
  events_json text not null default '[]',
  project_id integer references projects(id) on delete cascade,
  enabled integer not null default 1,
  secret_nonce blob not null,
  secret_ciphertext blob not null,
  secret_tag blob not null,
  created_by integer references users(id) on delete set null,
  created_at text not null,
  updated_at text not null,
  disabled_reason text
);

create index webhook_subscriptions_enabled_idx on webhook_subscriptions(enabled);
create index webhook_subscriptions_project_idx on webhook_subscriptions(project_id);

-- 一条事件 × 一个订阅 = 一条投递；唯一键保证重复触发不会重复投递。
create table webhook_deliveries (
  id integer primary key autoincrement,
  subscription_id integer not null references webhook_subscriptions(id) on delete cascade,
  event_id text not null,
  event_kind text not null,
  payload_json text not null,
  status text not null default 'pending'
    check (status in ('pending', 'delivering', 'success', 'dead')),
  attempts integer not null default 0,
  next_attempt_at text not null,
  locked_at text,
  response_status integer,
  last_error text,
  created_at text not null,
  updated_at text not null,
  delivered_at text,
  unique (subscription_id, event_id)
);

create index webhook_deliveries_due_idx on webhook_deliveries(status, next_attempt_at);
create index webhook_deliveries_subscription_idx on webhook_deliveries(subscription_id, id);
