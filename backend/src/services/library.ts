import { ensureDir, walk } from "@std/fs";
import { dirname, extname, join, relative } from "@std/path";
import { CONFIG } from "../config.ts";
import { normalizeLegacyFormat, Detection, DEFAULT_DETECTION_CATEGORIES } from "../utils.ts";
import { buildDirTreeFromPaths, type DirNode } from "./files.ts";
import { sseService } from "./sse.ts";
import { m3u8Service } from "./m3u8.ts";
import {
  LibraryStore,
  type LibraryStateCounts,
  type VideoEntry,
  type VideoState,
} from "./libraryStore.ts";

export type { LibraryStateCounts, VideoEntry, VideoState };

export class MoveValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MoveValidationError";
  }
}

export function resolveMoveUploadDestination(relPath: string): string {
  const segments = relPath.split("/");
  if (
    !relPath ||
    relPath.startsWith("/") ||
    relPath.includes("\\") ||
    segments.some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    throw new MoveValidationError("Invalid path");
  }
  if (segments.length < 2) {
    throw new MoveValidationError("Invalid source directory");
  }
  const topDir = segments[0];
  if (topDir === "NVR-upload") {
    throw new MoveValidationError("Video is already in NVR-upload");
  }
  if (!topDir.startsWith("NVR-") || topDir.length <= 4) {
    throw new MoveValidationError("Invalid source directory");
  }
  return ["NVR-upload", ...segments.slice(1)].join("/");
}

function getLegacyJsonPath(fullVideoPath: string): string | null {
  const dotIdx = fullVideoPath.lastIndexOf(".");
  const slashIdx = Math.max(
    fullVideoPath.lastIndexOf("/"),
    fullVideoPath.lastIndexOf("\\"),
  );
  if (dotIdx <= slashIdx) return null;
  const legacyPath = `${fullVideoPath.substring(0, dotIdx)}.json`;
  return legacyPath === `${fullVideoPath}.json` ? null : legacyPath;
}

interface M3u8Invalidator {
  invalidate(relVideoPath: string, fullVideoPath?: string): void;
}

export interface PathReaderQuiescer {
  quiesce(relPath: string): Promise<void>;
  release(relPath: string): Promise<void>;
}

