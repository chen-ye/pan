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

export interface SeederStatusSnapshot {
  enabled: boolean;
  status: SeederStatusState;
  seededCount: number;
  failedCount: number;
  cacheBytes: number;
  maxCacheBytes: number;
  freeDiskBytes: number | null;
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
  | "failed"
  | "aborted";

const FULL_WALK_INTERVAL_MS = 10 * 60 * 1000;
const FULL_WALK_MISS_INTERVAL = 100;
const GPU_STATS_STALE_MS = 30 * 1000;
const DEFAULT_REQUEST_TIMEOUT_MS = 150 * 1000;
const DEFAULT_FAILURE_COOLDOWN_MS = 60 * 60 * 1000;
const HEALTH_TIMEOUT_MS = 5 * 1000;

export function buildChronoCacheKey(videoPath: string): string {
  return `/thumbnail/?mode=chrono&path=${encodeURIComponent(videoPath)}&size=320`;
}

export function getNginxCacheFilePath(cacheDir: string, cacheKey: string): string {
  const hash = createHash("md5").update(cacheKey).digest("hex");
  return join(cacheDir, hash.slice(-1), hash.slice(-3, -1), hash);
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

  getStatus(): SeederStatusSnapshot {
    const now = this.deps.nowFn();
    let activeFailures = 0;
    for (const expiresAt of this.failedPaths.values()) {
      if (expiresAt > now) {
        activeFailures += 1;
      }
    }
    return {
      enabled: this.deps.config.enabled,
      status: this.status,
      seededCount: this.seededCount,
      failedCount: activeFailures,
      cacheBytes: this.cacheBytes,
      maxCacheBytes: this.deps.config.maxCacheBytes,
      freeDiskBytes: this.freeDiskBytes,
      currentPath: this.currentPath,
      lastError: this.lastError,
    };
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
      return "paused";
    }
    if (!selection.entry) {
      this.status = "complete";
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
  }

  private isLocallyIdle(): boolean {
    if (this.stopRequested) return false;
    if (!this.deps.library.isReady()) return false;
    if (this.activeUserRequests > 0) return false;

    const now = this.deps.nowFn();
    if (now - this.lastUserActivityAt < this.deps.config.idleSeconds * 1000) {
      return false;
    }

    const procStatus = this.deps.processing.getStatus();
    if (procStatus.isProcessing || procStatus.queue.length > 0) {
      return false;
    }

    const { stats, updatedAt } = this.deps.stats.getLatestStats();
    if (
      stats &&
      updatedAt > 0 &&
      now - updatedAt <= GPU_STATS_STALE_MS &&
      typeof stats.utilization === "number" &&
      stats.utilization >= this.deps.config.maxGpuUtil
    ) {
      return false;
    }

    return true;
  }

  private async checkIdleGate(): Promise<{ idle: boolean; unavailable?: boolean }> {
    if (!this.isLocallyIdle()) {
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
        return { idle: false, unavailable: true };
      }
      const health = await response.json() as ThumbnailHealth;
      if (
        (health.active_decodes ?? 0) > 0 ||
        (health.active_summaries ?? 0) > 0
      ) {
        return { idle: false };
      }
      if (
        typeof health.idle_seconds === "number" &&
        health.idle_seconds < this.deps.config.idleSeconds
      ) {
        return { idle: false };
      }
      return { idle: true };
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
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
      return { ok: false };
    }
    if (
      this.freeDiskBytes !== null &&
      this.freeDiskBytes < this.deps.config.minFreeDiskBytes
    ) {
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
      if (this.isOnCooldown(entry.path, now)) {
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
      if (this.isOnCooldown(entry.path, now)) continue;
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
