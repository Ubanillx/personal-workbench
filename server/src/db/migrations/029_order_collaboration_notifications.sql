-- 跨组织协作通知：notifications 增加 order_id 与 4 个协作事件类型。
-- SQLite 不能直接改 CHECK，按「建新表 → 复制 → 换名」重建。

CREATE TABLE notifications_new (
  id           TEXT PRIMARY KEY,
  recipient_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  actor_id     TEXT REFERENCES users(id) ON DELETE SET NULL,
  task_id      TEXT REFERENCES tasks(id) ON DELETE CASCADE,
  report_id    TEXT REFERENCES weekly_reports(id) ON DELETE CASCADE,
  order_id     TEXT REFERENCES sales_orders(id) ON DELETE CASCADE,
  event_type   TEXT NOT NULL CHECK (event_type IN (
    'task_assigned', 'task_reassigned', 'task_commented', 'task_progress',
    'task_submitted', 'task_approved', 'task_returned', 'task_overdue',
    'report_submitted', 'report_approved', 'report_returned',
    'org_invited', 'org_join_approved', 'org_join_rejected', 'org_removed',
    'order_collaboration_request', 'order_collaboration_result',
    'order_collaboration_assigned', 'order_collaboration_updated'
  )),
  title        TEXT NOT NULL,
  message      TEXT NOT NULL,
  is_read      INTEGER NOT NULL DEFAULT 0 CHECK (is_read IN (0, 1)),
  created_at   TEXT NOT NULL,
  read_at      TEXT
);

INSERT INTO notifications_new (id, recipient_id, actor_id, task_id, report_id, order_id, event_type, title, message, is_read, created_at, read_at)
SELECT id, recipient_id, actor_id, task_id, report_id, NULL, event_type, title, message, is_read, created_at, read_at FROM notifications;

DROP TABLE notifications;

ALTER TABLE notifications_new RENAME TO notifications;

CREATE INDEX IF NOT EXISTS idx_notifications_recipient_read ON notifications(recipient_id, is_read, created_at);
CREATE INDEX IF NOT EXISTS idx_notifications_task ON notifications(task_id, created_at);
CREATE INDEX IF NOT EXISTS idx_notifications_report ON notifications(report_id);
CREATE INDEX IF NOT EXISTS idx_notifications_order ON notifications(order_id, created_at);
