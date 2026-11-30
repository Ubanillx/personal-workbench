-- 销售跟单进度（艺兴《跟单跟进表》）。
-- 全部为新增表，不改动 tasks / task_dimensions 等现有表：
--   1. sales_orders   订单头，10 个订单信息字段原样落库；
--   2. order_nodes    每条订单 27 个销售节点 + 2 个产品部挂载位，四元结构 = 节点 + 状态 + 完成时间 + 责任人；
--   3. order_node_rules  按组织的节点规则（提前量、前置依赖），首次导入时用代码里的目录种子化；
--   4. order_node_events 节点变更审计（回写可追溯）；
--   5. order_import_batches 每次导入的批次结果；
--   6. order_team_members 跟单组上下级关系（部门负责人 → 下属），只服务本模块。

CREATE TABLE IF NOT EXISTS sales_orders (
  id                     TEXT PRIMARY KEY,
  org_id                 TEXT NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  customer_contract_no   TEXT NOT NULL,
  po_no                  TEXT NOT NULL DEFAULT '',
  salesperson_name       TEXT NOT NULL DEFAULT '',
  salesperson_id         TEXT REFERENCES users(id) ON DELETE SET NULL,
  customer_name          TEXT NOT NULL DEFAULT '',
  payment_terms          TEXT NOT NULL DEFAULT '',
  factory                TEXT NOT NULL DEFAULT '',
  factory_contract_no    TEXT NOT NULL DEFAULT '',
  factory_contract_due   TEXT,
  customer_contract_etd  TEXT,
  special_ops            TEXT NOT NULL DEFAULT '',
  progress_percent       INTEGER NOT NULL DEFAULT 0 CHECK (progress_percent BETWEEN 0 AND 100),
  source_file            TEXT NOT NULL DEFAULT '',
  source_sheet           TEXT NOT NULL DEFAULT '',
  source_row             INTEGER,
  import_batch_id        TEXT,
  created_by             TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at             TEXT NOT NULL,
  updated_at             TEXT NOT NULL
);

-- 一单多厂：客户合同号可重复，行身份 = 合同号 + 工厂合同号（缺失时用工厂名兜底）。
CREATE UNIQUE INDEX IF NOT EXISTS idx_sales_orders_business_key
  ON sales_orders(org_id, customer_contract_no, COALESCE(factory_contract_no, factory, ''));
CREATE INDEX IF NOT EXISTS idx_sales_orders_org_due ON sales_orders(org_id, factory_contract_due);
CREATE INDEX IF NOT EXISTS idx_sales_orders_salesperson ON sales_orders(org_id, salesperson_id);
CREATE INDEX IF NOT EXISTS idx_sales_orders_customer ON sales_orders(org_id, customer_name);
CREATE INDEX IF NOT EXISTS idx_sales_orders_factory ON sales_orders(org_id, factory);

CREATE TABLE IF NOT EXISTS order_nodes (
  id                TEXT PRIMARY KEY,
  order_id          TEXT NOT NULL REFERENCES sales_orders(id) ON DELETE CASCADE,
  node_code         TEXT NOT NULL,
  node_name         TEXT NOT NULL,
  seq               INTEGER NOT NULL,
  department        TEXT NOT NULL DEFAULT 'sales' CHECK (department IN ('sales', 'product')),
  status            TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'in_progress', 'done', 'skipped')),
  is_mounted        INTEGER NOT NULL DEFAULT 1 CHECK (is_mounted IN (0, 1)),
  assignee_id       TEXT REFERENCES users(id) ON DELETE SET NULL,
  assignee_name     TEXT NOT NULL DEFAULT '',
  due_date          TEXT,
  completed_at      TEXT,
  completed_by      TEXT REFERENCES users(id) ON DELETE SET NULL,
  completed_by_name TEXT NOT NULL DEFAULT '',
  remark            TEXT NOT NULL DEFAULT '',
  raw_mark          TEXT NOT NULL DEFAULT '',
  source_kind       TEXT NOT NULL DEFAULT 'mark' CHECK (source_kind IN ('mark', 'date', 'text', 'manual')),
  updated_at        TEXT NOT NULL,
  UNIQUE (order_id, node_code)
);

CREATE INDEX IF NOT EXISTS idx_order_nodes_order ON order_nodes(order_id, seq);
CREATE INDEX IF NOT EXISTS idx_order_nodes_assignee ON order_nodes(assignee_id, status);
CREATE INDEX IF NOT EXISTS idx_order_nodes_due ON order_nodes(due_date, status);

CREATE TABLE IF NOT EXISTS order_node_rules (
  id               TEXT PRIMARY KEY,
  org_id           TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  node_code        TEXT NOT NULL,
  anchor           TEXT CHECK (anchor IS NULL OR anchor IN ('factory_due', 'customer_etd')),
  lead_days        INTEGER CHECK (lead_days IS NULL OR lead_days BETWEEN 0 AND 365),
  dependency_codes TEXT NOT NULL DEFAULT '[]',
  updated_at       TEXT NOT NULL,
  UNIQUE (org_id, node_code)
);

CREATE TABLE IF NOT EXISTS order_node_events (
  id          TEXT PRIMARY KEY,
  order_id    TEXT NOT NULL REFERENCES sales_orders(id) ON DELETE CASCADE,
  node_id     TEXT NOT NULL REFERENCES order_nodes(id) ON DELETE CASCADE,
  node_code   TEXT NOT NULL,
  action      TEXT NOT NULL CHECK (action IN ('complete', 'reopen', 'reassign', 'mount', 'import')),
  from_status TEXT,
  to_status   TEXT NOT NULL,
  actor_id    TEXT REFERENCES users(id) ON DELETE SET NULL,
  actor_name  TEXT NOT NULL DEFAULT '',
  detail      TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_order_node_events_order ON order_node_events(order_id, created_at);
CREATE INDEX IF NOT EXISTS idx_order_node_events_node ON order_node_events(node_id, created_at);

CREATE TABLE IF NOT EXISTS order_import_batches (
  id              TEXT PRIMARY KEY,
  org_id          TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  file_name       TEXT NOT NULL,
  file_sha256     TEXT NOT NULL,
  sheet_name      TEXT NOT NULL DEFAULT '',
  total_rows      INTEGER NOT NULL DEFAULT 0,
  success_rows    INTEGER NOT NULL DEFAULT 0,
  failed_rows     INTEGER NOT NULL DEFAULT 0,
  created_orders  INTEGER NOT NULL DEFAULT 0,
  updated_orders  INTEGER NOT NULL DEFAULT 0,
  failure_json    TEXT NOT NULL DEFAULT '[]',
  imported_by     TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at      TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_order_import_batches_org ON order_import_batches(org_id, created_at);
CREATE INDEX IF NOT EXISTS idx_order_import_batches_hash ON order_import_batches(org_id, file_sha256);

CREATE TABLE IF NOT EXISTS order_team_members (
  supervisor_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  member_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at    TEXT NOT NULL,
  PRIMARY KEY (supervisor_id, member_id)
);
