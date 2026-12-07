import type { ClientDatabase, SqlValue } from './database';

export const BLOB_COMMIT_REFS = '_syncular_blob_commit_refs';
export const OUTBOX_TABLE = '_syncular_outbox';
export const OUTBOX_IMAGES = '_syncular_outbox_before_images';
export const OUTCOMES_TABLE = '_syncular_commit_outcomes';
export const RETAINED_ROWS = '_syncular_failed_rows';

export function createLocalTable(
  db: ClientDatabase,
  name: string,
  columns: string,
): void {
  db.exec(`CREATE TABLE IF NOT EXISTS ${name}(${columns})`);
}

export function createLocalIndex(
  db: ClientDatabase,
  table: string,
  suffix: string,
  columns: string,
): void {
  db.exec(
    `CREATE INDEX IF NOT EXISTS ${table}_${suffix} ON ${table}(${columns})`,
  );
}

/** Add missing columns and return the columns present before migration. */
export function addLocalColumns(
  db: ClientDatabase,
  table: string,
  definitions: readonly string[],
): ReadonlySet<SqlValue | undefined> {
  const columns = new Set(
    db.query(`PRAGMA table_info(${table})`).map((row) => row.name),
  );
  for (const definition of definitions) {
    if (!columns.has(definition.split(' ')[0]))
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${definition}`);
  }
  return columns;
}

export function ensureFailedOverlaySchema(db: ClientDatabase): void {
  createLocalTable(
    db,
    RETAINED_ROWS,
    'commit_id TEXT NOT NULL,idx INTEGER NOT NULL,tbl TEXT NOT NULL,id TEXT NOT NULL,at INTEGER NOT NULL,op TEXT NOT NULL,intent TEXT,base TEXT,version INTEGER,unique_conflicts TEXT,commit_seq INTEGER,sealed TEXT,PRIMARY KEY(commit_id,idx)',
  );
  addLocalColumns(db, RETAINED_ROWS, [
    'unique_conflicts TEXT',
    'commit_seq INTEGER',
    'sealed TEXT',
  ]);
  createLocalIndex(db, RETAINED_ROWS, 'row', 'tbl,id');
}
