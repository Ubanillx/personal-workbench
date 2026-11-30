-- 节点「不适用」：审计事件加入 skip / restore。
-- SQLite 不能直接改 CHECK，按“建新表 → 复制 → 换名”重建；迁移执行器已在事务外关闭外键。

CREATE TABLE order_node_events_new (
  id          TEXT PRIMARY KEY,
  order_id    TEXT NOT NULL REFERENCES sales_orders(id) ON DELETE CASCADE,
  node_id     TEXT NOT NULL REFERENCES order_nodes(id) ON DELETE CASCADE,
  node_code   TEXT NOT NULL,
  action      TEXT NOT NULL CHECK (action IN ('complete', 'reopen', 'reassign', 'mount', 'import', 'skip', 'restore')),
  from_status TEXT,
  to_status   TEXT NOT NULL,
  actor_id    TEXT REFERENCES users(id) ON DELETE SET NULL,
  actor_name  TEXT NOT NULL DEFAULT '',
  detail      TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL
);

INSERT INTO order_node_events_new (id, order_id, node_id, node_code, action, from_status, to_status, actor_id, actor_name, detail, created_at)
SELECT id, order_id, node_id, node_code, action, from_status, to_status, actor_id, actor_name, detail, created_at
  FROM order_node_events;

DROP TABLE order_node_events;

ALTER TABLE order_node_events_new RENAME TO order_node_events;

CREATE INDEX IF NOT EXISTS idx_order_node_events_order ON order_node_events(order_id, created_at);
CREATE INDEX IF NOT EXISTS idx_order_node_events_node ON order_node_events(node_id, created_at);
