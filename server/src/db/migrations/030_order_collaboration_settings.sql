-- 跟单协作全局开关（仅 admin）：
--   1. require_review：关闭后，同一合同的后导入者直接并入协作，不再等待第一个导入人审批；
--   2. receiver_mode：关闭后，跨部门指派不再要求对方在协作接收人名单内。
-- 同时把「同一订单 + 同一组织只能有一条待审批」改为「同一订单 + 同一申请人」，
-- 这样同组织多个同事都可以各自申请并入，不会被组织维度的唯一索引挡掉。

CREATE TABLE IF NOT EXISTS order_collaboration_settings (
  id             INTEGER PRIMARY KEY CHECK (id = 1),
  require_review INTEGER NOT NULL DEFAULT 1 CHECK (require_review IN (0, 1)),
  receiver_mode  INTEGER NOT NULL DEFAULT 1 CHECK (receiver_mode IN (0, 1)),
  updated_by     TEXT REFERENCES users(id) ON DELETE SET NULL,
  updated_at     TEXT NOT NULL
);

INSERT OR IGNORE INTO order_collaboration_settings (id, require_review, receiver_mode, updated_at)
VALUES (1, 1, 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

DROP INDEX IF EXISTS idx_order_collaboration_requests_pending;

CREATE UNIQUE INDEX IF NOT EXISTS idx_order_collaboration_requests_requester_pending
  ON order_collaboration_requests (order_id, requester_id) WHERE status = 'pending';
