import { ensureDirSync } from "@std/fs";
import { dirname } from "@std/path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { DEFAULT_DETECTION_CATEGORIES } from "../utils.ts";

export type VideoState =
  | "unprocessed"
  | "candidate"
  | "blank"
  | "detected"
  | "annotated";

export interface VideoEntry {
  path: string;
  name: string;
  fullPath: string;
  size: number;
  mtime: number;
  jsonMtime?: number;
  duration?: number;
  processed?: boolean;
  state?: VideoState;
  stride?: number;
  classifications?: string[];
  unplayable?: boolean;
}

export interface LibraryStateCounts {
  totalVideos: number;
  knownBlanks: number;
  unenrichedCount: number;
  unplayableCount: number;
  byState: Record<VideoState | "unenriched", number>;
}

const VALID_VIDEO_STATES = new Set<string>([
  "unprocessed",
  "candidate",
  "blank",
  "detected",
  "annotated",
]);

function normalizeClassifications(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.map((item) => {
    const str = String(item);
    return DEFAULT_DETECTION_CATEGORIES[str] || str;
  });
}

function parseState(raw: unknown): VideoState | undefined {
  if (typeof raw !== "string") return undefined;
  return VALID_VIDEO_STATES.has(raw) ? (raw as VideoState) : undefined;
}

function rowToVideoEntry(row: Record<string, unknown>): VideoEntry {
  const entry: VideoEntry = {
    path: String(row.path ?? ""),
    name: String(row.name ?? ""),
    fullPath: String(row.full_path ?? ""),
    size: Number(row.size ?? 0),
    mtime: Number(row.mtime ?? 0),
  };

  if (typeof row.json_mtime === "number") {
    entry.jsonMtime = row.json_mtime;
  }
  if (typeof row.duration === "number") {
    entry.duration = row.duration;
  }
  if (typeof row.processed === "number") {
    entry.processed = row.processed === 1;
  }
  const parsedState = parseState(row.state);
  if (parsedState !== undefined) {
    entry.state = parsedState;
  }
  if (typeof row.stride === "number") {
    entry.stride = row.stride;
  }
  if (typeof row.classifications === "string" && row.classifications.length > 0) {
    try {
      const parsed = JSON.parse(row.classifications) as unknown;
      const normalized = normalizeClassifications(parsed);
      if (normalized) {
        entry.classifications = normalized;
      }
    } catch {
      // Ignore malformed classifications JSON
    }
  }
  if (row.unplayable === 1) {
    entry.unplayable = true;
  }
  return entry;
}

