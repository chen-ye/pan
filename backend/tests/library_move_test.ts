import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { ensureDir } from "@std/fs";
import { dirname, join } from "@std/path";
import {
  createThumbnailQuiescer,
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
  const quiesceEvents: string[] = [];
  const service = new LibraryService({
    dbPath,
    dataDir: tempDir,
    m3u8: {
      invalidate(relVideoPath: string, fullVideoPath?: string) {
        invalidated.push({ relPath: relVideoPath, fullPath: fullVideoPath });
      },
    },
    quiescer: {
      quiesce(relPath: string) {
        quiesceEvents.push(`quiesce:${relPath}`);
        return Promise.resolve();
      },
      release(relPath: string) {
        quiesceEvents.push(`release:${relPath}`);
        return Promise.resolve();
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
    assertEquals(quiesceEvents, [
      `quiesce:${srcRelPath}`,
      `release:${srcRelPath}`,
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

    // Moving again from NVR-upload is rejected without calling quiesce
    quiesceEvents.length = 0;
    await assertRejects(
      () => service.moveVideo(destRelPath),
      MoveValidationError,
      "Video is already in NVR-upload",
    );
    assertEquals(quiesceEvents, []);
  } finally {
    service.close();
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("LibraryService.moveVideo - releases quiesce when source file is missing", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "pan_move_missing_" });
  const dbPath = join(tempDir, "library.db");
  const quiesceEvents: string[] = [];
  const service = new LibraryService({
    dbPath,
    dataDir: tempDir,
    m3u8: { invalidate() {} },
    quiescer: {
      quiesce(relPath: string) {
        quiesceEvents.push(`quiesce:${relPath}`);
        return Promise.resolve();
      },
      release(relPath: string) {
        quiesceEvents.push(`release:${relPath}`);
        return Promise.resolve();
      },
    },
  });

  try {
    const missingPath = "NVR-unprocessed/Backyard/missing.mp4";
    await assertRejects(
      () => service.moveVideo(missingPath),
      Deno.errors.NotFound,
    );
    assertEquals(quiesceEvents, [
      `quiesce:${missingPath}`,
      `release:${missingPath}`,
    ]);
  } finally {
    service.close();
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("LibraryService.deleteVideo - quiesces before remove and releases on success and failure", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "pan_delete_quiesce_" });
  const dbPath = join(tempDir, "library.db");
  const targetRelPath = "NVR-unprocessed/Backyard/clip.mp4";
  const targetFullPath = join(tempDir, targetRelPath);
  const events: string[] = [];

  const service = new LibraryService({
    dbPath,
    dataDir: tempDir,
    m3u8: { invalidate() {} },
    quiescer: {
      async quiesce(relPath: string) {
        events.push(`quiesce:${relPath}:exists=${await exists(targetFullPath)}`);
      },
      async release(relPath: string) {
        events.push(`release:${relPath}:exists=${await exists(targetFullPath)}`);
      },
    },
  });

  try {
    await ensureDir(dirname(targetFullPath));
    await Deno.writeTextFile(targetFullPath, "bytes");

    await service.deleteVideo(targetRelPath);
    assertEquals(events, [
      `quiesce:${targetRelPath}:exists=true`,
      `release:${targetRelPath}:exists=false`,
    ]);

    events.length = 0;
    await assertRejects(
      () => service.deleteVideo(targetRelPath),
      Deno.errors.NotFound,
    );
    assertEquals(events, [
      `quiesce:${targetRelPath}:exists=false`,
      `release:${targetRelPath}:exists=false`,
    ]);
  } finally {
    service.close();
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("createThumbnailQuiescer - sends POST cancel/release payloads and swallows errors", async () => {
  const requests: Array<{ url: string; method?: string; body?: unknown }> = [];
  let cancelCount = 0;

  const quiescer = createThumbnailQuiescer("http://thumbnail:8080/", (input, init) => {
    const bodyText = typeof init?.body === "string" ? init.body : undefined;
    requests.push({
      url: String(input),
      method: init?.method,
      body: bodyText ? JSON.parse(bodyText) : undefined,
    });
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("{}"));
        controller.close();
      },
      cancel() {
        cancelCount += 1;
      },
    });
    return Promise.resolve(new Response(stream, { status: 200 }));
  });

  await quiescer.quiesce("NVR-unprocessed/Backyard/clip.mp4");
  await quiescer.release("NVR-unprocessed/Backyard/clip.mp4");

  assertEquals(requests, [
    {
      url: "http://thumbnail:8080/cancel",
      method: "POST",
      body: {
        path: "NVR-unprocessed/Backyard/clip.mp4",
        hold_seconds: 10,
        drain_timeout: 2,
      },
    },
    {
      url: "http://thumbnail:8080/cancel/release",
      method: "POST",
      body: {
        path: "NVR-unprocessed/Backyard/clip.mp4",
      },
    },
  ]);
  assertEquals(cancelCount, 2);

  const failingQuiescer = createThumbnailQuiescer("http://thumbnail:8080", () => {
    return Promise.reject(new Error("connection refused"));
  });
  await failingQuiescer.quiesce("NVR-unprocessed/Backyard/clip.mp4");
  await failingQuiescer.release("NVR-unprocessed/Backyard/clip.mp4");
});