export function createThumbnailQuiescer(
  thumbnailUrl: string,
  fetchFn: typeof fetch = fetch,
): PathReaderQuiescer {
  const baseUrl = thumbnailUrl.replace(/\/+$/, "");

  const postJson = async (
    endpoint: string,
    payload: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<void> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchFn(`${baseUrl}${endpoint}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      await response.body?.cancel();
      if (!response.ok) {
        console.warn(`Thumbnail quiesce ${endpoint} returned HTTP ${response.status}`);
      }
    } catch (err) {
      console.warn(
        `Thumbnail quiesce ${endpoint} failed:`,
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      clearTimeout(timer);
    }
  };

  return {
    quiesce: (relPath: string) =>
      postJson(
        "/cancel",
        { path: relPath, hold_seconds: 10, drain_timeout: 2 },
        3000,
      ),
    release: (relPath: string) =>
      postJson("/cancel/release", { path: relPath }, 2000),
  };
}

export interface LibraryIndexStatus extends LibraryStateCounts {
  ready: boolean;
  refreshing: boolean;
  lastRefreshAt: number | null;
  lastRefreshDurationMs: number | null;
  lastRefreshError: string | null;
  refreshIntervalSeconds: number;
}

const LEGACY_CACHE_FILE = ".pan_library_cache.json";

export class LibraryService {
  private library: VideoEntry[] = [];
  private byPath: Map<string, VideoEntry> = new Map();
  private store: LibraryStore | null = null;
  private readonly dbPath: string;
  private readonly dataDir: string;
  private readonly m3u8: M3u8Invalidator;
  private readonly quiescer: PathReaderQuiescer;
  private ready = false;
  private refreshing = false;
  private started = false;
  private revision = 0;
  private revisionListeners = new Set<() => void>();
  private refreshPromise: Promise<void> | null = null;
  private refreshTimer: ReturnType<typeof setInterval> | null = null;
  private lastRefreshAt: number | null = null;
  private lastRefreshDurationMs: number | null = null;
  private lastRefreshError: string | null = null;
  private cachedDirTree: DirNode[] = [];
  private cachedDirTreeRevision = -1;

  constructor(
    options: {
      dbPath?: string;
      dataDir?: string;
      autoStart?: boolean;
      m3u8?: M3u8Invalidator;
      quiescer?: PathReaderQuiescer;
    } = {},
  ) {
    this.dbPath = options.dbPath ?? CONFIG.LIBRARY_DB_PATH;
    this.dataDir = options.dataDir ?? CONFIG.DATA_DIR;
    this.m3u8 = options.m3u8 ?? m3u8Service;
    this.quiescer = options.quiescer ?? createThumbnailQuiescer(CONFIG.THUMBNAIL_URL);
    if (options.autoStart) {
      this.start();
    }
  }

  start() {
    if (this.started) return;
    this.started = true;
    this.initialize();
    if (CONFIG.LIBRARY_REFRESH_INTERVAL_SECONDS > 0 && !this.refreshTimer) {
      this.refreshTimer = setInterval(() => {
        this.refresh().catch((err) => {
          console.error("Periodic library refresh failed:", err);
        });
      }, CONFIG.LIBRARY_REFRESH_INTERVAL_SECONDS * 1000);
    }
  }

  private async initialize() {
    const store = this.getStore();
    try {
      const migrated = await store.bootstrapFromLegacyJson(join(this.dataDir, LEGACY_CACHE_FILE));
      if (migrated > 0) {
        console.log(`Bootstrapped ${migrated} library entries from legacy JSON into SQLite.`);
      }
    } catch (err) {
      console.error("Failed to bootstrap legacy JSON cache into SQLite:", err);
    }
    await this.refresh();
  }

  private getStore(): LibraryStore {
    if (!this.store) {
      this.store = new LibraryStore(this.dbPath);
    }
    return this.store;
  }

  isReady(): boolean {
    return this.ready && !this.refreshing;
  }

  hasLoaded(): boolean {
    return this.ready;
  }

  isRefreshing(): boolean {
    return this.refreshing;
  }

  getRevision(): number {
    return this.revision;
  }

  getDirTree(): DirNode[] {
    if (this.cachedDirTreeRevision !== this.revision) {
      this.cachedDirTree = buildDirTreeFromPaths(
        this.library.map((video) => video.path),
      );
      this.cachedDirTreeRevision = this.revision;
    }
    return this.cachedDirTree;
  }

  getIndexStatus(): LibraryIndexStatus {
    const counts = this.getStore().getStateCounts();
    return {
      ...counts,
      ready: this.ready,
      refreshing: this.refreshing,
      lastRefreshAt: this.lastRefreshAt,
      lastRefreshDurationMs: this.lastRefreshDurationMs,
      lastRefreshError: this.lastRefreshError,
      refreshIntervalSeconds: CONFIG.LIBRARY_REFRESH_INTERVAL_SECONDS,
    };
  }

  onRevisionChange(listener: () => void): () => void {
    this.revisionListeners.add(listener);
    return () => {
      this.revisionListeners.delete(listener);
    };
  }

  private bumpRevision() {
    this.revision += 1;
    for (const listener of this.revisionListeners) {
      try {
        listener();
      } catch (err) {
        console.error("Revision listener error:", err);
      }
    }
  }

  getKnownBlanksBySize(): VideoEntry[] {
    return this.getStore().getKnownBlanksBySize();
  }

  getUnenrichedBySize(): VideoEntry[] {
    return this.getStore().getUnenrichedBySize();
  }

  getTier2BySize(): VideoEntry[] {
    return this.getStore().getTier2BySize();
  }

  close() {
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
    this.store?.close();
    this.store = null;
  }

  private isVideo(filename: string) {
    const ext = extname(filename).toLowerCase();
    return [".mp4", ".mov", ".avi", ".mkv", ".webm"].includes(ext);
  }

  refresh(): Promise<void> {
    if (this.refreshPromise) {
      return this.refreshPromise;
    }

    const promise = (async () => {
      console.log("Refreshing video library...");
      this.refreshing = true;
      const startedAt = Date.now();
      const wasReady = this.ready;

      try {
        const store = this.getStore();
        const cachedMap = store.loadAll();
        const tempLib: VideoEntry[] = [];

        // 1. Collect all video files and JSON sidecars in a single walk
        const entries: { path: string; name: string }[] = [];
        const jsonPaths = new Set<string>();
        try {
          for await (const entry of walk(this.dataDir)) {
            if (!entry.isFile) continue;
            if (this.isVideo(entry.name)) {
              entries.push({
                path: entry.path,
                name: entry.name,
              });
            } else if (entry.name.toLowerCase().endsWith(".json")) {
              jsonPaths.add(entry.path);
            }
          }
        } catch (err) {
          this.lastRefreshError = err instanceof Error ? err.message : String(err);
          console.error("Error walking directory", err);
          return;
        }

        console.log(`Found ${entries.length} video files. Processing metadata...`);

        // 2. Process metadata - FAST SCAN ONLY, statting sidecars only when present
        for (const entry of entries) {
          const relPath = relative(this.dataDir, entry.path);
          let metadata: Partial<VideoEntry> = {};

          const cached = cachedMap.get(relPath) ?? this.byPath.get(relPath);
          try {
            const info = await Deno.stat(entry.path);
            const mtime = info.mtime?.getTime() || 0;

            if (
              cached &&
              cached.mtime === mtime &&
              cached.size === info.size &&
              cached.unplayable
            ) {
              metadata.unplayable = true;
            }

            if (
              cached &&
              cached.mtime === mtime &&
              cached.processed !== undefined &&
              cached.state !== undefined
            ) {
              const standardJson = `${entry.path}.json`;
              const dotIdx = entry.path.lastIndexOf(".");
              const legacyJson = dotIdx > entry.path.lastIndexOf("/")
                ? `${entry.path.substring(0, dotIdx)}.json`
                : null;
              const sidecarPath = jsonPaths.has(standardJson)
                ? standardJson
                : (legacyJson && jsonPaths.has(legacyJson) ? legacyJson : null);

              let reuseCached = false;
              let resolvedJsonMtime = cached.jsonMtime;

              if (sidecarPath) {
                try {
                  const jInfo = await Deno.stat(sidecarPath);
                  const sidecarSize = jInfo.size;
                  const jsonMtime = jInfo.mtime?.getTime() || 0;
                  if (sidecarSize > 0) {
                    if (
                      cached.processed === true &&
                      (cached.jsonMtime === undefined || cached.jsonMtime === jsonMtime)
                    ) {
                      reuseCached = true;
                      resolvedJsonMtime = cached.jsonMtime ?? jsonMtime;
                    }
                  } else if (cached.processed === false) {
                    reuseCached = true;
                    resolvedJsonMtime = undefined;
                  }
                } catch {
                  // Sidecar disappeared mid-scan -> invalidate cached enrichment
                }
              } else if (cached.processed === false) {
                reuseCached = true;
                resolvedJsonMtime = undefined;
              }

              if (reuseCached) {
                metadata = {
                  ...metadata,
                  jsonMtime: resolvedJsonMtime,
                  duration: cached.duration,
                  processed: cached.processed,
                  state: cached.state,
                  stride: cached.stride,
                  classifications: cached.classifications,
                };
              }
            }

            tempLib.push({
              path: relPath,
              name: entry.name,
              fullPath: entry.path,
              size: info.size,
              mtime: mtime,
              ...metadata,
            });
          } catch {
            // Skip if stat fails
          }
        }

        // Default sort by name
        tempLib.sort((a, b) => a.name.localeCompare(b.name));

        let changed = !wasReady || this.byPath.size !== tempLib.length;
        if (!changed) {
          for (const nextEntry of tempLib) {
            const prevEntry = this.byPath.get(nextEntry.path);
            if (
              !prevEntry ||
              prevEntry.size !== nextEntry.size ||
              prevEntry.mtime !== nextEntry.mtime ||
              prevEntry.processed !== nextEntry.processed ||
              prevEntry.state !== nextEntry.state ||
              (prevEntry.unplayable ?? false) !== (nextEntry.unplayable ?? false)
            ) {
              changed = true;
              break;
            }
          }
        }

        this.library = tempLib;
        this.byPath.clear();
        for (const video of this.library) {
          this.byPath.set(video.path, video);
        }

        store.syncLibrary(this.library);
        this.ready = true;
        this.lastRefreshAt = Date.now();
        this.lastRefreshDurationMs = Date.now() - startedAt;
        this.lastRefreshError = null;

        console.log(`Library refreshed. ${this.library.length} videos found.`);
        if (changed) {
          this.bumpRevision();
          sseService.notifyUpdate();
        }
      } catch (err) {
        this.lastRefreshError = err instanceof Error ? err.message : String(err);
        throw err;
      } finally {
        this.refreshing = false;
      }
    })().finally(() => {
      this.refreshPromise = null;
    });

    this.refreshPromise = promise;
    return promise;
  }

  async enrichEntry(entry: VideoEntry, options: { force?: boolean } = {}) {
      if (!options.force && entry.processed !== undefined && entry.state !== undefined) return; // Already enriched

      const jsonPath = entry.fullPath + ".json";
      const legacyJsonPath = entry.fullPath.substring(0, entry.fullPath.lastIndexOf(".")) + ".json";

      let processed = false;
      let jsonMtime: number | undefined = undefined;
      let state: VideoState = "unprocessed";
      let stride: number | undefined = undefined;
      let classifications: string[] = [];

      try {
         const jInfo = await Deno.stat(jsonPath);
         processed = jInfo.size > 0;
         if (processed) {
           jsonMtime = jInfo.mtime?.getTime() || 0;
         }
      } catch {
          try {
              const jInfo = await Deno.stat(legacyJsonPath);
              processed = jInfo.size > 0;
              if (processed) {
                jsonMtime = jInfo.mtime?.getTime() || 0;
              }
          } catch {
              // No sidecar found
          }
      }

      if (processed) {
          try {
              let text = "";
              try {
                 text = await Deno.readTextFile(jsonPath);
              } catch {
                 text = await Deno.readTextFile(legacyJsonPath);
              }
              // deno-lint-ignore no-explicit-any
              const rawData: any = JSON.parse(text);
              const data = normalizeLegacyFormat(rawData);
              if (data.detections && data.detections.length > 0) {
                  const cats = new Set<string>();
                  data.detections.forEach((d: Detection) => {
                      if (d.category) {
                          const catStr = String(d.category);
                          const resolvedCategory = DEFAULT_DETECTION_CATEGORIES[catStr] || catStr;
                          cats.add(resolvedCategory);
                      }
                  });
                  classifications = Array.from(cats).sort();
              }

              // Determine state & stride from rawData / screening info
              const screening = rawData.info?.screening;
              const img = rawData.images && rawData.images[0] ? rawData.images[0] : {};
              const isPartial = Boolean(img.partial || screening?.early_exit);
              const hasDetections = classifications.length > 0;

              if (hasDetections) {
                  state = isPartial ? "detected" : "annotated";
              } else {
                  if (screening) {
                      const completed: number[] = Array.isArray(screening.strides_completed)
                          ? screening.strides_completed
                          : [];
                      const minStride = completed.length > 0
                          ? Math.min(...completed)
                          : (screening.max_stride_evaluated || 24);

                      if (minStride <= 1) {
                          state = "blank";
                          stride = 1;
                      } else {
                          state = "candidate";
                          stride = minStride;
                      }
                  } else {
                      if (isPartial) {
                          state = "candidate";
                          stride = 4;
                      } else {
                          state = "blank";
                          stride = 1;
                      }
                  }
              }
          } catch {
              processed = false;
              jsonMtime = undefined;
              state = "unprocessed";
          }
      } else {
          jsonMtime = undefined;
          state = "unprocessed";
      }

      // Add 'Upload' tag if in upload directory
      if (entry.path.startsWith("NVR-upload/") || entry.path.includes("/NVR-upload/")) {
         classifications.push("Upload");
         classifications = Array.from(new Set(classifications)).sort();
      }

      entry.processed = processed;
      entry.jsonMtime = jsonMtime;
      entry.state = state;
      entry.stride = stride;
      entry.classifications = classifications;

      const canonical = this.byPath.get(entry.path);
      if (canonical && canonical !== entry) {
          canonical.processed = processed;
          canonical.jsonMtime = jsonMtime;
          canonical.state = state;
          canonical.stride = stride;
          canonical.classifications = classifications;
      }

      this.getStore().upsertEntry(entry);
  }

  async reEnrich(relPath: string): Promise<VideoEntry | null> {
    if (!relPath || relPath.includes("..")) return null;
    let entry = this.byPath.get(relPath) || this.library.find((video) => video.path === relPath);
    if (!entry) {
      const fullPath = join(this.dataDir, relPath);
      try {
        const info = await Deno.stat(fullPath);
        if (info.isFile && this.isVideo(relPath)) {
          entry = {
            path: relPath,
            name: relPath.split("/").pop() || relPath,
            fullPath,
            size: info.size,
            mtime: info.mtime?.getTime() || 0,
          };
          this.library.push(entry);
          this.library.sort((a, b) => a.name.localeCompare(b.name));
          this.byPath.set(entry.path, entry);
        }
      } catch {
        return null;
      }
    }
    if (!entry) return null;
    await this.enrichEntry(entry, { force: true });
    this.bumpRevision();
    return entry;
  }

  getVideos() {
    return this.library;
  }

  async getVideo(relPath: string): Promise<VideoEntry | null> {
    if (relPath.includes("..")) return null;
    let entry = this.byPath.get(relPath) || this.library.find((v) => v.path === relPath);
    if (!entry) {
      const fullPath = join(this.dataDir, relPath);
      try {
        const info = await Deno.stat(fullPath);
        if (info.isFile && this.isVideo(relPath)) {
          entry = {
            path: relPath,
            name: relPath.split("/").pop() || relPath,
            fullPath,
            size: info.size,
            mtime: info.mtime?.getTime() || 0,
          };
          this.library.push(entry);
          this.byPath.set(entry.path, entry);
        }
      } catch {
        return null;
      }
    }
    if (entry) {
      await this.enrichEntry(entry);
      return entry;
    }
    return null;
  }

  markUnplayable(relPath: string): void {
    const existing = this.byPath.get(relPath);
    if (existing) {
      existing.unplayable = true;
    }
    this.getStore().markUnplayable(relPath, true);
    this.bumpRevision();
  }

  getUnplayableCount(): number {
    return this.getStore().getUnplayableCount();
  }

  async deleteVideo(relPath: string) {
    if (relPath.includes("..")) throw new Error("Invalid path");
    const fullPath = join(this.dataDir, relPath);
    const legacyJsonPath = getLegacyJsonPath(fullPath);

    await this.quiescer.quiesce(relPath);
    try {
      await Deno.remove(fullPath);
      try {
        await Deno.remove(fullPath + ".json");
      } catch { /* JSON may not exist */ }
      if (legacyJsonPath) {
        try {
          await Deno.remove(legacyJsonPath);
        } catch { /* Legacy JSON may not exist */ }
      }
      try {
        await Deno.remove(fullPath + ".m3u8");
      } catch { /* m3u8 may not exist */ }
      this.m3u8.invalidate(relPath, fullPath);

      this.library = this.library.filter((v) => v.path !== relPath);
      this.byPath.delete(relPath);
      this.getStore().deletePath(relPath);
      this.bumpRevision();
    } finally {
      await this.quiescer.release(relPath);
    }
  }

  async moveVideo(relPath: string): Promise<string> {
    const destRelPath = resolveMoveUploadDestination(relPath);

    const existing = this.byPath.get(relPath);
    const fullSrcPath = join(this.dataDir, relPath);
    const fullDestPath = join(this.dataDir, destRelPath);
    const legacySrcJson = getLegacyJsonPath(fullSrcPath);
    const legacyDestJson = getLegacyJsonPath(fullDestPath);

    await this.quiescer.quiesce(relPath);
    try {
      await ensureDir(dirname(fullDestPath));
      await Deno.rename(fullSrcPath, fullDestPath);

      try {
        await Deno.rename(fullSrcPath + ".json", fullDestPath + ".json");
      } catch { /* JSON may not exist */ }
      if (legacySrcJson && legacyDestJson) {
        try {
          await Deno.rename(legacySrcJson, legacyDestJson);
        } catch { /* Legacy JSON may not exist */ }
      }
      // Remove stale .m3u8 sidecars so playback regenerates init URIs for the destination path
      try {
        await Deno.remove(fullSrcPath + ".m3u8");
      } catch { /* m3u8 may not exist */ }
      try {
        await Deno.remove(fullDestPath + ".m3u8");
      } catch { /* m3u8 may not exist */ }
      this.m3u8.invalidate(relPath, fullSrcPath);
      this.m3u8.invalidate(destRelPath, fullDestPath);

      let destSize = existing?.size ?? 0;
      let destMtime = existing?.mtime ?? Date.now();
      try {
        const destInfo = await Deno.stat(fullDestPath);
        destSize = destInfo.size;
        destMtime = destInfo.mtime?.getTime() || destMtime;
      } catch { /* fallback to existing metadata */ }

      const classifications = Array.from(
        new Set([...(existing?.classifications ?? []), "Upload"]),
      ).sort();

      const destEntry: VideoEntry = {
        path: destRelPath,
        name: destRelPath.split("/").pop() || destRelPath,
        fullPath: fullDestPath,
        size: destSize,
        mtime: destMtime,
        jsonMtime: existing?.jsonMtime,
        duration: existing?.duration,
        processed: existing?.processed,
        state: existing?.state,
        stride: existing?.stride,
        classifications,
        unplayable: existing?.unplayable,
      };

      this.library = this.library.filter((v) => v.path !== relPath && v.path !== destRelPath);
      this.byPath.delete(relPath);
      this.getStore().deletePath(relPath);

      this.library.push(destEntry);
      this.library.sort((a, b) => a.name.localeCompare(b.name));
      this.byPath.set(destRelPath, destEntry);
      this.getStore().upsertEntry(destEntry);

      this.bumpRevision();
      sseService.notifyUpdate();
      return destRelPath;
    } finally {
      await this.quiescer.release(relPath);
    }
  }
}

export const libraryService = new LibraryService();