/** Local NVMe SQLite store for video library metadata and prioritized seeder queries. */
export class LibraryStore {
  private readonly db: DatabaseSync;
  private readonly upsertStmt: StatementSync;
  private readonly deleteStmt: StatementSync;
  private readonly countStmt: StatementSync;
  private readonly loadAllStmt: StatementSync;
  private readonly listPathsStmt: StatementSync;
  private readonly knownBlanksStmt: StatementSync;
  private readonly unenrichedStmt: StatementSync;
  private readonly tier2Stmt: StatementSync;
  private readonly stateCountsStmt: StatementSync;
  private readonly knownBlanksCountStmt: StatementSync;
  private readonly markUnplayableStmt: StatementSync;
  private readonly unplayableCountStmt: StatementSync;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      ensureDirSync(dirname(dbPath));
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS videos (
        path TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        full_path TEXT NOT NULL,
        size INTEGER NOT NULL,
        mtime INTEGER NOT NULL,
        json_mtime INTEGER,
        duration REAL,
        processed INTEGER,
        state TEXT,
        stride INTEGER,
        classifications TEXT,
        unplayable INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_videos_state_size ON videos(state, size DESC);
      CREATE INDEX IF NOT EXISTS idx_videos_size ON videos(size DESC);
    `);

    const columns = this.db.prepare("PRAGMA table_info(videos)").all() as Array<
      Record<string, unknown>
    >;
    if (!columns.some((col) => col.name === "json_mtime")) {
      this.db.exec("ALTER TABLE videos ADD COLUMN json_mtime INTEGER");
    }
    if (!columns.some((col) => col.name === "unplayable")) {
      this.db.exec("ALTER TABLE videos ADD COLUMN unplayable INTEGER NOT NULL DEFAULT 0");
    }

    this.upsertStmt = this.db.prepare(`
      INSERT INTO videos (
        path, name, full_path, size, mtime, json_mtime, duration, processed, state, stride, classifications, unplayable
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(path) DO UPDATE SET
        name = excluded.name,
        full_path = excluded.full_path,
        size = excluded.size,
        mtime = excluded.mtime,
        json_mtime = excluded.json_mtime,
        duration = COALESCE(excluded.duration, videos.duration),
        processed = excluded.processed,
        state = excluded.state,
        stride = excluded.stride,
        classifications = excluded.classifications,
        unplayable = excluded.unplayable
    `);
    this.deleteStmt = this.db.prepare("DELETE FROM videos WHERE path = ?");
    this.countStmt = this.db.prepare("SELECT COUNT(*) AS cnt FROM videos");
    this.loadAllStmt = this.db.prepare("SELECT * FROM videos");
    this.listPathsStmt = this.db.prepare("SELECT path FROM videos");
    this.knownBlanksStmt = this.db.prepare(`
      SELECT * FROM videos
      WHERE (state = 'blank' OR path LIKE 'NVR-blank/%' OR path LIKE '%/NVR-blank/%')
        AND COALESCE(unplayable, 0) = 0
      ORDER BY size DESC
    `);
    this.unenrichedStmt = this.db.prepare(`
      SELECT * FROM videos
      WHERE state IS NULL
        AND path NOT LIKE 'NVR-blank/%'
        AND path NOT LIKE '%/NVR-blank/%'
        AND COALESCE(unplayable, 0) = 0
      ORDER BY size DESC
    `);
    this.tier2Stmt = this.db.prepare(`
      SELECT * FROM videos
      WHERE state IN ('candidate', 'unprocessed', 'detected', 'annotated')
        AND path NOT LIKE 'NVR-blank/%'
        AND path NOT LIKE '%/NVR-blank/%'
        AND COALESCE(unplayable, 0) = 0
      ORDER BY CASE state
        WHEN 'candidate' THEN 1
        WHEN 'unprocessed' THEN 2
        WHEN 'detected' THEN 3
        ELSE 4
      END, size DESC
    `);
    this.stateCountsStmt = this.db.prepare(`
      SELECT state, COUNT(*) AS cnt FROM videos GROUP BY state
    `);
    this.knownBlanksCountStmt = this.db.prepare(`
      SELECT COUNT(*) AS cnt FROM videos
      WHERE (state = 'blank' OR path LIKE 'NVR-blank/%' OR path LIKE '%/NVR-blank/%')
        AND COALESCE(unplayable, 0) = 0
    `);
    this.markUnplayableStmt = this.db.prepare(`
      UPDATE videos SET unplayable = ? WHERE path = ?
    `);
    this.unplayableCountStmt = this.db.prepare(`
      SELECT COUNT(*) AS cnt FROM videos WHERE COALESCE(unplayable, 0) = 1
    `);
  }

  count(): number {
    const row = this.countStmt.get() as Record<string, unknown> | undefined;
    return Number(row?.cnt ?? 0);
  }

  loadAll(): Map<string, VideoEntry> {
    const result = new Map<string, VideoEntry>();
    const rows = this.loadAllStmt.all() as Array<Record<string, unknown>>;
    for (const row of rows) {
      const entry = rowToVideoEntry(row);
      if (entry.path) {
        result.set(entry.path, entry);
      }
    }
    return result;
  }

  async bootstrapFromLegacyJson(legacyJsonPath: string): Promise<number> {
    if (this.count() > 0) return 0;

    let rawText: string;
    try {
      rawText = await Deno.readTextFile(legacyJsonPath);
    } catch {
      return 0;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return 0;
    }
    if (!Array.isArray(parsed) || parsed.length === 0) return 0;

    let inserted = 0;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const item of parsed) {
        if (!item || typeof item !== "object") continue;
        const record = item as Record<string, unknown>;
        if (typeof record.path !== "string" || typeof record.name !== "string") {
          continue;
        }
        const entry: VideoEntry = {
          path: record.path,
          name: record.name,
          fullPath: typeof record.fullPath === "string" && record.fullPath.length > 0
            ? record.fullPath
            : record.path,
          size: Number(record.size ?? 0),
          mtime: Number(record.mtime ?? 0),
          duration: typeof record.duration === "number" ? record.duration : undefined,
          processed: typeof record.processed === "boolean" ? record.processed : undefined,
          state: parseState(record.state),
          stride: typeof record.stride === "number" ? record.stride : undefined,
          classifications: normalizeClassifications(record.classifications),
        };
        this.runUpsert(entry);
        inserted += 1;
      }
      this.db.exec("COMMIT");
      return inserted;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  syncLibrary(entries: ReadonlyArray<VideoEntry>): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const activePaths = new Set<string>();
      for (const entry of entries) {
        activePaths.add(entry.path);
        this.runUpsert(entry);
      }

      const existingRows = this.listPathsStmt.all() as Array<Record<string, unknown>>;
      for (const row of existingRows) {
        const path = String(row.path ?? "");
        if (path && !activePaths.has(path)) {
          this.deleteStmt.run(path);
        }
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  upsertEntry(entry: VideoEntry): void {
    this.runUpsert(entry);
  }

  deletePath(relPath: string): void {
    this.deleteStmt.run(relPath);
  }

  getKnownBlanksBySize(): VideoEntry[] {
    return this.queryEntries(this.knownBlanksStmt);
  }

  getUnenrichedBySize(): VideoEntry[] {
    return this.queryEntries(this.unenrichedStmt);
  }

  getTier2BySize(): VideoEntry[] {
    return this.queryEntries(this.tier2Stmt);
  }

  markUnplayable(relPath: string, unplayable = true): void {
    this.markUnplayableStmt.run(unplayable ? 1 : 0, relPath);
  }

  getUnplayableCount(): number {
    const row = this.unplayableCountStmt.get() as Record<string, unknown> | undefined;
    return Number(row?.cnt ?? 0);
  }

  getStateCounts(): LibraryStateCounts {
    const byState: Record<VideoState | "unenriched", number> = {
      unprocessed: 0,
      candidate: 0,
      blank: 0,
      detected: 0,
      annotated: 0,
      unenriched: 0,
    };
    let totalVideos = 0;

    const rows = this.stateCountsStmt.all() as Array<Record<string, unknown>>;
    for (const row of rows) {
      const count = Number(row.cnt ?? 0);
      totalVideos += count;
      const rawState = row.state;
      if (rawState === null || rawState === undefined) {
        byState.unenriched += count;
      } else {
        const parsed = parseState(rawState);
        if (parsed) {
          byState[parsed] += count;
        } else {
          byState.unenriched += count;
        }
      }
    }

    const blankRow = this.knownBlanksCountStmt.get() as Record<string, unknown> | undefined;
    const knownBlanks = Number(blankRow?.cnt ?? 0);

    return {
      totalVideos,
      knownBlanks,
      unenrichedCount: byState.unenriched,
      unplayableCount: this.getUnplayableCount(),
      byState,
    };
  }

  close(): void {
    this.db.close();
  }

  private runUpsert(entry: VideoEntry): void {
    this.upsertStmt.run(
      entry.path,
      entry.name,
      entry.fullPath,
      entry.size,
      entry.mtime,
      entry.jsonMtime ?? null,
      entry.duration ?? null,
      entry.processed === undefined ? null : entry.processed ? 1 : 0,
      entry.state ?? null,
      entry.stride ?? null,
      entry.classifications ? JSON.stringify(entry.classifications) : null,
      entry.unplayable ? 1 : 0,
    );
  }

  private queryEntries(stmt: StatementSync): VideoEntry[] {
    const rows = stmt.all() as Array<Record<string, unknown>>;
    return rows.map((row) => rowToVideoEntry(row));
  }
}
