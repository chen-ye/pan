import { createHash } from "node:crypto";
import { statfs } from "node:fs/promises";
import { join } from "@std/path";
import { CONFIG } from "../config.ts";
import { libraryService, type VideoEntry } from "./library.ts";
import { processingService } from "./processing.ts";
import { type GpuStats, statsService } from "./stats.ts";

export interface SeederConfig {
  enabled: boolean;
  nginxUrl: string;
  thumbnailUrl: string;
  cacheDir: string;
  idleSeconds: number;
  maxCacheBytes: number;
  minFreeDiskBytes: number;
  maxGpuUtil: number;
  requestTimeoutMs?: number;
  failureCooldownMs?: number;
}

export type SeederStatusState =
  | "disabled"
  | "idle"
  | "seeding"
  | "paused"
  | "full"
  | "complete"
  | "unavailable";

export type SeederPauseReason =
  | "manual"
  | "library_refreshing"
  | "user_activity"
  | "processing"
  | "gpu_busy"
  | "thumbnail_busy"
  | "cache_cap"
  | "low_disk"
  | "unavailable";

export interface CacheCoverageStats {
  totalVideos: number;
  totalCached: number;
  knownBlanks: number;
  blanksCached: number;
  unenrichedCount: number;
  unplayableCount: number;
  tier2Total: number;
  tier2Cached: number;
  measuredAt: number;
}

export interface SeederStatusSnapshot {
  enabled: boolean;
  status: SeederStatusState;
  manualPaused: boolean;
  pauseReason: SeederPauseReason | null;
  idleSecondsRemaining: number | null;
  idleThresholdSeconds: number;
  seededCount: number;
  failedCount: number;
  unplayableCount: number;
  cacheBytes: number;
  maxCacheBytes: number;
  freeDiskBytes: number | null;
  minFreeDiskBytes: number;
  currentPath: string | null;
  lastError: string | null;
}

export interface SpaceSnapshot {
  cacheBytes?: number;
  freeDiskBytes: number;
}

export interface ThumbnailHealth {
  status?: string;
  active_decodes?: number;
  active_summaries?: number;
  idle_seconds?: number | null;
}

export interface CacheSeederLibraryDep {
  isReady: () => boolean;
  getRevision: () => number;
  getVideos: () => ReadonlyArray<VideoEntry>;
  enrichEntry: (entry: VideoEntry) => Promise<void>;
  getKnownBlanksBySize: () => VideoEntry[];
  getUnenrichedBySize: () => VideoEntry[];
  getTier2BySize: () => VideoEntry[];
  markUnplayable?: (relPath: string) => void;
  getUnplayableCount?: () => number;
  onRevisionChange: (listener: () => void) => () => void;
}

export interface CacheSeederProcessingDep {
  getStatus: () => { isProcessing: boolean; queue: ReadonlyArray<string> };
}

export interface CacheSeederStatsDep {
  getLatestStats: () => { stats: GpuStats | null; updatedAt: number };
}

export interface CacheSeederDeps {
  config: SeederConfig;
  library: CacheSeederLibraryDep;
  processing: CacheSeederProcessingDep;
  stats: CacheSeederStatsDep;
  fetchFn: (input: string, init?: RequestInit) => Promise<Response>;
  measureSpaceFn: (
    cacheDir: string,
    options: { fullWalk: boolean },
  ) => Promise<SpaceSnapshot>;
  isCachedFn: (cacheDir: string, videoPath: string) => Promise<boolean>;
  listCachedHashesFn: (cacheDir: string) => Promise<Set<string>>;
  nowFn: () => number;
  sleepFn: (ms: number, signal: AbortSignal) => Promise<void>;
}

export type StepOutcome =
  | "disabled"
  | "paused"
  | "full"
  | "complete"
  | "unavailable"
  | "seeded"
  | "skipped"
  | "failed"
  | "aborted";

const FULL_WALK_INTERVAL_MS = 10 * 60 * 1000;
const FULL_WALK_MISS_INTERVAL = 100;
const GPU_STATS_STALE_MS = 30 * 1000;
const DEFAULT_REQUEST_TIMEOUT_MS = 150 * 1000;
const DEFAULT_FAILURE_COOLDOWN_MS = 60 * 60 * 1000;
const HEALTH_TIMEOUT_MS = 5 * 1000;
const COVERAGE_MIN_THROTTLE_MS = 10 * 1000;
const COVERAGE_TTL_MS = 15 * 1000;
const MD5_HEX_REGEX = /^[0-9a-f]{32}$/i;

