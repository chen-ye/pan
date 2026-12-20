import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { ensureDir } from "@std/fs";
import { dirname, join } from "@std/path";
import {
  LibraryService,
  MoveValidationError,
  resolveMoveUploadDestination,
} from "../src/services/library.ts";
import { LibraryStore } from "../src/services/libraryStore.ts";

async function exists(filePath: string): Promise<boolean> {
  try {
    await Deno.stat(filePath);
    return true;
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) return false;
    throw err;
  }
}

Deno.test("resolveMoveUploadDestination - maps valid NVR-* sources to NVR-upload", () => {
  assertEquals(
    resolveMoveUploadDestination(
      "NVR-unknown/Backyard/2026/06/13/Backyard_00_20260613140906.mp4",
    ),
    "NVR-upload/Backyard/2026/06/13/Backyard_00_20260613140906.mp4",
  );
  assertEquals(resolveMoveUploadDestination("NVR-blank/clip.mp4"), "NVR-upload/clip.mp4");
  assertEquals(
    resolveMoveUploadDestination("NVR-unprocessed/Front/clip.mp4"),
    "NVR-upload/Front/clip.mp4",
  );
  assertEquals(
    resolveMoveUploadDestination("NVR-detected/Front/clip.mp4"),
    "NVR-upload/Front/clip.mp4",
  );
});

Deno.test("resolveMoveUploadDestination - rejects invalid and NVR-upload sources", () => {
  assertThrows(
    () => resolveMoveUploadDestination("NVR-upload/Backyard/clip.mp4"),
    MoveValidationError,
    "Video is already in NVR-upload",
  );
  assertThrows(
    () => resolveMoveUploadDestination("NVR-/clip.mp4"),
    MoveValidationError,
    "Invalid source directory",
  );
  assertThrows(
    () => resolveMoveUploadDestination("other/clip.mp4"),
    MoveValidationError,
    "Invalid source directory",
  );
  assertThrows(
    () => resolveMoveUploadDestination("clip.mp4"),
    MoveValidationError,
    "Invalid source directory",
  );
  assertThrows(
    () => resolveMoveUploadDestination("/NVR-unknown/clip.mp4"),
    MoveValidationError,
    "Invalid path",
  );
  assertThrows(
    () => resolveMoveUploadDestination("NVR-unknown/../NVR-upload/clip.mp4"),
    MoveValidationError,
    "Invalid path",
  );
  assertThrows(
    () => resolveMoveUploadDestination("NVR-unknown\\clip.mp4"),
    MoveValidationError,
    "Invalid path",
  );
  assertThrows(
    () => resolveMoveUploadDestination(""),
    MoveValidationError,
    "Invalid path",
  );
});

Deno.test("LibraryService.moveVideo - moves video and JSON sidecars, removes stale m3u8, invalidates cache, and updates store", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "pan_move_test_" });
  const dbPath = join(tempDir, "library.db");
  const invalidated: Array<{ relPath: string; fullPath?: string }> = [];
  const service = new LibraryService({
    dbPath,
    dataDir: tempDir,
    m3u8: {
      invalidate(relVideoPath: string, fullVideoPath?: string) {
        invalidated.push({ relPath: relVideoPath, fullPath: fullVideoPath });
      },
    },
  });

  try {
    const srcRelPath = "NVR-unknown/Backyard/2026/06/13/Backyard_00_20260613140906.mp4";
    const destRelPath = "NVR-upload/Backyard/2026/06/13/Backyard_00_20260613140906.mp4";
    const fullSrcPath = join(tempDir, srcRelPath);
    const fullDestPath = join(tempDir, destRelPath);
    const legacySrcJson =
      join(tempDir, "NVR-unknown/Backyard/2026/06/13/Backyard_00_20260613140906.json");
    const legacyDestJson =
      join(tempDir, "NVR-upload/Backyard/2026/06/13/Backyard_00_20260613140906.json");

    await ensureDir(dirname(fullSrcPath));
    await ensureDir(dirname(fullDestPath));

    await Deno.writeTextFile(fullSrcPath, "video-bytes");
    await Deno.writeTextFile(
      `${fullSrcPath}.json`,
      JSON.stringify({
        images: [{ detections: [{ category: "1", conf: 0.9, bbox: [0.1, 0.2, 0.3, 0.4] }] }],
      }),
    );
    await Deno.writeTextFile(legacySrcJson, JSON.stringify({ legacy: true }));
    await Deno.writeTextFile(`${fullSrcPath}.m3u8`, "#EXTM3U\nstale-src\n");
    await Deno.writeTextFile(`${fullDestPath}.m3u8`, "#EXTM3U\nstale-dest\n");

    const loaded = await service.getVideo(srcRelPath);
    assertEquals(loaded?.state, "annotated");
    assertEquals(loaded?.classifications, ["animal"]);

    const movedTo = await service.moveVideo(srcRelPath);
    assertEquals(movedTo, destRelPath);

    // Source files removed; video and both JSON sidecars moved; both .m3u8 files removed
    assertEquals(await exists(fullSrcPath), false);
    assertEquals(await exists(`${fullSrcPath}.json`), false);
    assertEquals(await exists(legacySrcJson), false);
    assertEquals(await exists(`${fullSrcPath}.m3u8`), false);

    assertEquals(await exists(fullDestPath), true);
    assertEquals(await exists(`${fullDestPath}.json`), true);
    assertEquals(await exists(legacyDestJson), true);
    assertEquals(await exists(`${fullDestPath}.m3u8`), false);

    // Cache invalidation called for both source and destination
    assertEquals(invalidated, [
      { relPath: srcRelPath, fullPath: fullSrcPath },
      { relPath: destRelPath, fullPath: fullDestPath },
    ]);

    // In-memory library state updated
    const videos = service.getVideos();
    assertEquals(videos.length, 1);
    assertEquals(videos[0].path, destRelPath);
    assertEquals(videos[0].state, "annotated");
    assertEquals(videos[0].classifications, ["Upload", "animal"]);

    // SQLite store updated
    const verifyStore = new LibraryStore(dbPath);
    try {
      const entries = verifyStore.loadAll();
      assertEquals(entries.has(srcRelPath), false);
      const destEntry = entries.get(destRelPath);
      assertEquals(destEntry?.state, "annotated");
      assertEquals(destEntry?.classifications, ["Upload", "animal"]);
    } finally {
      verifyStore.close();
    }

    // Moving again from NVR-upload is rejected
    await assertRejects(
      () => service.moveVideo(destRelPath),
      MoveValidationError,
      "Video is already in NVR-upload",
    );
  } finally {
    service.close();
    await Deno.remove(tempDir, { recursive: true });
  }
});
