-- 早期 033 缺少退组时间。已具备该列的库由迁移执行器跳过此语句。
ALTER TABLE organization_memberships ADD COLUMN ended_at TEXT;
