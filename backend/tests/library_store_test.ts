import { assertEquals } from "@std/assert";
import { join } from "@std/path";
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
