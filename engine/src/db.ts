import { DatabaseSync } from "node:sqlite";

export const SCHEMA_VERSION = 6;
/** The reader version this engine writes to meta; a later engine may refuse databases newer than it can read. */
export const READER_VERSION = 1;

export const MIGRATION_1 = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE tasks (
  id INTEGER PRIMARY KEY, title TEXT NOT NULL, type TEXT NOT NULL, goal TEXT NOT NULL,
  done_check TEXT NOT NULL, status TEXT NOT NULL, branch TEXT NOT NULL, cwd TEXT NOT NULL,
  base_sha TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE task_bindings (
  task_id INTEGER NOT NULL REFERENCES tasks(id), session_id TEXT NOT NULL, agent_id TEXT,
  role TEXT NOT NULL, bound_at TEXT NOT NULL
);
CREATE TABLE steps (
  task_id INTEGER NOT NULL REFERENCES tasks(id), name TEXT NOT NULL, ordinal INTEGER NOT NULL,
  status TEXT NOT NULL, done_at TEXT, PRIMARY KEY (task_id, name)
);
CREATE TABLE evidence (
  id INTEGER PRIMARY KEY, task_id INTEGER NOT NULL REFERENCES tasks(id), step TEXT NOT NULL,
  kind TEXT NOT NULL, ok INTEGER NOT NULL, payload_json TEXT NOT NULL,
  recorded_by TEXT NOT NULL, recorded_at TEXT NOT NULL
);
CREATE TABLE approvals (
  id INTEGER PRIMARY KEY, task_id INTEGER REFERENCES tasks(id), action TEXT NOT NULL,
  command TEXT NOT NULL, decision TEXT NOT NULL, by TEXT NOT NULL, at TEXT NOT NULL
);
CREATE TABLE events (
  id INTEGER PRIMARY KEY, at TEXT NOT NULL, actor TEXT NOT NULL, kind TEXT NOT NULL,
  task_id INTEGER, payload_json TEXT NOT NULL
);
`;

export const MIGRATION_2 = `
CREATE TABLE handovers (
  id INTEGER PRIMARY KEY, kind TEXT NOT NULL, task_id INTEGER REFERENCES tasks(id),
  from_session TEXT NOT NULL, created_at TEXT NOT NULL, auto INTEGER NOT NULL, body_json TEXT NOT NULL,
  consumed_by TEXT, consumed_at TEXT
);
`;

export const MIGRATION_3 = `
CREATE TABLE code_queries (
  id INTEGER PRIMARY KEY, task_id INTEGER REFERENCES tasks(id), tool TEXT NOT NULL,
  input TEXT NOT NULL, result_json TEXT NOT NULL, ok INTEGER NOT NULL, auto INTEGER NOT NULL,
  graph_version TEXT, checkout TEXT NOT NULL, recorded_by TEXT NOT NULL, at TEXT NOT NULL
);
CREATE TABLE duplicates (
  id INTEGER PRIMARY KEY, task_id INTEGER NOT NULL REFERENCES tasks(id), commit_sha TEXT NOT NULL,
  new_symbol TEXT NOT NULL, new_file TEXT NOT NULL, new_line INTEGER NOT NULL,
  existing_symbol TEXT NOT NULL, existing_file TEXT NOT NULL, existing_line INTEGER NOT NULL,
  status TEXT NOT NULL, reason TEXT, closed_by TEXT, found_at TEXT NOT NULL, closed_at TEXT,
  UNIQUE (task_id, new_file, new_symbol, existing_file, existing_symbol)
);
CREATE INDEX events_kind_task_actor ON events(kind, task_id, actor);
CREATE INDEX code_queries_task_actor ON code_queries(task_id, recorded_by);
`;

/** Handovers record the checkout (worktree top level) they were saved from, so offers stay in their own worktree. */
export const MIGRATION_4 = `
ALTER TABLE handovers ADD COLUMN checkout TEXT;
`;

/** Phase 6: parent and group on tasks, plan areas and dependencies, overlap accepts, file and helper claims with grants. */
export const MIGRATION_5 = `
ALTER TABLE tasks ADD COLUMN parent_id INTEGER REFERENCES tasks(id);
ALTER TABLE tasks ADD COLUMN task_group TEXT;
CREATE TABLE task_areas (task_id INTEGER NOT NULL REFERENCES tasks(id), path TEXT NOT NULL, PRIMARY KEY (task_id, path));
CREATE TABLE task_deps (task_id INTEGER NOT NULL REFERENCES tasks(id), depends_on INTEGER NOT NULL REFERENCES tasks(id), PRIMARY KEY (task_id, depends_on));
CREATE TABLE plan_items (task_id INTEGER NOT NULL REFERENCES tasks(id), adds TEXT NOT NULL, PRIMARY KEY (task_id, adds));
CREATE TABLE overlap_accepts (a INTEGER NOT NULL REFERENCES tasks(id), b INTEGER NOT NULL REFERENCES tasks(id), reason TEXT NOT NULL, by TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (a, b));
CREATE TABLE claims (id INTEGER PRIMARY KEY, task_id INTEGER NOT NULL REFERENCES tasks(id), kind TEXT NOT NULL, target TEXT NOT NULL, status TEXT NOT NULL, at TEXT NOT NULL, released_at TEXT);
CREATE UNIQUE INDEX claims_active ON claims(kind, target) WHERE status = 'active';
CREATE TABLE claim_grants (id INTEGER PRIMARY KEY, claim_id INTEGER NOT NULL REFERENCES claims(id), task_id INTEGER NOT NULL REFERENCES tasks(id), path TEXT NOT NULL, reason TEXT NOT NULL, by TEXT NOT NULL, at TEXT NOT NULL, outcome TEXT, outcome_at TEXT);
CREATE INDEX claim_grants_task_path ON claim_grants(task_id, path);
`;

/** Phase 7: the feature a task belongs to (workspace mode), and the reader version. */
export const MIGRATION_6 = `
ALTER TABLE tasks ADD COLUMN feature_key TEXT;
INSERT OR REPLACE INTO meta (key, value) VALUES ('reader_version', '1');
`;

const MIGRATIONS = [MIGRATION_1, MIGRATION_2, MIGRATION_3, MIGRATION_4, MIGRATION_5, MIGRATION_6];

/** How long a statement waits on another writer before SQLite gives up. The hook shortens it so a retry still fits its time limit. */
export const busy = { timeoutMs: 5000 };

/** Open (creating if needed) the state database, apply pragmas and pending migrations. */
export function openDb(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA busy_timeout=${busy.timeoutMs}`);
  db.exec("PRAGMA journal_mode=WAL");
  db.exec("PRAGMA foreign_keys=ON");
  const hasMeta = db.prepare("SELECT 1 FROM sqlite_master WHERE name='meta'").get();
  let current = 0;
  if (hasMeta) {
    const row = db.prepare("SELECT value FROM meta WHERE key='schema_version'").get() as { value: string } | undefined;
    current = row ? Number(row.value) : 0;
  }
  for (let v = current; v < MIGRATIONS.length; v++) {
    db.exec("BEGIN IMMEDIATE");
    try {
      // Re-check under the write lock: another process may have migrated meanwhile.
      const has = db.prepare("SELECT 1 FROM sqlite_master WHERE name='meta'").get();
      const row = has ? db.prepare("SELECT value FROM meta WHERE key='schema_version'").get() as { value: string } | undefined : undefined;
      if (!row || Number(row.value) <= v) {
        db.exec(MIGRATIONS[v]);
        db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)").run(String(v + 1));
      }
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
  return db;
}
