-- 审计链状态认证：对链游标本身做 HMAC，防止只有库写权限的人改写/回滚游标
-- （删光热库区间并把 last_* / archived_* 互相指对，让“空链”通过校验）。
-- 空串表示尚未在启用密钥的写入路径上播种；密钥启用后的第一次写入会写入 MAC。
ALTER TABLE audit_chain_state ADD COLUMN state_mac TEXT NOT NULL DEFAULT '';