export function buildChronoCacheKey(videoPath: string): string {
  return `/thumbnail/?mode=chrono&path=${encodeURIComponent(videoPath)}&size=320`;
}

export function getNginxCacheFilePath(cacheDir: string, cacheKey: string): string {
  const hash = createHash("md5").update(cacheKey).digest("hex");
  return join(cacheDir, hash.slice(-1), hash.slice(-3, -1), hash);
}

/** Walks the Nginx levels=1:2 cache directory using readdir only (no stat calls). */
export async function collectCachedHashes(cacheDir: string): Promise<Set<string>> {
  const hashes = new Set<string>();
  const pendingDirs: string[] = [cacheDir];

  while (pendingDirs.length > 0) {
    const currentDir = pendingDirs.pop()!;
    try {
      for await (const entry of Deno.readDir(currentDir)) {
        if (entry.isDirectory) {
          pendingDirs.push(join(currentDir, entry.name));
        } else if (entry.isFile && MD5_HEX_REGEX.test(entry.name)) {
          hashes.add(entry.name.toLowerCase());
        }
      }
    } catch (err) {
      if (!(err instanceof Deno.errors.NotFound)) {
        throw err;
      }
    }
  }

  return hashes;
}

export async function isClipCachedOnDisk(
  cacheDir: string,
  videoPath: string,
): Promise<boolean> {
  const filePath = getNginxCacheFilePath(
    cacheDir,
    buildChronoCacheKey(videoPath),
  );
  try {
    const info = await Deno.stat(filePath);
    return info.isFile && info.size > 0;
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) {
      return false;
    }
    throw err;
  }
}

async function sumDirectoryBytes(rootDir: string): Promise<number> {
  let totalBytes = 0;
  const pendingDirs: string[] = [rootDir];

  while (pendingDirs.length > 0) {
    const currentDir = pendingDirs.pop()!;
    try {
      for await (const entry of Deno.readDir(currentDir)) {
        const entryPath = join(currentDir, entry.name);
        if (entry.isDirectory) {
          pendingDirs.push(entryPath);
        } else if (entry.isFile) {
          try {
            const stat = await Deno.stat(entryPath);
            totalBytes += stat.size;
          } catch (statErr) {
            // Nginx may unlink or rotate temporary/evicted cache entries mid-walk
            if (!(statErr instanceof Deno.errors.NotFound)) {
              throw statErr;
            }
          }
        }
      }
    } catch (dirErr) {
      if (!(dirErr instanceof Deno.errors.NotFound)) {
        throw dirErr;
      }
    }
  }
  return totalBytes;
}

export async function measureCacheDirectorySpace(
  cacheDir: string,
  options: { fullWalk: boolean },
): Promise<SpaceSnapshot> {
  const fsStats = await statfs(cacheDir);
  const blockSize = Number(fsStats.bsize || 4096);
  const freeDiskBytes = Number(fsStats.bavail) * blockSize;

  if (!options.fullWalk) {
    return { freeDiskBytes };
  }
  const cacheBytes = await sumDirectoryBytes(cacheDir);
  return { cacheBytes, freeDiskBytes };
}

function interruptibleSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);

    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function defaultConfigFromEnv(): SeederConfig {
  return {
    enabled: CONFIG.SEEDER_ENABLED,
    nginxUrl: CONFIG.NGINX_URL,
    thumbnailUrl: CONFIG.THUMBNAIL_URL,
    cacheDir: CONFIG.THUMBNAIL_CACHE_DIR,
    idleSeconds: CONFIG.SEEDER_IDLE_SECONDS,
    maxCacheBytes: CONFIG.SEEDER_MAX_CACHE_BYTES,
    minFreeDiskBytes: CONFIG.SEEDER_MIN_FREE_DISK_BYTES,
    maxGpuUtil: CONFIG.SEEDER_MAX_GPU_UTIL,
  };
}

/** Background seeder warming Nginx sidebar chronophoto cache while PAN is idle. */
export class CacheSeederService {
  private readonly deps: CacheSeederDeps;
  private status: SeederStatusState = "idle";
  private manualPaused = false;
  private pauseReason: SeederPauseReason | null = null;
  private thumbnailIdleRemaining: number | null = null;
  private seededCount = 0;
  private cacheBytes = 0;
  private freeDiskBytes: number | null = null;
  private currentPath: string | null = null;
  private lastError: string | null = null;

