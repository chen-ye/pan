import { ensureDir, walk } from "@std/fs";
import { dirname, extname, join, relative } from "@std/path";
import { CONFIG } from "../config.ts";
import { normalizeLegacyFormat, Detection, DEFAULT_DETECTION_CATEGORIES } from "../utils.ts";
import { sseService } from "./sse.ts";
import { LibraryStore, type VideoEntry, type VideoState } from "./libraryStore.ts";

export type { VideoEntry, VideoState };

const LEGACY_CACHE_FILE = ".pan_library_cache.json";

export class LibraryService {
  private library: VideoEntry[] = [];
  private byPath: Map<string, VideoEntry> = new Map();
  private store: LibraryStore | null = null;
  private readonly dbPath: string;
  private ready = false;
  private refreshing = false;
  private started = false;
  private revision = 0;
  private revisionListeners = new Set<() => void>();

  constructor(options: { dbPath?: string; autoStart?: boolean } = {}) {
    this.dbPath = options.dbPath ?? CONFIG.LIBRARY_DB_PATH;
    if (options.autoStart) {
      this.start();
    }
  }

  start() {
    if (this.started) return;
    this.started = true;
    this.initialize();
  }

  private async initialize() {
    const store = this.getStore();
    try {
      const migrated = await store.bootstrapFromLegacyJson(join(CONFIG.DATA_DIR, LEGACY_CACHE_FILE));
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

  getRevision(): number {
    return this.revision;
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
    this.store?.close();
    this.store = null;
  }

  private isVideo(filename: string) {
    const ext = extname(filename).toLowerCase();
    return [".mp4", ".mov", ".avi", ".mkv", ".webm"].includes(ext);
  }

  async refresh() {
    console.log("Refreshing video library...");
    this.refreshing = true;
    try {
      const store = this.getStore();
      const cachedMap = store.loadAll();
      const tempLib: VideoEntry[] = [];

      // 1. Collect all video files first
      const entries: { path: string; name: string }[] = [];
      try {
          for await (const entry of walk(CONFIG.DATA_DIR)) {
              if (entry.isFile && this.isVideo(entry.name)) {
                  entries.push({
                      path: entry.path,
                      name: entry.name
                  });
              }
          }
      } catch(e) {
          console.error("Error walking directory", e);
          return;
      }

      console.log(`Found ${entries.length} video files. Processing metadata...`);

      // 2. Process metadata - FAST SCAN ONLY, no JSON reading
      for (const entry of entries) {
           const relPath = relative(CONFIG.DATA_DIR, entry.path);
           let metadata: Partial<VideoEntry> = {};

           // Helper to reuse cache if mtime matches
           const cached = cachedMap.get(relPath) ?? this.byPath.get(relPath);
           try {
               const info = await Deno.stat(entry.path);
               const mtime = info.mtime?.getTime() || 0;

               if (cached && cached.mtime === mtime && cached.processed !== undefined && cached.state !== undefined) {
                   // Reuse cache
                   metadata = {
                       duration: cached.duration,
                       processed: cached.processed,
                       state: cached.state,
                       stride: cached.stride,
                       classifications: cached.classifications
                   };
               }

               tempLib.push({
                 path: relPath,
                 name: entry.name,
                 fullPath: entry.path,
                 size: info.size,
                 mtime: mtime,
                 ...metadata
               });
           } catch {
               // Skip if stat fails
           }
      }

      // Default sort by name
      tempLib.sort((a, b) => a.name.localeCompare(b.name));
      this.library = tempLib;
      this.byPath.clear();
      for (const video of this.library) {
          this.byPath.set(video.path, video);
      }

      store.syncLibrary(this.library);
      this.ready = true;
      this.bumpRevision();

      console.log(`Library refreshed. ${this.library.length} videos found.`);
      sseService.notifyUpdate();
    } finally {
      this.refreshing = false;
    }
  }

  async enrichEntry(entry: VideoEntry) {
      if (entry.processed !== undefined && entry.state !== undefined) return; // Already enriched

      const jsonPath = entry.fullPath + ".json";
      const legacyJsonPath = entry.fullPath.substring(0, entry.fullPath.lastIndexOf(".")) + ".json";

      let processed = false;
      let state: VideoState = "unprocessed";
      let stride: number | undefined = undefined;
      let classifications: string[] = [];

      try {
         const jInfo = await Deno.stat(jsonPath);
         processed = jInfo.size > 0;
      } catch {
          try {
              const jInfo = await Deno.stat(legacyJsonPath);
              processed = jInfo.size > 0;
          } catch { }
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
              state = "unprocessed";
          }
      } else {
          state = "unprocessed";
      }

      // Add 'Upload' tag if in upload directory
      if (entry.path.startsWith("NVR-upload/") || entry.path.includes("/NVR-upload/")) {
         classifications.push("Upload");
         classifications = Array.from(new Set(classifications)).sort();
      }

      entry.processed = processed;
      entry.state = state;
      entry.stride = stride;
      entry.classifications = classifications;

      const canonical = this.byPath.get(entry.path);
      if (canonical && canonical !== entry) {
          canonical.processed = processed;
          canonical.state = state;
          canonical.stride = stride;
          canonical.classifications = classifications;
      }

      this.getStore().upsertEntry(entry);
  }

  getVideos() {
    return this.library;
  }

  async getVideo(relPath: string): Promise<VideoEntry | null> {
    if (relPath.includes("..")) return null;
    let entry = this.byPath.get(relPath) || this.library.find((v) => v.path === relPath);
    if (!entry) {
      const fullPath = join(CONFIG.DATA_DIR, relPath);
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

  async deleteVideo(relPath: string) {
    if (relPath.includes("..")) throw new Error("Invalid path");
    const fullPath = join(CONFIG.DATA_DIR, relPath);

    await Deno.remove(fullPath);
    try {
      await Deno.remove(fullPath + ".json");
    } catch { /* JSON may not exist */ }
    try {
      await Deno.remove(fullPath + ".m3u8");
    } catch { /* m3u8 may not exist */ }

    this.library = this.library.filter((v) => v.path !== relPath);
    this.byPath.delete(relPath);
    this.getStore().deletePath(relPath);
    this.bumpRevision();
  }

  async moveVideo(relPath: string): Promise<string> {
    if (relPath.includes("..")) throw new Error("Invalid path");

    let destRelPath = "";
    if (relPath.startsWith("NVR-blank/")) {
      destRelPath = relPath.replace("NVR-blank/", "NVR-upload/");
    } else if (relPath.startsWith("NVR-unprocessed/")) {
      destRelPath = relPath.replace("NVR-unprocessed/", "NVR-upload/");
    } else {
      throw new Error("Invalid source directory");
    }

    const fullSrcPath = join(CONFIG.DATA_DIR, relPath);
    const fullDestPath = join(CONFIG.DATA_DIR, destRelPath);

    await ensureDir(dirname(fullDestPath));
    await Deno.rename(fullSrcPath, fullDestPath);

    try {
      await Deno.rename(fullSrcPath + ".json", fullDestPath + ".json");
    } catch { /* JSON may not exist */ }
    try {
      await Deno.rename(fullSrcPath + ".m3u8", fullDestPath + ".m3u8");
    } catch { /* m3u8 may not exist */ }

    this.library = this.library.filter((v) => v.path !== relPath);
    this.byPath.delete(relPath);
    this.getStore().deletePath(relPath);
    this.bumpRevision();
    return destRelPath;
  }
}

export const libraryService = new LibraryService();
