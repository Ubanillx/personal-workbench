-- 跟单节点提醒策略（按组织、按节点类型可配）：
--   1. order_reminder_policies：每组织每节点一条，存提醒日（offset 天数数组）、是否推送、是否启用；
--   2. order_reminder_deliveries：推送去重，按「收件人 + 提醒 key + 日期」只发一次；
--   3. order_node_rules 重建：时效锚点扩展为订单导入日 / 验货日期 / 上游节点完成日，并支持工作日；
--   4. notifications 重建：增加 order_due / order_overdue 两个到期提醒事件类型。

CREATE TABLE IF NOT EXISTS order_reminder_policies (
  org_id     TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  node_code  TEXT NOT NULL,
  enabled    INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  offsets    TEXT NOT NULL DEFAULT '[]',
  push       INTEGER NOT NULL DEFAULT 0 CHECK (push IN (0, 1)),
  updated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (org_id, node_code)
);

CREATE TABLE IF NOT EXISTS order_reminder_deliveries (
  recipient_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reminder_key TEXT NOT NULL,
  day          TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  PRIMARY KEY (recipient_id, reminder_key, day)
);

CREATE INDEX IF NOT EXISTS idx_order_reminder_deliveries_day ON order_reminder_deliveries(day);

-- 旧表的 CHECK 只允许工厂交期 / 客户 ETD 两个锚点，重建以容纳新锚点。
CREATE TABLE order_node_rules_new (
  id               TEXT PRIMARY KEY,
  org_id           TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  node_code        TEXT NOT NULL,
  anchor           TEXT CHECK (anchor IS NULL OR anchor IN ('factory_due', 'customer_etd', 'order_created', 'inspection_date', 'node_complete')),
  lead_days        INTEGER CHECK (lead_days IS NULL OR lead_days BETWEEN 0 AND 365),
  anchor_node_code TEXT,
  day_type         TEXT NOT NULL DEFAULT 'calendar' CHECK (day_type IN ('calendar', 'workday')),
  dependency_codes TEXT NOT NULL DEFAULT '[]',
  updated_at       TEXT NOT NULL,
  UNIQUE (org_id, node_code)
);

INSERT INTO order_node_rules_new (id, org_id, node_code, anchor, lead_days, anchor_node_code, day_type, dependency_codes, updated_at)
SELECT id, org_id, node_code, anchor, lead_days, NULL, 'calendar', dependency_codes, updated_at FROM order_node_rules;

DROP TABLE order_node_rules;

ALTER TABLE order_node_rules_new RENAME TO order_node_rules;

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
    'order_collaboration_assigned', 'order_collaboration_updated',
    'order_due', 'order_overdue'
  )),
  title        TEXT NOT NULL,
  message      TEXT NOT NULL,
  is_read      INTEGER NOT NULL DEFAULT 0 CHECK (is_read IN (0, 1)),
  created_at   TEXT NOT NULL,
  read_at      TEXT
);

INSERT INTO notifications_new (id, recipient_id, actor_id, task_id, report_id, order_id, event_type, title, message, is_read, created_at, read_at)
SELECT id, recipient_id, actor_id, task_id, report_id, order_id, event_type, title, message, is_read, created_at, read_at FROM notifications;

DROP TABLE notifications;

ALTER TABLE notifications_new RENAME TO notifications;

CREATE INDEX IF NOT EXISTS idx_notifications_recipient_read ON notifications(recipient_id, is_read, created_at);
CREATE INDEX IF NOT EXISTS idx_notifications_task ON notifications(task_id, created_at);
CREATE INDEX IF NOT EXISTS idx_notifications_report ON notifications(report_id);
CREATE INDEX IF NOT EXISTS idx_notifications_order ON notifications(order_id, created_at);