  private activeUserRequests = 0;
  private lastUserActivityAt: number;
  private missesSinceSync = 0;
  private lastSpaceSyncAt = 0;
  private hasSyncedSpace = false;
  private missingDirLogged = false;
  private lastSeenRevision = -1;
  private failedPaths = new Map<string, number>();
  private sessionUnplayablePaths = new Set<string>();

  private pathHashCache = new Map<string, string>();
  private pathHashRevision = -1;
  private coverageCache: {
    stats: CacheCoverageStats;
    revision: number;
    seededCount: number;
    unplayableCount: number;
    computedAt: number;
  } | null = null;

  private running = false;
  private stopRequested = false;
  private loopPromise: Promise<void> | null = null;
  private sleepAbort: AbortController | null = null;
  private activeRequestAbort: {
    controller: AbortController;
    abortedByUser: boolean;
  } | null = null;
  private unsubscribeRevision: (() => void) | null = null;

  constructor(overrides: Partial<CacheSeederDeps> = {}) {
    this.deps = {
      config: overrides.config ?? defaultConfigFromEnv(),
      library: overrides.library ?? libraryService,
      processing: overrides.processing ?? processingService,
      stats: overrides.stats ?? statsService,
      fetchFn: overrides.fetchFn ?? ((input, init) => fetch(input, init)),
      measureSpaceFn: overrides.measureSpaceFn ?? measureCacheDirectorySpace,
      isCachedFn: overrides.isCachedFn ?? isClipCachedOnDisk,
      listCachedHashesFn: overrides.listCachedHashesFn ?? collectCachedHashes,
      nowFn: overrides.nowFn ?? (() => Date.now()),
      sleepFn: overrides.sleepFn ?? interruptibleSleep,
    };
    this.lastUserActivityAt = this.deps.nowFn();
    if (!this.deps.config.enabled) {
      this.status = "disabled";
    }
  }

  /** Record an incoming interactive request, aborting any active seed immediately. */
  beginUserRequest(): () => void {
    this.activeUserRequests += 1;
    this.lastUserActivityAt = this.deps.nowFn();
    if (this.activeRequestAbort) {
      this.activeRequestAbort.abortedByUser = true;
      this.activeRequestAbort.controller.abort();
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.activeUserRequests = Math.max(0, this.activeUserRequests - 1);
      this.lastUserActivityAt = this.deps.nowFn();
    };
  }

  start(): void {
    if (this.running) return;
    if (!this.deps.config.enabled) {
      this.status = "disabled";
      return;
    }

    this.running = true;
    this.stopRequested = false;
    this.unsubscribeRevision = this.deps.library.onRevisionChange(() => {
      this.sleepAbort?.abort();
    });
    this.loopPromise = this.runLoop();
  }

  async stop(): Promise<void> {
    this.stopRequested = true;
    this.running = false;
    this.unsubscribeRevision?.();
    this.unsubscribeRevision = null;
    this.sleepAbort?.abort();
    if (this.activeRequestAbort) {
      this.activeRequestAbort.abortedByUser = true;
      this.activeRequestAbort.controller.abort();
    }
    if (this.loopPromise) {
      await this.loopPromise;
      this.loopPromise = null;
    }
  }

  pause(): SeederStatusSnapshot {
    this.manualPaused = true;
    if (this.deps.config.enabled) {
      this.status = "paused";
      this.pauseReason = "manual";
      this.thumbnailIdleRemaining = null;
    }
    if (this.activeRequestAbort) {
      this.activeRequestAbort.abortedByUser = true;
      this.activeRequestAbort.controller.abort();
    }
    return this.getStatus();
  }

  resume(): SeederStatusSnapshot {
    this.manualPaused = false;
    if (this.deps.config.enabled) {
      if (this.pauseReason === "manual") {
        this.pauseReason = null;
      }
      if (this.status === "paused") {
        this.status = "idle";
      }
    }
    this.sleepAbort?.abort();
    return this.getStatus();
  }

