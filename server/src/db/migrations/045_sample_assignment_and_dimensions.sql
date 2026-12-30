-- 未改派的样品（含历史数据）由 created_by 跟进。
ALTER TABLE sample_products ADD COLUMN tracker_id TEXT REFERENCES users(id) ON DELETE RESTRICT;
CREATE INDEX idx_sample_tracker ON sample_products(org_id, COALESCE(tracker_id, created_by));

CREATE TABLE sample_assignments (
  id TEXT PRIMARY KEY,
  sample_id TEXT NOT NULL REFERENCES sample_products(id) ON DELETE CASCADE,
  previous_id TEXT NOT NULL REFERENCES users(id),
  tracker_id TEXT NOT NULL REFERENCES users(id),
  actor_id TEXT NOT NULL REFERENCES users(id),
  actor_name TEXT NOT NULL,
  detail TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_sample_assignments_sample ON sample_assignments(sample_id, created_at);

CREATE TABLE sample_dimensions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK(length(trim(name)) BETWEEN 1 AND 40),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(user_id, name),
  UNIQUE(id, user_id)
);

CREATE TABLE sample_dimension_links (
  user_id TEXT NOT NULL,
  sample_id TEXT NOT NULL REFERENCES sample_products(id) ON DELETE CASCADE,
  dimension_id TEXT NOT NULL,
  PRIMARY KEY(user_id, sample_id),
  FOREIGN KEY(dimension_id, user_id) REFERENCES sample_dimensions(id, user_id) ON DELETE CASCADE
);
CREATE INDEX idx_sample_dimension_links_sample ON sample_dimension_links(sample_id);
