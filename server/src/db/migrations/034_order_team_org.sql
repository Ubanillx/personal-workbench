-- 跟单组增加组织维度（P1 影子列）：
-- 同一对「销售员 / 跟单员」在多个组织里可以各自成为一组，不再只能靠 users.org_id 推断。
-- 现有代码不读 order_team_members 的这层关系（保留但不再影响订单可见性），
-- 所以本迁移只搬运数据，不改变行为；等跟单模块接入当前组织后再启用新列。

CREATE TABLE order_team_members_new (
  org_id        TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  supervisor_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  member_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at    TEXT NOT NULL,
  PRIMARY KEY (org_id, supervisor_id, member_id)
);

-- 回填组织：优先取销售员所在组织，销售员无组织时退回跟单员所在组织；
-- 双方都没有组织的旧关系无法归属，跳过（当前正式库没有这类数据）。
INSERT OR IGNORE INTO order_team_members_new(org_id, supervisor_id, member_id, created_at)
SELECT COALESCE(s.org_id, m.org_id), t.supervisor_id, t.member_id, t.created_at
  FROM order_team_members t
  JOIN users s ON s.id = t.supervisor_id
  JOIN users m ON m.id = t.member_id
 WHERE COALESCE(s.org_id, m.org_id) IS NOT NULL;

DROP TABLE order_team_members;
ALTER TABLE order_team_members_new RENAME TO order_team_members;