  getStatus(): SeederStatusSnapshot {
    const now = this.deps.nowFn();
    let activeFailures = 0;
    for (const expiresAt of this.failedPaths.values()) {
      if (expiresAt > now) {
        activeFailures += 1;
      }
    }

    let pauseReason = this.pauseReason;
    let idleSecondsRemaining: number | null = null;

    if (!this.deps.config.enabled) {
      pauseReason = null;
    } else if (this.manualPaused) {
      pauseReason = "manual";
    } else if (this.status === "paused" || this.status === "idle") {
      const localState = this.evaluateLocalIdle();
      if (localState.reason !== null) {
        pauseReason = localState.reason;
        idleSecondsRemaining = localState.idleSecondsRemaining;
      } else if (pauseReason === "thumbnail_busy") {
        idleSecondsRemaining = this.thumbnailIdleRemaining;
      } else {
        pauseReason = null;
        idleSecondsRemaining = 0;
      }
    }

    return {
      enabled: this.deps.config.enabled,
      status: this.status,
      manualPaused: this.manualPaused,
      pauseReason,
      idleSecondsRemaining,
      idleThresholdSeconds: this.deps.config.idleSeconds,
      seededCount: this.seededCount,
      failedCount: activeFailures,
      unplayableCount: this.countUnplayable(),
      cacheBytes: this.cacheBytes,
      maxCacheBytes: this.deps.config.maxCacheBytes,
      freeDiskBytes: this.freeDiskBytes,
      minFreeDiskBytes: this.deps.config.minFreeDiskBytes,
      currentPath: this.currentPath,
      lastError: this.lastError,
    };
  }

  private getClipHash(videoPath: string): string {
    let cached = this.pathHashCache.get(videoPath);
    if (!cached) {
      cached = createHash("md5").update(buildChronoCacheKey(videoPath)).digest("hex");
      this.pathHashCache.set(videoPath, cached);
    }
    return cached;
  }

  private countUnplayable(): number {
    if (this.deps.library.getUnplayableCount) {
      return this.deps.library.getUnplayableCount();
    }
    const paths = new Set(this.sessionUnplayablePaths);
    for (const video of this.deps.library.getVideos()) {
      if (video.unplayable) {
        paths.add(video.path);
      }
    }
    return paths.size;
  }

  async getCoverageStats(): Promise<CacheCoverageStats> {
    const now = this.deps.nowFn();
    const currentRevision = this.deps.library.getRevision();
    const currentUnplayableCount = this.countUnplayable();

    if (this.coverageCache) {
      const ageMs = now - this.coverageCache.computedAt;
      const withinMinThrottle = ageMs < COVERAGE_MIN_THROTTLE_MS;
      const withinTtlAndUnchanged =
        ageMs < COVERAGE_TTL_MS &&
        this.coverageCache.revision === currentRevision &&
        this.coverageCache.seededCount === this.seededCount &&
        this.coverageCache.unplayableCount === currentUnplayableCount;
      if (withinMinThrottle || withinTtlAndUnchanged) {
        return this.coverageCache.stats;
      }
    }

    const allVideos = this.deps.library.getVideos();
    if (this.pathHashRevision !== currentRevision) {
      if (this.pathHashCache.size > 0) {
        const activePaths = new Set(allVideos.map((video) => video.path));
        for (const cachedPath of this.pathHashCache.keys()) {
          if (!activePaths.has(cachedPath)) {
            this.pathHashCache.delete(cachedPath);
          }
        }
      }
      this.pathHashRevision = currentRevision;
    }

    let cachedHashes: Set<string>;
    try {
      cachedHashes = await this.deps.listCachedHashesFn(this.deps.config.cacheDir);
    } catch {
      cachedHashes = new Set<string>();
    }

    let totalCached = 0;
    for (const video of allVideos) {
      if (cachedHashes.has(this.getClipHash(video.path))) {
        totalCached += 1;
      }
    }

    const knownBlanks = this.deps.library.getKnownBlanksBySize();
    let blanksCached = 0;
    for (const video of knownBlanks) {
      if (cachedHashes.has(this.getClipHash(video.path))) {
        blanksCached += 1;
      }
    }

    const unenrichedCount = this.deps.library.getUnenrichedBySize().length;
    const tier2 = this.deps.library.getTier2BySize();
    let tier2Cached = 0;
    for (const video of tier2) {
      if (cachedHashes.has(this.getClipHash(video.path))) {
        tier2Cached += 1;
      }
    }

    const stats: CacheCoverageStats = {
      totalVideos: allVideos.length,
      totalCached,
      knownBlanks: knownBlanks.length,
      blanksCached,
      unenrichedCount,
      unplayableCount: currentUnplayableCount,
      tier2Total: tier2.length,
      tier2Cached,
      measuredAt: now,
    };

    this.coverageCache = {
      stats,
      revision: currentRevision,
      seededCount: this.seededCount,
      unplayableCount: currentUnplayableCount,
      computedAt: now,
    };
    return stats;
  }

