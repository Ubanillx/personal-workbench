-- 产品员是在当前组织拥有助理查看权限的普通成员。
ALTER TABLE organization_memberships ADD COLUMN is_product INTEGER NOT NULL DEFAULT 0 CHECK(is_product IN (0,1));
UPDATE organization_memberships SET is_product=1
WHERE role='member' AND ended_at IS NULL AND EXISTS (
  SELECT 1 FROM work_visibility w WHERE w.org_id=organization_memberships.org_id AND w.viewer_id=organization_memberships.user_id
);

CREATE TRIGGER reset_product_role AFTER UPDATE OF role, ended_at ON organization_memberships
WHEN OLD.is_product=1 AND (NEW.role <> OLD.role OR NEW.ended_at IS NOT NULL)
BEGIN
  UPDATE organization_memberships SET is_product=0 WHERE user_id=OLD.user_id AND org_id=OLD.org_id;
END;

CREATE TRIGGER clear_product_assistants AFTER UPDATE OF is_product ON organization_memberships
WHEN OLD.is_product <> NEW.is_product
BEGIN
  DELETE FROM work_visibility WHERE org_id=OLD.org_id AND OLD.user_id IN (viewer_id,subject_id);
END;
