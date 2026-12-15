import { assertEquals } from "@std/assert";
import { join } from "@std/path";
import { DatabaseSync } from "node:sqlite";
import { LibraryStore, type VideoEntry } from "../src/services/libraryStore.ts";

function makeEntry(overrides: Partial<VideoEntry> & { path: string; size: number }): VideoEntry {
  const name = overrides.path.split("/").pop() || overrides.path;
  return {
    name,
    fullPath: `/data/${overrides.path}`,
    mtime: 1_700_000_000_000,
    ...overrides,
  };
}

Deno.test("LibraryStore - bootstraps once from legacy JSON and normalizes category IDs", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "pan_store_test_" });
  const legacyPath = join(tempDir, ".pan_library_cache.json");
  const dbPath = join(tempDir, "nested", "library.db");
  const store = new LibraryStore(dbPath);

  try {
    await Deno.writeTextFile(
      legacyPath,
      JSON.stringify([
        {
          path: "NVR-blank/clip_a.mp4",
          name: "clip_a.mp4",
          fullPath: "/data/NVR-blank/clip_a.mp4",
          size: 500,
          mtime: 1234,
          processed: true,
          state: "blank",
          stride: 1,
          classifications: ["1", "Upload"],
        },
      ]),
    );

    const inserted = await store.bootstrapFromLegacyJson(legacyPath);
    assertEquals(inserted, 1);
    assertEquals(store.count(), 1);

    const loaded = store.loadAll().get("NVR-blank/clip_a.mp4");
    assertEquals(loaded?.state, "blank");
    assertEquals(loaded?.classifications, ["animal", "Upload"]);

    // Second run is idempotent once rows exist
    const secondRun = await store.bootstrapFromLegacyJson(legacyPath);
    assertEquals(secondRun, 0);
  } finally {
    store.close();
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("LibraryStore - syncLibrary upserts, prunes stale rows, and persists enrichments", () => {
  const store = new LibraryStore(":memory:");
  try {
    store.syncLibrary([
      makeEntry({ path: "stale.mp4", size: 999, state: "unprocessed", processed: false }),
      makeEntry({ path: "keep.mp4", size: 400 }),
    ]);
    assertEquals(store.count(), 2);

    store.syncLibrary([
      makeEntry({ path: "keep.mp4", size: 400 }),
      makeEntry({ path: "added.mp4", size: 200 }),
    ]);
    assertEquals(store.count(), 2);
    assertEquals(store.loadAll().has("stale.mp4"), false);

    store.upsertEntry(
      makeEntry({
        path: "keep.mp4",
        size: 400,
        processed: true,
        state: "blank",
        stride: 1,
        classifications: [],
      }),
    );
    const updated = store.loadAll().get("keep.mp4");
    assertEquals(updated?.state, "blank");
    assertEquals(updated?.processed, true);

    store.deletePath("added.mp4");
    assertEquals(store.count(), 1);
  } finally {
    store.close();
  }
});

Deno.test("LibraryStore - returns SQL priority queues in exact order", () => {
  const store = new LibraryStore(":memory:");
  try {
    store.syncLibrary([
      makeEntry({ path: "NVR-unprocessed/huge_unknown.mp4", size: 9000 }),
      makeEntry({ path: "NVR-unprocessed/small_blank.mp4", size: 300, state: "blank", processed: true }),
      makeEntry({ path: "NVR-blank/med_blank_dir.mp4", size: 1200 }),
      makeEntry({ path: "NVR-blank/big_blank.mp4", size: 5000, state: "blank", processed: true }),
      makeEntry({ path: "NVR-unprocessed/cand_small.mp4", size: 400, state: "candidate", processed: true }),
      makeEntry({ path: "NVR-unprocessed/cand_big.mp4", size: 1500, state: "candidate", processed: true }),
      makeEntry({ path: "NVR-unprocessed/unproc.mp4", size: 2500, state: "unprocessed", processed: false }),
      makeEntry({ path: "NVR-unprocessed/detected.mp4", size: 3500, state: "detected", processed: true }),
      makeEntry({ path: "NVR-upload/annotated.mp4", size: 4500, state: "annotated", processed: true }),
    ]);

    assertEquals(
      store.getKnownBlanksBySize().map((entry) => entry.path),
      [
        "NVR-blank/big_blank.mp4",
        "NVR-blank/med_blank_dir.mp4",
        "NVR-unprocessed/small_blank.mp4",
      ],
    );

    assertEquals(
      store.getUnenrichedBySize().map((entry) => entry.path),
      ["NVR-unprocessed/huge_unknown.mp4"],
    );

    assertEquals(
      store.getTier2BySize().map((entry) => entry.path),
      [
        "NVR-unprocessed/cand_big.mp4",
        "NVR-unprocessed/cand_small.mp4",
        "NVR-unprocessed/unproc.mp4",
        "NVR-unprocessed/detected.mp4",
        "NVR-upload/annotated.mp4",
      ],
    );
  } finally {
    store.close();
  }
});

Deno.test("LibraryStore - migrates legacy schema without json_mtime and computes state counts", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "pan_store_mig_" });
  const dbPath = join(tempDir, "legacy.db");

  try {
    // Seed a legacy DB without json_mtime column
    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec(`
      CREATE TABLE videos (
        path TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        full_path TEXT NOT NULL,
        size INTEGER NOT NULL,
        mtime INTEGER NOT NULL,
        duration REAL,
        processed INTEGER,
        state TEXT,
        stride INTEGER,
        classifications TEXT
      );
      INSERT INTO videos (path, name, full_path, size, mtime, processed, state, stride, classifications)
      VALUES ('NVR-blank/legacy.mp4', 'legacy.mp4', '/data/NVR-blank/legacy.mp4', 1000, 123, 1, 'blank', 1, '[]');
    `);
    legacyDb.close();

    const store = new LibraryStore(dbPath);
    try {
      const migratedRow = store.loadAll().get("NVR-blank/legacy.mp4");
      assertEquals(migratedRow?.state, "blank");
      assertEquals(migratedRow?.jsonMtime, undefined);

      store.syncLibrary([
        makeEntry({
          path: "NVR-blank/legacy.mp4",
          size: 1000,
          processed: true,
          state: "blank",
          jsonMtime: 555_000,
        }),
        makeEntry({ path: "NVR-blank/dir_only_blank.mp4", size: 900 }),
        makeEntry({ path: "NVR-unprocessed/u1.mp4", size: 800 }),
        makeEntry({ path: "NVR-unprocessed/u2.mp4", size: 700, processed: false, state: "unprocessed" }),
        makeEntry({ path: "NVR-unprocessed/c1.mp4", size: 600, processed: true, state: "candidate" }),
        makeEntry({ path: "NVR-unprocessed/d1.mp4", size: 500, processed: true, state: "detected" }),
        makeEntry({ path: "NVR-upload/a1.mp4", size: 400, processed: true, state: "annotated" }),
      ]);

      assertEquals(store.loadAll().get("NVR-blank/legacy.mp4")?.jsonMtime, 555_000);
      assertEquals(store.getStateCounts(), {
        totalVideos: 7,
        knownBlanks: 2,
        unenrichedCount: 2,
        unplayableCount: 0,
        byState: {
          blank: 1,
          unprocessed: 1,
          candidate: 1,
          detected: 1,
          annotated: 1,
          unenriched: 2,
        },
      });

      // Mark one blank and one tier-2 entry unplayable -> excluded from queues & counted
      store.markUnplayable("NVR-blank/dir_only_blank.mp4", true);
      store.markUnplayable("NVR-unprocessed/u1.mp4", true);
      assertEquals(store.getUnplayableCount(), 2);
      assertEquals(
        store.getKnownBlanksBySize().map((entry) => entry.path),
        ["NVR-blank/legacy.mp4"],
      );
      assertEquals(store.getUnenrichedBySize(), []);
      assertEquals(store.getStateCounts().knownBlanks, 1);
      assertEquals(store.getStateCounts().unplayableCount, 2);
    } finally {
      store.close();
    }
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});
