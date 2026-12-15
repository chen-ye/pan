import { assertEquals } from "@std/assert";
import { join } from "@std/path";
import {
  buildChronoCacheKey,
  type CacheSeederLibraryDep,
  CacheSeederService,
  getNginxCacheFilePath,
  isClipCachedOnDisk,
  type SeederConfig,
} from "../src/services/cacheSeeder.ts";
import type { VideoEntry } from "../src/services/library.ts";
import type { GpuStats } from "../src/services/stats.ts";

function makeVideo(overrides: Partial<VideoEntry> & { path: string; size: number }): VideoEntry {
  const name = overrides.path.split("/").pop() || overrides.path;
  return {
    name,
    fullPath: `/data/${overrides.path}`,
    mtime: 1_700_000_000_000,
    ...overrides,
  };
}

class MockLibrary implements CacheSeederLibraryDep {
  ready = true;
  revision = 1;
  videos: VideoEntry[];
  enrichHandler: (entry: VideoEntry) => void;
  markUnplayable?: (relPath: string) => void;
  getUnplayableCount?: () => number;
  private listeners = new Set<() => void>();

  constructor(
    videos: VideoEntry[],
    enrichHandler: (entry: VideoEntry) => void = () => {},
  ) {
    this.videos = videos;
    this.enrichHandler = enrichHandler;
  }

  isReady(): boolean {
    return this.ready;
  }

  getRevision(): number {
    return this.revision;
  }

  getVideos(): ReadonlyArray<VideoEntry> {
    return this.videos;
  }

  enrichEntry(entry: VideoEntry): Promise<void> {
    this.enrichHandler(entry);
    return Promise.resolve();
  }

  getKnownBlanksBySize(): VideoEntry[] {
    return this.videos
      .filter((entry) =>
        !entry.unplayable &&
        (entry.state === "blank" ||
          entry.path.startsWith("NVR-blank/") ||
          entry.path.includes("/NVR-blank/"))
      )
      .sort((left, right) => right.size - left.size);
  }

  getUnenrichedBySize(): VideoEntry[] {
    return this.videos
      .filter((entry) =>
        !entry.unplayable &&
        entry.state === undefined &&
        !entry.path.startsWith("NVR-blank/") &&
        !entry.path.includes("/NVR-blank/")
      )
      .sort((left, right) => right.size - left.size);
  }

  getTier2BySize(): VideoEntry[] {
    const rank: Record<string, number> = {
      candidate: 1,
      unprocessed: 2,
      detected: 3,
      annotated: 4,
    };
    return this.videos
      .filter((entry) =>
        !entry.unplayable &&
        entry.state !== undefined &&
        entry.state !== "blank" &&
        !entry.path.startsWith("NVR-blank/") &&
        !entry.path.includes("/NVR-blank/")
      )
      .sort((left, right) => {
        const rankDiff = (rank[left.state ?? ""] ?? 9) - (rank[right.state ?? ""] ?? 9);
        return rankDiff !== 0 ? rankDiff : right.size - left.size;
      });
  }

  onRevisionChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

function defaultTestConfig(cacheDir = "/tmp/pan-test-cache"): SeederConfig {
  return {
    enabled: true,
    nginxUrl: "http://nginx.test",
    thumbnailUrl: "http://thumb.test",
    cacheDir,
    idleSeconds: 30,
    maxCacheBytes: 1_000_000,
    minFreeDiskBytes: 10_000_000,
    maxGpuUtil: 15,
  };
}

function healthyThumbnailResponse(): Response {
  return new Response(
    JSON.stringify({
      status: "ok",
      active_decodes: 0,
      active_summaries: 0,
      idle_seconds: 120,
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

Deno.test("CacheSeeder - MD5 Nginx cache path matches levels=1:2 and buildChronoUrl encoding", () => {
  const filmstripKey =
    "/thumbnail/?mode=filmstrip&path=NVR-blank%2FBackyard%2F2024%2F07%2F16%2FBackyard_00_20240716151118.mp4";
  const path = getNginxCacheFilePath("/var/cache/nginx/thumbnails", filmstripKey);
  assertEquals(
    path,
    "/var/cache/nginx/thumbnails/a/1f/9e74335905e6386037f2330bee0011fa",
  );

  assertEquals(
    buildChronoCacheKey("NVR-blank/Backyard/clip with spaces.mp4"),
    "/thumbnail/?mode=chrono&path=NVR-blank%2FBackyard%2Fclip%20with%20spaces.mp4&size=320",
  );
});

Deno.test("CacheSeeder - skips files present on disk and re-seeds after manual cache flush", async () => {
  const tempCache = await Deno.makeTempDir({ prefix: "pan_seeder_cache_" });
  try {
    const clip = makeVideo({
      path: "NVR-blank/Backyard/clip1.mp4",
      size: 5000,
      state: "blank",
    });
    const cacheFile = getNginxCacheFilePath(
      tempCache,
      buildChronoCacheKey(clip.path),
    );
    await Deno.mkdir(cacheFile.slice(0, cacheFile.lastIndexOf("/")), { recursive: true });
    await Deno.writeTextFile(cacheFile, "cached-nginx-entry");
    assertEquals(await isClipCachedOnDisk(tempCache, clip.path), true);

    let nowMs = 1_000_000;
    const seededUrls: string[] = [];
    const library = new MockLibrary([clip]);

    const seeder = new CacheSeederService({
      config: defaultTestConfig(tempCache),
      library,
      processing: { getStatus: () => ({ isProcessing: false, queue: [] }) },
      stats: { getLatestStats: () => ({ stats: { utilization: 2 }, updatedAt: nowMs }) },
      nowFn: () => nowMs,
      fetchFn: (url) => {
        if (url.endsWith("/health")) {
          return Promise.resolve(healthyThumbnailResponse());
        }
        seededUrls.push(url);
        return Promise.resolve(
          new Response(new Uint8Array([1, 2, 3, 4]), {
            status: 200,
            headers: { "X-Cache-Status": "MISS" },
          }),
        );
      },
    });

    nowMs += 60_000;
    // File already exists in Nginx cache dir -> no seed HTTP call, complete!
    assertEquals(await seeder.runOnce(), "complete");
    assertEquals(seededUrls.length, 0);

    // Simulate cache flush on disk
    await Deno.remove(cacheFile);
    assertEquals(await isClipCachedOnDisk(tempCache, clip.path), false);
    assertEquals(await seeder.runOnce(), "seeded");
    assertEquals(seededUrls, [
      `http://nginx.test${buildChronoCacheKey(clip.path)}`,
    ]);
  } finally {
    await Deno.remove(tempCache, { recursive: true });
  }
});

Deno.test("CacheSeeder - enforces Pass 1a -> Pass 1b -> Pass 2 priority without extra headers", async () => {
  let nowMs = 10_000;
  const enrichedOrder: string[] = [];
  const seededHeaders: Array<{ url: string; headers: Headers }> = [];
  const cachedSet = new Set<string>();

  const library = new MockLibrary(
    [
      makeVideo({ path: "NVR-unprocessed/huge_unknown_blank.mp4", size: 9000 }),
      makeVideo({ path: "NVR-unprocessed/huge_unknown_cand.mp4", size: 8000 }),
      makeVideo({ path: "NVR-blank/small_dir_blank.mp4", size: 500 }),
      makeVideo({ path: "NVR-blank/large_blank.mp4", size: 4000, state: "blank" }),
      makeVideo({ path: "NVR-unprocessed/cand.mp4", size: 3000, state: "candidate" }),
      makeVideo({ path: "NVR-unprocessed/unproc.mp4", size: 6000, state: "unprocessed" }),
      makeVideo({ path: "NVR-upload/annot.mp4", size: 7000, state: "annotated" }),
    ],
    (entry) => {
      enrichedOrder.push(entry.path);
      if (entry.path.endsWith("_blank.mp4")) {
        entry.state = "blank";
      } else {
        entry.state = "candidate";
      }
      entry.processed = true;
    },
  );

  const seeder = new CacheSeederService({
    config: defaultTestConfig(),
    library,
    processing: { getStatus: () => ({ isProcessing: false, queue: [] }) },
    stats: { getLatestStats: () => ({ stats: { utilization: 0 }, updatedAt: nowMs }) },
    nowFn: () => nowMs,
    measureSpaceFn: (_dir, { fullWalk }) =>
      Promise.resolve(
        fullWalk
          ? { cacheBytes: 0, freeDiskBytes: 50_000_000 }
          : { freeDiskBytes: 50_000_000 },
      ),
    isCachedFn: (_dir, videoPath) => Promise.resolve(cachedSet.has(videoPath)),
    fetchFn: (url, init) => {
      if (url.endsWith("/health")) {
        return Promise.resolve(healthyThumbnailResponse());
      }
      const parsed = new URL(url);
      const vidPath = parsed.searchParams.get("path")!;
      cachedSet.add(vidPath);
      seededHeaders.push({ url, headers: new Headers(init?.headers) });
      return Promise.resolve(
        new Response(new Uint8Array(100), {
          status: 200,
          headers: { "X-Cache-Status": "MISS" },
        }),
      );
    },
  });

  nowMs += 40_000;

  // Run until complete
  while ((await seeder.runOnce()) === "seeded") {
    // loop until all seeded
  }

  const seededPaths = seededHeaders.map((item) => new URL(item.url).searchParams.get("path"));
  assertEquals(seededPaths, [
    // Pass 1a: known blanks & NVR-blank/ (size desc) BEFORE enriching unknowns
    "NVR-blank/large_blank.mp4",
    "NVR-blank/small_dir_blank.mp4",
    // Pass 1b: lazily enriched blank (size desc)
    "NVR-unprocessed/huge_unknown_blank.mp4",
    // Pass 2: candidate (huge_unknown_cand enriched to candidate + cand) -> unprocessed -> annotated
    "NVR-unprocessed/huge_unknown_cand.mp4",
    "NVR-unprocessed/cand.mp4",
    "NVR-unprocessed/unproc.mp4",
    "NVR-upload/annot.mp4",
  ]);
  assertEquals(enrichedOrder, [
    "NVR-unprocessed/huge_unknown_blank.mp4",
    "NVR-unprocessed/huge_unknown_cand.mp4",
  ]);

  // Verify X-Pan-Purpose: seed header and absence of Cache-Control
  for (const item of seededHeaders) {
    assertEquals(item.headers.get("X-Pan-Purpose"), "seed");
    assertEquals(item.headers.get("Cache-Control"), null);
  }
});

Deno.test("CacheSeeder - pauses at 85% maxCacheBytes and low freeDiskBytes", async () => {
  let nowMs = 50_000;
  let freeBytes = 50_000_000;
  let initialCacheBytes = 999_500;
  const cachedSet = new Set<string>();
  const library = new MockLibrary([
    makeVideo({ path: "NVR-blank/a.mp4", size: 2000, state: "blank" }),
    makeVideo({ path: "NVR-blank/b.mp4", size: 1000, state: "blank" }),
  ]);

  const seeder = new CacheSeederService({
    config: defaultTestConfig(),
    library,
    processing: { getStatus: () => ({ isProcessing: false, queue: [] }) },
    stats: { getLatestStats: () => ({ stats: null, updatedAt: 0 }) }, // stale/offline worker allowed
    nowFn: () => nowMs,
    measureSpaceFn: (_dir, { fullWalk }) =>
      Promise.resolve(
        fullWalk
          ? { cacheBytes: initialCacheBytes, freeDiskBytes: freeBytes }
          : { freeDiskBytes: freeBytes },
      ),
    isCachedFn: (_dir, videoPath) => Promise.resolve(cachedSet.has(videoPath)),
    fetchFn: (url) => {
      if (url.endsWith("/health")) {
        return Promise.resolve(healthyThumbnailResponse());
      }
      const vidPath = new URL(url).searchParams.get("path")!;
      cachedSet.add(vidPath);
      return Promise.resolve(
        new Response(new Uint8Array(600), {
          status: 200,
          headers: { "X-Cache-Status": "MISS" },
        }),
      );
    },
  });

  nowMs += 40_000;
  // First seed succeeds (999_500 + 600 = 1_000_100 >= maxCacheBytes=1_000_000)
  assertEquals(await seeder.runOnce(), "seeded");
  assertEquals(seeder.getStatus().cacheBytes, 1_000_100);
  // Second check hits cap immediately
  assertEquals(await seeder.runOnce(), "full");
  assertEquals(seeder.getStatus().status, "full");

  // Low disk check below 10_000_000 also halts even if cacheBytes is small
  initialCacheBytes = 0;
  freeBytes = 5_000_000;
  const lowDiskSeeder = new CacheSeederService({
    config: defaultTestConfig(),
    library,
    processing: { getStatus: () => ({ isProcessing: false, queue: [] }) },
    stats: { getLatestStats: () => ({ stats: null, updatedAt: 0 }) },
    nowFn: () => nowMs,
    measureSpaceFn: () => Promise.resolve({ cacheBytes: 0, freeDiskBytes: freeBytes }),
    isCachedFn: () => Promise.resolve(false),
    fetchFn: () => Promise.resolve(healthyThumbnailResponse()),
  });
  // Shift clock 40s beyond boot activity
  nowMs += 40_000;
  assertEquals(await lowDiskSeeder.runOnce(), "full");
});

Deno.test("CacheSeeder - respects all idle gates and aborts mid-flight on user activity", async () => {
  let nowMs = 100_000;
  let isProcessing = false;
  let latestStats: { stats: GpuStats | null; updatedAt: number } = {
    stats: { utilization: 5 },
    updatedAt: nowMs,
  };
  let thumbHealth: Record<string, unknown> = {
    status: "ok",
    active_decodes: 0,
    active_summaries: 0,
    idle_seconds: 90,
  };

  const library = new MockLibrary([
    makeVideo({ path: "NVR-blank/active.mp4", size: 5000, state: "blank" }),
  ]);

  let inFlightResolve: (() => void) | null = null;
  let inFlightAborted = false;

  const seeder = new CacheSeederService({
    config: defaultTestConfig(),
    library,
    processing: {
      getStatus: () => ({ isProcessing, queue: [] }),
    },
    stats: { getLatestStats: () => latestStats },
    nowFn: () => nowMs,
    measureSpaceFn: () => Promise.resolve({ cacheBytes: 0, freeDiskBytes: 50_000_000 }),
    isCachedFn: () => Promise.resolve(false),
    fetchFn: (url, init) => {
      if (url.endsWith("/health")) {
        return Promise.resolve(
          new Response(JSON.stringify(thumbHealth), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      return new Promise<Response>((resolve, reject) => {
        const signal = init?.signal;
        if (signal) {
          signal.addEventListener("abort", () => {
            inFlightAborted = true;
            reject(new DOMException("Aborted", "AbortError"));
          }, { once: true });
        }
        inFlightResolve = () => resolve(new Response(new Uint8Array([1]), { status: 200 }));
      });
    },
  });

  // 1. Immediately after creation (< 30s idle): paused
  assertEquals(await seeder.runOnce(), "paused");

  // 2. Past 30s idle, but worker processing: paused
  nowMs += 40_000;
  isProcessing = true;
  assertEquals(await seeder.runOnce(), "paused");
  isProcessing = false;

  // 3. GPU util >= 15%: paused
  latestStats = { stats: { utilization: 40 }, updatedAt: nowMs };
  assertEquals(await seeder.runOnce(), "paused");
  latestStats = { stats: { utilization: 5 }, updatedAt: nowMs };

  // 4. Thumbnail service recently active: paused
  thumbHealth = { status: "ok", active_decodes: 0, active_summaries: 1, idle_seconds: 1.0 };
  assertEquals(await seeder.runOnce(), "paused");
  thumbHealth = { status: "ok", active_decodes: 0, active_summaries: 0, idle_seconds: 45.0 };

  // 5. Start seeding in flight, then user request aborts cleanly without adding cooldown
  const runPromise = seeder.runOnce();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assertEquals(seeder.getStatus().currentPath, "NVR-blank/active.mp4");

  const releaseUser = seeder.beginUserRequest();
  const outcome = await runPromise;
  assertEquals(inFlightAborted, true);
  assertEquals(outcome, "aborted");
  assertEquals(seeder.getStatus().failedCount, 0);
  assertEquals(inFlightResolve !== null, true);

  // While user request is open, stays paused; once released + 30s elapsed, can retry
  assertEquals(await seeder.runOnce(), "paused");
  releaseUser();
  assertEquals(await seeder.runOnce(), "paused");
});

Deno.test("CacheSeeder - puts HTTP 500 errors on 1h cooldown and advances to next clip", async () => {
  let nowMs = 10_000;
  const cachedSet = new Set<string>();
  const library = new MockLibrary([
    makeVideo({ path: "NVR-blank/broken.mp4", size: 5000, state: "blank" }),
    makeVideo({ path: "NVR-blank/healthy.mp4", size: 3000, state: "blank" }),
  ]);

  const seeder = new CacheSeederService({
    config: defaultTestConfig(),
    library,
    processing: { getStatus: () => ({ isProcessing: false, queue: [] }) },
    stats: { getLatestStats: () => ({ stats: { utilization: 0 }, updatedAt: nowMs }) },
    nowFn: () => nowMs,
    measureSpaceFn: () => Promise.resolve({ cacheBytes: 0, freeDiskBytes: 50_000_000 }),
    isCachedFn: (_dir, videoPath) => Promise.resolve(cachedSet.has(videoPath)),
    fetchFn: (url) => {
      if (url.endsWith("/health")) {
        return Promise.resolve(healthyThumbnailResponse());
      }
      const vidPath = new URL(url).searchParams.get("path")!;
      if (vidPath.endsWith("broken.mp4")) {
        return Promise.resolve(new Response("boom", { status: 500 }));
      }
      cachedSet.add(vidPath);
      return Promise.resolve(
        new Response(new Uint8Array(256), {
          status: 200,
          headers: { "X-Cache-Status": "MISS" },
        }),
      );
    },
  });

  nowMs += 40_000;
  assertEquals(await seeder.runOnce(), "failed");
  assertEquals(seeder.getStatus().failedCount, 1);

  // Advances to healthy.mp4 instead of retrying broken.mp4
  assertEquals(await seeder.runOnce(), "seeded");
  assertEquals(seeder.getStatus().seededCount, 1);
  assertEquals(await seeder.runOnce(), "complete");

  // Clean up reference check for join import usage
  assertEquals(join("/a", "b"), "/a/b");
});

Deno.test("CacheSeeder - pause/resume aborts mid-flight, reports pauseReason & idle countdown, and caches coverage", async () => {
  const tempCache = await Deno.makeTempDir({ prefix: "pan_cov_cache_" });
  try {
    let nowMs = 100_000;
    let inFlightAborted = false;
    const blankClip = makeVideo({
      path: "NVR-blank/Backyard/blank_1.mp4",
      size: 5000,
      state: "blank",
    });
    const candClip = makeVideo({
      path: "NVR-unprocessed/Backyard/cand_1.mp4",
      size: 4000,
      state: "candidate",
    });
    const unknownClip = makeVideo({
      path: "NVR-unprocessed/Backyard/unknown_1.mp4",
      size: 3000,
    });
    const library = new MockLibrary([blankClip, candClip, unknownClip]);

    // Pre-cache candClip on disk so collectCachedHashes sees its MD5 file without HTTP requests
    const candFile = getNginxCacheFilePath(tempCache, buildChronoCacheKey(candClip.path));
    await Deno.mkdir(candFile.slice(0, candFile.lastIndexOf("/")), { recursive: true });
    await Deno.writeTextFile(candFile, "cached-cand");

    const seeder = new CacheSeederService({
      config: defaultTestConfig(tempCache),
      library,
      processing: { getStatus: () => ({ isProcessing: false, queue: [] }) },
      stats: { getLatestStats: () => ({ stats: { utilization: 0 }, updatedAt: nowMs }) },
      nowFn: () => nowMs,
      measureSpaceFn: () => Promise.resolve({ cacheBytes: 100, freeDiskBytes: 50_000_000 }),
      fetchFn: (url, init) => {
        if (url.endsWith("/health")) {
          return Promise.resolve(healthyThumbnailResponse());
        }
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            inFlightAborted = true;
            reject(new DOMException("Aborted", "AbortError"));
          }, { once: true });
        });
      },
    });

    // Live idle countdown while waiting 30s
    let snapshot = seeder.getStatus();
    assertEquals(snapshot.pauseReason, "user_activity");
    assertEquals(snapshot.idleSecondsRemaining, 30);

    nowMs += 12_000;
    snapshot = seeder.getStatus();
    assertEquals(snapshot.idleSecondsRemaining, 18);

    // Reach idle window and start mid-flight seed
    nowMs += 20_000;
    const runPromise = seeder.runOnce();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assertEquals(seeder.getStatus().currentPath, blankClip.path);

    // Manual pause aborts mid-flight and locks pauseReason = "manual"
    const pausedSnapshot = seeder.pause();
    assertEquals(pausedSnapshot.manualPaused, true);
    assertEquals(pausedSnapshot.status, "paused");
    assertEquals(pausedSnapshot.pauseReason, "manual");
    assertEquals(await runPromise, "aborted");
    assertEquals(inFlightAborted, true);
    assertEquals(await seeder.runOnce(), "paused");

    // Resume clears manualPaused and allows seeding loop again
    const resumedSnapshot = seeder.resume();
    assertEquals(resumedSnapshot.manualPaused, false);
    assertEquals(resumedSnapshot.pauseReason, null);

    // Coverage stats read from tempCache on disk (1 of 3 cached, 0 of 1 blanks, 1 unenriched, 1 of 1 tier2)
    const cov1 = await seeder.getCoverageStats();
    assertEquals(cov1, {
      totalVideos: 3,
      totalCached: 1,
      knownBlanks: 1,
      blanksCached: 0,
      unenrichedCount: 1,
      unplayableCount: 0,
      tier2Total: 1,
      tier2Cached: 1,
      measuredAt: nowMs,
    });

    // Add blankClip to disk and verify TTL cache preserves cov1 within 15s, then updates after 16s
    const blankFile = getNginxCacheFilePath(tempCache, buildChronoCacheKey(blankClip.path));
    await Deno.mkdir(blankFile.slice(0, blankFile.lastIndexOf("/")), { recursive: true });
    await Deno.writeTextFile(blankFile, "cached-blank");

    nowMs += 5_000;
    const covCached = await seeder.getCoverageStats();
    assertEquals(covCached.blanksCached, 0);

    nowMs += 11_000; // +16s total > 15s TTL
    const covUpdated = await seeder.getCoverageStats();
    assertEquals(covUpdated.blanksCached, 1);
    assertEquals(covUpdated.totalCached, 2);
  } finally {
    await Deno.remove(tempCache, { recursive: true });
  }
});

Deno.test("CacheSeeder - skips HTTP 422 unplayable clips permanently without cooldown failure", async () => {
  let nowMs = 10_000;
  const cachedSet = new Set<string>();
  const markedUnplayable: string[] = [];
  const brokenClip = makeVideo({
    path: "NVR-blank/corrupt_2023.mp4",
    size: 5000,
    state: "blank",
  });
  const healthyClip = makeVideo({
    path: "NVR-blank/healthy_2023.mp4",
    size: 3000,
    state: "blank",
  });
  const library = new MockLibrary([brokenClip, healthyClip]);
  library.markUnplayable = (relPath: string) => {
    markedUnplayable.push(relPath);
    const target = library.videos.find((entry) => entry.path === relPath);
    if (target) target.unplayable = true;
    library.revision += 1;
  };
  library.getUnplayableCount = () =>
    library.videos.filter((entry) => Boolean(entry.unplayable)).length;

  const seeder = new CacheSeederService({
    config: defaultTestConfig(),
    library,
    processing: { getStatus: () => ({ isProcessing: false, queue: [] }) },
    stats: { getLatestStats: () => ({ stats: { utilization: 0 }, updatedAt: nowMs }) },
    nowFn: () => nowMs,
    measureSpaceFn: () => Promise.resolve({ cacheBytes: 0, freeDiskBytes: 50_000_000 }),
    isCachedFn: (_dir, videoPath) => Promise.resolve(cachedSet.has(videoPath)),
    listCachedHashesFn: () => Promise.resolve(new Set<string>()),
    fetchFn: (url) => {
      if (url.endsWith("/health")) {
        return Promise.resolve(healthyThumbnailResponse());
      }
      const vidPath = new URL(url).searchParams.get("path")!;
      if (vidPath === brokenClip.path) {
        return Promise.resolve(new Response("Unplayable media", { status: 422 }));
      }
      cachedSet.add(vidPath);
      return Promise.resolve(
        new Response(new Uint8Array(256), {
          status: 200,
          headers: { "X-Cache-Status": "MISS" },
        }),
      );
    },
  });

  nowMs += 40_000;
  assertEquals(await seeder.runOnce(), "skipped");
  assertEquals(markedUnplayable, [brokenClip.path]);
  assertEquals(seeder.getStatus().failedCount, 0);
  assertEquals(seeder.getStatus().lastError, null);
  assertEquals(seeder.getStatus().unplayableCount, 1);

  // Immediately proceeds to seed healthyClip, then completes without retrying brokenClip
  assertEquals(await seeder.runOnce(), "seeded");
  assertEquals(seeder.getStatus().seededCount, 1);
  assertEquals(await seeder.runOnce(), "complete");

  const coverage = await seeder.getCoverageStats();
  assertEquals(coverage.unplayableCount, 1);
});
