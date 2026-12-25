-- 审计 2.0：请求上下文、前后快照与 HMAC 哈希链。
-- 纯增量：旧网关可在新列/新表上继续运行；已存在的历史行（hash 为 NULL）视为
-- 迁移前的“链前历史”，校验时跳过，链从迁移后的第一条新事件开始。
ALTER TABLE audit_events ADD COLUMN ip TEXT;
ALTER TABLE audit_events ADD COLUMN user_agent TEXT;
ALTER TABLE audit_events ADD COLUMN request_id TEXT;
ALTER TABLE audit_events ADD COLUMN before_json TEXT;
ALTER TABLE audit_events ADD COLUMN after_json TEXT;
ALTER TABLE audit_events ADD COLUMN prev_hash TEXT;
ALTER TABLE audit_events ADD COLUMN hash TEXT;
ALTER TABLE audit_events ADD COLUMN key_id TEXT;

CREATE TABLE audit_chain_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  -- 链前历史的最大 id：id <= chain_start_id 的行没有 hash，不参与校验。
  chain_start_id INTEGER NOT NULL DEFAULT 0,
  -- 已归档前缀的最后一个 id 与其 hash；归档行被删除后，剩余链从这里接续。
  archived_until_id INTEGER NOT NULL DEFAULT 0,
  archived_until_hash TEXT NOT NULL DEFAULT '',
  -- 链头：最后一条已写入事件。
  last_id INTEGER NOT NULL DEFAULT 0,
  last_hash TEXT NOT NULL DEFAULT '',
  key_id TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);

INSERT INTO audit_chain_state
  (id, chain_start_id, archived_until_id, archived_until_hash, last_id, last_hash, key_id, updated_at)
SELECT 1,
       COALESCE((SELECT MAX(id) FROM audit_events), 0),
       0,
       '',
       COALESCE((SELECT MAX(id) FROM audit_events), 0),
       '',
       '',
       strftime('%Y-%m-%dT%H:%M:%fZ', 'now');