  private async runLoop(): Promise<void> {
    while (!this.stopRequested) {
      const outcome = await this.runOnce();
      if (this.stopRequested) break;

      const delayMs = this.delayForOutcome(outcome);
      if (delayMs > 0) {
        this.sleepAbort = new AbortController();
        try {
          await this.deps.sleepFn(delayMs, this.sleepAbort.signal);
        } finally {
          this.sleepAbort = null;
        }
      }
    }
  }

  private delayForOutcome(outcome: StepOutcome): number {
    switch (outcome) {
      case "seeded":
      case "skipped":
        return 0;
      case "failed":
        return 1000;
      case "paused":
      case "aborted":
        return 5000;
      case "full":
      case "unavailable":
      case "disabled":
        return 60_000;
      case "complete":
        return 300_000;
    }
  }

  async runOnce(): Promise<StepOutcome> {
    if (!this.deps.config.enabled) {
      this.status = "disabled";
      this.pauseReason = null;
      this.thumbnailIdleRemaining = null;
      return "disabled";
    }

    this.pruneFailedPathsOnRevision();

    const idleCheck = await this.checkIdleGate();
    if (!idleCheck.idle) {
      this.status = idleCheck.unavailable ? "unavailable" : "paused";
      return idleCheck.unavailable ? "unavailable" : "paused";
    }

    const spaceOk = await this.checkSpaceGate();
    if (!spaceOk.ok) {
      this.status = spaceOk.unavailable ? "unavailable" : "full";
      return spaceOk.unavailable ? "unavailable" : "full";
    }

    const selection = await this.selectNextCandidate();
    if (selection.interrupted) {
      this.status = "paused";
      this.pauseReason = this.evaluateLocalIdle().reason ?? "user_activity";
      return "paused";
    }
    if (!selection.entry) {
      this.status = "complete";
      this.pauseReason = null;
      this.lastError = null;
      return "complete";
    }

    return await this.seedEntry(selection.entry);
  }

  private pruneFailedPathsOnRevision(): void {
    const revision = this.deps.library.getRevision();
    if (revision === this.lastSeenRevision) return;

    this.lastSeenRevision = revision;
    const now = this.deps.nowFn();
    const validPaths = new Set(this.deps.library.getVideos().map((video) => video.path));
    for (const [path, expiresAt] of this.failedPaths.entries()) {
      if (expiresAt <= now || !validPaths.has(path)) {
        this.failedPaths.delete(path);
      }
    }
    for (const path of this.sessionUnplayablePaths) {
      if (!validPaths.has(path)) {
        this.sessionUnplayablePaths.delete(path);
      }
    }
  }

  private evaluateLocalIdle(): {
    idle: boolean;
    reason: SeederPauseReason | null;
    idleSecondsRemaining: number | null;
  } {
    if (this.stopRequested || this.manualPaused) {
      return { idle: false, reason: "manual", idleSecondsRemaining: null };
    }
    if (!this.deps.library.isReady()) {
      return { idle: false, reason: "library_refreshing", idleSecondsRemaining: null };
    }
    if (this.activeUserRequests > 0) {
      return {
        idle: false,
        reason: "user_activity",
        idleSecondsRemaining: this.deps.config.idleSeconds,
      };
    }

    const now = this.deps.nowFn();
    const elapsedMs = Math.max(0, now - this.lastUserActivityAt);
    const thresholdMs = this.deps.config.idleSeconds * 1000;
    if (elapsedMs < thresholdMs) {
      return {
        idle: false,
        reason: "user_activity",
        idleSecondsRemaining: Math.ceil((thresholdMs - elapsedMs) / 1000),
      };
    }

    const procStatus = this.deps.processing.getStatus();
    if (procStatus.isProcessing || procStatus.queue.length > 0) {
      return { idle: false, reason: "processing", idleSecondsRemaining: null };
    }

    const { stats, updatedAt } = this.deps.stats.getLatestStats();
    if (
      stats &&
      updatedAt > 0 &&
      now - updatedAt <= GPU_STATS_STALE_MS &&
      typeof stats.utilization === "number" &&
      stats.utilization >= this.deps.config.maxGpuUtil
    ) {
      return { idle: false, reason: "gpu_busy", idleSecondsRemaining: null };
    }

    return { idle: true, reason: null, idleSecondsRemaining: 0 };
  }

