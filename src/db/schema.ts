export const V1_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL COLLATE NOCASE UNIQUE,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  instructions TEXT NOT NULL DEFAULT '',
  tags_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(workspace_id, slug)
);

CREATE TABLE IF NOT EXISTS threads (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  source TEXT NOT NULL,
  external_id TEXT NOT NULL,
  title TEXT NOT NULL,
  created_at TEXT,
  updated_at TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  imported_at TEXT NOT NULL,
  UNIQUE(source, external_id, project_id)
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id),
  external_id TEXT NOT NULL,
  parent_external_id TEXT,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at TEXT,
  sequence_no INTEGER NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  UNIQUE(thread_id, external_id)
);

CREATE TABLE IF NOT EXISTS memory_entries (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  kind TEXT NOT NULL CHECK(kind IN ('decision','insight','constraint','todo','status','handoff')),
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  source_thread_id TEXT REFERENCES threads(id),
  source_message_id TEXT REFERENCES messages(id),
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS chunks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL REFERENCES projects(id),
  thread_id TEXT REFERENCES threads(id),
  message_id TEXT REFERENCES messages(id),
  memory_entry_id TEXT REFERENCES memory_entries(id),
  ordinal INTEGER NOT NULL,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
  content,
  project_id UNINDEXED,
  thread_id UNINDEXED,
  message_id UNINDEXED,
  memory_entry_id UNINDEXED,
  tokenize = 'porter unicode61 remove_diacritics 2'
);

CREATE TABLE IF NOT EXISTS ingest_runs (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id),
  input_name TEXT NOT NULL,
  started_at TEXT NOT NULL,
  completed_at TEXT,
  status TEXT NOT NULL,
  report_json TEXT NOT NULL DEFAULT '{}',
  error_text TEXT
);

CREATE INDEX IF NOT EXISTS idx_projects_workspace ON projects(workspace_id);
CREATE INDEX IF NOT EXISTS idx_threads_project ON threads(project_id);
CREATE INDEX IF NOT EXISTS idx_messages_thread_sequence ON messages(thread_id, sequence_no);
CREATE INDEX IF NOT EXISTS idx_memory_project_created ON memory_entries(project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_chunks_project ON chunks(project_id);
CREATE INDEX IF NOT EXISTS idx_chunks_thread ON chunks(thread_id);
`;

export const V2_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS branches (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id),
  path_role TEXT NOT NULL CHECK(path_role IN ('canonical','alternate','orphan','unknown')),
  lifecycle_state TEXT NOT NULL CHECK(lifecycle_state IN ('active','superseded','abandoned','unknown')),
  root_provider_node_id TEXT,
  current_provider_node_id TEXT,
  source_import_run_id TEXT REFERENCES ingest_runs(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(thread_id, id)
);

CREATE TABLE IF NOT EXISTS provider_nodes (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id),
  provider_node_id TEXT NOT NULL,
  parent_provider_node_id TEXT,
  provider_message_id TEXT,
  message_id TEXT REFERENCES messages(id),
  branch_id TEXT REFERENCES branches(id),
  path_role TEXT NOT NULL CHECK(path_role IN ('canonical','alternate','orphan','unknown')),
  lifecycle_state TEXT NOT NULL CHECK(lifecycle_state IN ('active','superseded','abandoned','unknown')),
  content_fingerprint TEXT,
  source_import_run_id TEXT REFERENCES ingest_runs(id),
  source_locator TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(thread_id, provider_node_id)
);

CREATE TABLE IF NOT EXISTS content_parts (
  id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL REFERENCES messages(id),
  ordinal INTEGER NOT NULL,
  part_type TEXT NOT NULL,
  text_content TEXT,
  reference TEXT,
  structured_json TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  UNIQUE(message_id, ordinal)
);

CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  thread_id TEXT REFERENCES threads(id),
  message_id TEXT REFERENCES messages(id),
  source TEXT NOT NULL,
  external_id TEXT,
  name TEXT NOT NULL,
  media_type TEXT,
  local_path TEXT,
  checksum TEXT,
  source_locator TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  UNIQUE(project_id, source, external_id)
);

CREATE TABLE IF NOT EXISTS import_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ingest_run_id TEXT NOT NULL REFERENCES ingest_runs(id),
  item_type TEXT NOT NULL,
  external_id TEXT,
  outcome TEXT NOT NULL,
  reason_code TEXT,
  detail_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS memory_supersessions (
  previous_memory_entry_id TEXT NOT NULL REFERENCES memory_entries(id),
  superseding_memory_entry_id TEXT NOT NULL REFERENCES memory_entries(id),
  created_at TEXT NOT NULL,
  PRIMARY KEY(previous_memory_entry_id, superseding_memory_entry_id)
);

CREATE INDEX IF NOT EXISTS idx_branches_thread_role ON branches(thread_id, path_role);
CREATE INDEX IF NOT EXISTS idx_provider_nodes_thread_node ON provider_nodes(thread_id, provider_node_id);
CREATE INDEX IF NOT EXISTS idx_provider_nodes_run ON provider_nodes(source_import_run_id);
CREATE INDEX IF NOT EXISTS idx_content_parts_message ON content_parts(message_id, ordinal);
CREATE INDEX IF NOT EXISTS idx_import_items_run ON import_items(ingest_run_id);
`;

export const V3_SCHEMA_SQL = `
CREATE INDEX IF NOT EXISTS idx_messages_thread_path_role
  ON messages(thread_id, path_role, sequence_no);
`;
