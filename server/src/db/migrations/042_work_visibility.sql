-- 直接授权按组织隔离，允许多人共用一位助理。
CREATE TABLE work_visibility (
  org_id TEXT NOT NULL,
  viewer_id TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  PRIMARY KEY (org_id, viewer_id, subject_id),
  CHECK (viewer_id <> subject_id),
  FOREIGN KEY (viewer_id, org_id) REFERENCES organization_memberships(user_id, org_id) ON DELETE CASCADE,
  FOREIGN KEY (subject_id, org_id) REFERENCES organization_memberships(user_id, org_id) ON DELETE CASCADE
);

-- 退组、角色变动或停用后需重新授权。
CREATE TRIGGER clear_work_visibility_on_membership_change
AFTER UPDATE OF ended_at, role ON organization_memberships
WHEN NEW.ended_at IS NOT NULL OR NEW.role <> OLD.role
BEGIN
  DELETE FROM work_visibility WHERE org_id=OLD.org_id AND OLD.user_id IN (viewer_id,subject_id);
END;

CREATE TRIGGER clear_work_visibility_on_disable
AFTER UPDATE OF is_active ON users WHEN NEW.is_active=0
BEGIN
  DELETE FROM work_visibility WHERE OLD.id IN (viewer_id,subject_id);
END;