  private isLocallyIdle(): boolean {
    return this.evaluateLocalIdle().idle;
  }

  private async checkIdleGate(): Promise<{ idle: boolean; unavailable?: boolean }> {
    const localState = this.evaluateLocalIdle();
    if (!localState.idle) {
      this.pauseReason = localState.reason;
      this.thumbnailIdleRemaining = null;
      return { idle: false };
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);
    try {
      const response = await this.deps.fetchFn(
        `${this.deps.config.thumbnailUrl}/health`,
        { signal: controller.signal },
      );
      if (!response.ok) {
        await response.body?.cancel();
        this.lastError = `Thumbnail health HTTP ${response.status}`;
        this.pauseReason = "unavailable";
        this.thumbnailIdleRemaining = null;
        return { idle: false, unavailable: true };
      }
      const health = await response.json() as ThumbnailHealth;
      if (
        (health.active_decodes ?? 0) > 0 ||
        (health.active_summaries ?? 0) > 0
      ) {
        this.pauseReason = "thumbnail_busy";
        this.thumbnailIdleRemaining = this.deps.config.idleSeconds;
        return { idle: false };
      }
      if (
        typeof health.idle_seconds === "number" &&
        health.idle_seconds < this.deps.config.idleSeconds
      ) {
        this.pauseReason = "thumbnail_busy";
        this.thumbnailIdleRemaining = Math.max(
          1,
          Math.ceil(this.deps.config.idleSeconds - health.idle_seconds),
        );
        return { idle: false };
      }
      this.thumbnailIdleRemaining = null;
      this.pauseReason = null;
      return { idle: true };
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.pauseReason = "unavailable";
      this.thumbnailIdleRemaining = null;
      return { idle: false, unavailable: true };
    } finally {
      clearTimeout(timeoutId);
    }
  }

  private async checkSpaceGate(): Promise<{ ok: boolean; unavailable?: boolean }> {
    const now = this.deps.nowFn();
    const needsFullWalk =
      !this.hasSyncedSpace ||
      this.missesSinceSync >= FULL_WALK_MISS_INTERVAL ||
      now - this.lastSpaceSyncAt >= FULL_WALK_INTERVAL_MS;

    try {
      const snapshot = await this.deps.measureSpaceFn(this.deps.config.cacheDir, {
        fullWalk: needsFullWalk,
      });
      this.missingDirLogged = false;
      this.freeDiskBytes = snapshot.freeDiskBytes;
      if (needsFullWalk && typeof snapshot.cacheBytes === "number") {
        this.cacheBytes = snapshot.cacheBytes;
        this.missesSinceSync = 0;
        this.lastSpaceSyncAt = now;
        this.hasSyncedSpace = true;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastError = msg;
      this.pauseReason = "unavailable";
      if (err instanceof Deno.errors.NotFound) {
        if (!this.missingDirLogged) {
          console.warn(
            `Cache seeder paused: thumbnail cache directory not found at ${this.deps.config.cacheDir}`,
          );
          this.missingDirLogged = true;
        }
      } else {
        console.warn("Cache seeder failed to measure cache space:", err);
      }
      return { ok: false, unavailable: true };
    }

    if (this.cacheBytes >= this.deps.config.maxCacheBytes) {
      this.pauseReason = "cache_cap";
      return { ok: false };
    }
    if (
      this.freeDiskBytes !== null &&
      this.freeDiskBytes < this.deps.config.minFreeDiskBytes
    ) {
      this.pauseReason = "low_disk";
      return { ok: false };
    }
    return { ok: true };
  }

  private isOnCooldown(videoPath: string, now: number): boolean {
    const expiresAt = this.failedPaths.get(videoPath);
    if (expiresAt === undefined) return false;
    if (expiresAt <= now) {
      this.failedPaths.delete(videoPath);
      return false;
    }
    return true;
  }

  private async selectNextCandidate(): Promise<{
    entry?: VideoEntry;
    interrupted?: boolean;
  }> {
    const now = this.deps.nowFn();
    const cacheDir = this.deps.config.cacheDir;
    let diskChecks = 0;

    const yieldControl = async (): Promise<boolean> => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      return this.isLocallyIdle();
    };

    const isEligible = async (entry: VideoEntry): Promise<boolean | "interrupted"> => {
      if (
        entry.unplayable ||
        this.sessionUnplayablePaths.has(entry.path) ||
        this.isOnCooldown(entry.path, now)
      ) {
        return false;
      }
      diskChecks += 1;
      if (diskChecks % 50 === 0 && !(await yieldControl())) {
        return "interrupted";
      }
      return !(await this.deps.isCachedFn(cacheDir, entry.path));
    };

    // Pass 1a: Already-known blank clips and NVR-blank directory (largest first, zero JSON I/O)
    for (const entry of this.deps.library.getKnownBlanksBySize()) {
      const eligible = await isEligible(entry);
      if (eligible === "interrupted") return { interrupted: true };
      if (eligible) return { entry };
    }

    // Pass 1b: Lazily enrich remaining state IS NULL clips (largest first) for newly discovered blanks
    let enrichments = 0;
    for (const entry of this.deps.library.getUnenrichedBySize()) {
      if (
        entry.unplayable ||
        this.sessionUnplayablePaths.has(entry.path) ||
        this.isOnCooldown(entry.path, now)
      ) {
        continue;
      }
      if (!this.isLocallyIdle()) return { interrupted: true };

      enrichments += 1;
      if (enrichments % 25 === 0 && !(await yieldControl())) {
        return { interrupted: true };
      }

      await this.deps.library.enrichEntry(entry);
      if (entry.state === "blank") {
        const eligible = await isEligible(entry);
        if (eligible === "interrupted") return { interrupted: true };
        if (eligible) return { entry };
      }
    }

    // Pass 2: Remaining clips ordered candidate -> unprocessed -> detected -> annotated (size desc)
    for (const entry of this.deps.library.getTier2BySize()) {
      const eligible = await isEligible(entry);
      if (eligible === "interrupted") return { interrupted: true };
      if (eligible) return { entry };
    }

    return {};
  }

