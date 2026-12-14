-- 产品部《样品跟进流程》与销售跟单表的联动（D-62）。
-- 1. sales_orders 增加货号：一张跟单表只对应一个货号，作为两张表的关联媒介；
-- 2. sample_products 一行一个样品（组织内货号唯一），承载 6 个基础信息与 2 个打样日期；
-- 3. sample_nodes 每个样品 12 个产品部跟进节点；
-- 4. sample_node_events 产品部节点操作审计；
-- 5. sample_order_links 货号 ↔ 订单关联（导入/绑定货号时生成）；
-- 6. sample_import_batches 每次样品表导入的批次结果；
-- 7. notifications 重建：增加样品节点完成事件类型。
-- 产品部勾选完成即视为跟单侧对应产品步骤完成，不再额外做销售确认。

ALTER TABLE sales_orders ADD COLUMN item_no TEXT NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS idx_sales_orders_item ON sales_orders(org_id, item_no);

CREATE TABLE IF NOT EXISTS sample_products (
  id                  TEXT PRIMARY KEY,
  org_id              TEXT NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  item_no             TEXT NOT NULL,
  sample_type         TEXT NOT NULL DEFAULT '',
  designer            TEXT NOT NULL DEFAULT '',
  image_url           TEXT NOT NULL DEFAULT '',
  factory             TEXT NOT NULL DEFAULT '',
  color               TEXT NOT NULL DEFAULT '',
  planned_sample_date TEXT,
  required_sample_date TEXT,
  source_file         TEXT NOT NULL DEFAULT '',
  source_sheet        TEXT NOT NULL DEFAULT '',
  source_row          INTEGER,
  import_batch_id     TEXT,
  created_by          TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_sample_products_item ON sample_products(org_id, item_no);
CREATE INDEX IF NOT EXISTS idx_sample_products_designer ON sample_products(org_id, designer);
CREATE INDEX IF NOT EXISTS idx_sample_products_factory ON sample_products(org_id, factory);

CREATE TABLE IF NOT EXISTS sample_nodes (
  id                TEXT PRIMARY KEY,
  sample_id         TEXT NOT NULL REFERENCES sample_products(id) ON DELETE CASCADE,
  node_code         TEXT NOT NULL,
  node_name         TEXT NOT NULL,
  seq               INTEGER NOT NULL,
  status            TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'skipped')),
  due_date          TEXT,
  completed_at      TEXT,
  completed_by      TEXT REFERENCES users(id) ON DELETE SET NULL,
  completed_by_name TEXT NOT NULL DEFAULT '',
  remark            TEXT NOT NULL DEFAULT '',
  source_kind       TEXT NOT NULL DEFAULT 'mark' CHECK (source_kind IN ('mark', 'date', 'manual')),
  updated_at        TEXT NOT NULL,
  UNIQUE (sample_id, node_code)
);

CREATE INDEX IF NOT EXISTS idx_sample_nodes_sample ON sample_nodes(sample_id, seq);
CREATE INDEX IF NOT EXISTS idx_sample_nodes_due ON sample_nodes(due_date, status);

CREATE TABLE IF NOT EXISTS sample_node_events (
  id          TEXT PRIMARY KEY,
  sample_id   TEXT NOT NULL REFERENCES sample_products(id) ON DELETE CASCADE,
  node_id     TEXT NOT NULL REFERENCES sample_nodes(id) ON DELETE CASCADE,
  node_code   TEXT NOT NULL,
  action      TEXT NOT NULL CHECK (action IN ('complete', 'reopen', 'skip', 'restore', 'import')),
  from_status TEXT,
  to_status   TEXT NOT NULL,
  actor_id    TEXT REFERENCES users(id) ON DELETE SET NULL,
  actor_name  TEXT NOT NULL DEFAULT '',
  detail      TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sample_node_events_sample ON sample_node_events(sample_id, created_at);

CREATE TABLE IF NOT EXISTS sample_order_links (
  sample_id  TEXT NOT NULL REFERENCES sample_products(id) ON DELETE CASCADE,
  order_id   TEXT NOT NULL REFERENCES sales_orders(id) ON DELETE CASCADE,
  source     TEXT NOT NULL DEFAULT 'item_no' CHECK (source IN ('item_no', 'manual')),
  matched_at TEXT NOT NULL,
  PRIMARY KEY (sample_id, order_id)
);

CREATE INDEX IF NOT EXISTS idx_sample_order_links_order ON sample_order_links(order_id);

CREATE TABLE IF NOT EXISTS sample_import_batches (
  id              TEXT PRIMARY KEY,
  org_id          TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  file_name       TEXT NOT NULL,
  file_sha256     TEXT NOT NULL,
  sheet_name      TEXT NOT NULL DEFAULT '',
  total_rows      INTEGER NOT NULL DEFAULT 0,
  success_rows    INTEGER NOT NULL DEFAULT 0,
  failed_rows     INTEGER NOT NULL DEFAULT 0,
  created_samples INTEGER NOT NULL DEFAULT 0,
  updated_samples INTEGER NOT NULL DEFAULT 0,
  linked_orders   INTEGER NOT NULL DEFAULT 0,
  failure_json    TEXT NOT NULL DEFAULT '[]',
  imported_by     TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at      TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sample_import_batches_org ON sample_import_batches(org_id, created_at);
CREATE INDEX IF NOT EXISTS idx_sample_import_batches_hash ON sample_import_batches(org_id, file_sha256);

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
    'order_due', 'order_overdue',
    'sample_node_done'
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
