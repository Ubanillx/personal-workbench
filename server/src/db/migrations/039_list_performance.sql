CREATE INDEX IF NOT EXISTS idx_tasks_active_updated ON tasks(updated_at DESC, id) WHERE archived_at IS NULL AND updated_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_notes_owner_updated ON notes(owner_id, is_pinned DESC, updated_at DESC, id);
