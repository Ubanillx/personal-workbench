-- 多组织成员关系（P1 影子表，D-60/D-61）：
-- 先建表并从 users.org_id 回填，运行时代码仍读 users.org_id / users.role，
-- 因此本迁移不改变现有行为；等鉴权层切换到成员表后再由 035 删除 users.org_id。
-- 迁移执行器已在事务外 PRAGMA foreign_keys = OFF，这里可以安全建表与改索引。

CREATE TABLE IF NOT EXISTS organization_memberships (
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  org_id     TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  role       TEXT NOT NULL CHECK (role IN ('manager', 'member')),
  joined_at  TEXT NOT NULL,
  -- 归档 / 移出时只写结束时间，保留成员历史；重新加入会把 ended_at 清空并刷新 joined_at
  ended_at   TEXT,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  PRIMARY KEY (user_id, org_id)
);

CREATE INDEX IF NOT EXISTS idx_memberships_org_role ON organization_memberships(org_id, role);

-- 回填：原 users.org_id 非空 → 一条成员关系；原 manager 保留 manager，其余 member。
-- joined_at 优先取该账号在该组织最近一次已通过的入组 / 拉入时间，没有台账时用账号创建时间。
INSERT OR IGNORE INTO organization_memberships(user_id, org_id, role, joined_at, ended_at, created_by)
SELECT u.id,
       u.org_id,
       CASE WHEN u.role = 'manager' THEN 'manager' ELSE 'member' END,
       COALESCE(
         (
           SELECT MAX(r.decided_at)
             FROM organization_join_requests r
            WHERE r.user_id = u.id
              AND r.org_id = u.org_id
              AND r.status = 'approved'
         ),
         u.created_at
       ),
       NULL,
       NULL
  FROM users u
 WHERE u.org_id IS NOT NULL;

-- 「当前组织」跟着会话走：切换组织只更新当前会话行。
-- 刻意不加外键（SQLite 的 ADD COLUMN 不能可靠地带约束，与 017 的 owner_id 同一处理）；
-- 失效组织由会话读取时校验成员关系并回落到第一个组织。
ALTER TABLE access_sessions ADD COLUMN active_org_id TEXT;

-- 一个人可以同时向多个组织申请：唯一口径从「每人只有一条 pending」
-- 放宽到「每人每组织一条 pending」（D-60）。
DROP INDEX IF EXISTS idx_join_requests_pending_user;
CREATE UNIQUE INDEX IF NOT EXISTS idx_join_requests_pending_user_org
  ON organization_join_requests(user_id, org_id)
  WHERE status = 'pending';
