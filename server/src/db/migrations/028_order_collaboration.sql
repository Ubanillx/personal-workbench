-- 跨组织跟单协作：
--   1. organizations.kind 区分普通部门与领导组（领导组成员对订单全局只读）；
--   2. collaboration_receivers 产品各部门维护的协作接收人名单；
--   3. order_access_grants 跨组织访问授权（节点指派自动建、无节点回收；审批并入为 collaboration 来源）；
--   4. order_collaboration_requests 同合同跨组织导入时的并入申请。

ALTER TABLE organizations ADD COLUMN kind TEXT NOT NULL DEFAULT 'department' CHECK (kind IN ('department', 'leadership'));

CREATE TABLE IF NOT EXISTS collaboration_receivers (
  id         TEXT PRIMARY KEY,
  org_id     TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  active     INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  UNIQUE (org_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_collaboration_receivers_user ON collaboration_receivers(user_id, active);

CREATE TABLE IF NOT EXISTS order_access_grants (
  id         TEXT PRIMARY KEY,
  order_id   TEXT NOT NULL REFERENCES sales_orders(id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source     TEXT NOT NULL DEFAULT 'node' CHECK (source IN ('node', 'collaboration')),
  granted_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  revoked_at TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_order_access_grants_active
  ON order_access_grants(order_id, user_id) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_order_access_grants_user ON order_access_grants(user_id, revoked_at);

CREATE TABLE IF NOT EXISTS order_collaboration_requests (
  id               TEXT PRIMARY KEY,
  order_id         TEXT NOT NULL REFERENCES sales_orders(id) ON DELETE CASCADE,
  requester_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  requester_org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  status           TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  message          TEXT NOT NULL DEFAULT '',
  created_at       TEXT NOT NULL,
  decided_by       TEXT REFERENCES users(id) ON DELETE SET NULL,
  decided_at       TEXT,
  decision_note    TEXT NOT NULL DEFAULT ''
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_order_collaboration_requests_pending
  ON order_collaboration_requests(order_id, requester_org_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_order_collaboration_requests_order ON order_collaboration_requests(order_id, created_at);
CREATE INDEX IF NOT EXISTS idx_order_collaboration_requests_requester ON order_collaboration_requests(requester_id, created_at);