  private async seedEntry(entry: VideoEntry): Promise<StepOutcome> {
    this.status = "seeding";
    this.pauseReason = null;
    this.currentPath = entry.path;

    const controller = new AbortController();
    const abortState = { controller, abortedByUser: false };
    this.activeRequestAbort = abortState;

    const timeoutMs = this.deps.config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const targetUrl = `${this.deps.config.nginxUrl}${buildChronoCacheKey(entry.path)}`;
      const response = await this.deps.fetchFn(targetUrl, {
        headers: { "X-Pan-Purpose": "seed" },
        signal: controller.signal,
      });

      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 422) {
          this.sessionUnplayablePaths.add(entry.path);
          this.deps.library.markUnplayable?.(entry.path);
          console.warn(`Cache seeder skipped unplayable clip (HTTP 422): ${entry.path}`);
          return "skipped";
        }
        this.recordFailure(entry.path, `HTTP ${response.status}`);
        return "failed";
      }

      const payload = await response.bytes();
      this.seededCount += 1;
      this.lastError = null;

      const cacheStatus = (response.headers.get("x-cache-status") || "").toUpperCase();
      if (cacheStatus !== "HIT") {
        this.cacheBytes += payload.byteLength;
        this.missesSinceSync += 1;
      }
      return "seeded";
    } catch (err) {
      if (abortState.abortedByUser) {
        this.status = "paused";
        this.pauseReason = this.manualPaused
          ? "manual"
          : (this.evaluateLocalIdle().reason ?? "user_activity");
        return "aborted";
      }
      const message = err instanceof Error ? err.message : String(err);
      this.recordFailure(entry.path, message);
      return "failed";
    } finally {
      clearTimeout(timeoutId);
      if (this.activeRequestAbort === abortState) {
        this.activeRequestAbort = null;
      }
      this.currentPath = null;
    }
  }

  private recordFailure(videoPath: string, message: string): void {
    const cooldownMs = this.deps.config.failureCooldownMs ?? DEFAULT_FAILURE_COOLDOWN_MS;
    this.failedPaths.set(videoPath, this.deps.nowFn() + cooldownMs);
    this.lastError = `${videoPath}: ${message}`;
  }
}

export const cacheSeederService = new CacheSeederService();
