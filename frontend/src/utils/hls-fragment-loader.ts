import type {
  FragmentLoaderConstructor,
  FragmentLoaderContext,
  HlsConfig,
  Loader,
  LoaderCallbacks,
  LoaderConfiguration,
  LoaderResponse,
  LoaderStats,
} from "hls.js";

const DEFAULT_VIDEO_TIMESCALE = 150000;
const DEFAULT_MAX_FRAGMENTS_PER_WINDOW = 10;
const DEFAULT_MAX_BYTES_PER_WINDOW = 16 * 1024 * 1024; // 16 MiB
const DEFAULT_MAX_CACHE_BYTES = 32 * 1024 * 1024; // 32 MiB
const DEFAULT_MAX_CONCURRENT_WINDOWS = 2;
const DEFAULT_PIPELINE_THRESHOLD_FRAGMENTS = 5;
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 30000;

export interface PlaylistFragmentLike {
  sn: number | "initSegment";
  start: number;
  url: string;
  byteRangeStartOffset?: number;
  byteRangeEndOffset?: number;
}

export interface CoalescingFragmentSessionOptions {
  getFragments: (level: number) => readonly PlaylistFragmentLike[] | undefined;
  fetchImpl?: typeof fetch;
  maxFragmentsPerWindow?: number;
  maxBytesPerWindow?: number;
  maxCacheBytes?: number;
  maxConcurrentWindows?: number;
  pipelineThresholdFragments?: number;
  streamIdleTimeoutMs?: number;
}

interface WindowFragmentSpec {
  sn: number;
  startSec: number;
  url: string;
  byteStart: number;
  byteEnd: number;
}

interface CachedFragmentEntry {
  rawBytes: Uint8Array;
  startSec: number;
  url: string;
  statusCode: number;
}

interface FragmentLoadResult {
  buffer: ArrayBuffer;
  statusCode: number;
  url: string;
}

class HttpStatusError extends Error {
  readonly statusCode: number;
  readonly statusText: string;

  constructor(statusCode: number, statusText: string) {
    super(`HTTP ${statusCode} ${statusText}`);
    this.name = "HttpStatusError";
    this.statusCode = statusCode;
    this.statusText = statusText;
  }
}

function createAbortError(): Error {
  const err = new Error("Aborted");
  err.name = "AbortError";
  return err;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function createInitialLoaderStats(): LoaderStats {
  return {
    aborted: false,
    loaded: 0,
    retry: 0,
    total: 0,
    chunkCount: 0,
    bwEstimate: 0,
    loading: { start: 0, first: 0, end: 0 },
    parsing: { start: 0, end: 0 },
    buffering: { start: 0, first: 0, end: 0 },
  };
}

function sliceExactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
}

export function extractTimescale(buffer: Uint8Array): number {
  for (let i = 0; i <= buffer.length - 24; i++) {
    if (
      buffer[i] === 0x6d && // 'm'
      buffer[i + 1] === 0x64 && // 'd'
      buffer[i + 2] === 0x68 && // 'h'
      buffer[i + 3] === 0x64 // 'd'
    ) {
      const version = buffer[i + 4];
      const view = new DataView(buffer.buffer, buffer.byteOffset + i);
      const timescale = version === 1 ? view.getUint32(24) : view.getUint32(16);
      if (timescale > 0) return timescale;
    }
  }
  return DEFAULT_VIDEO_TIMESCALE;
}

export function sanitizeFragment(
  data: Uint8Array,
  startTimeSec: number,
  timescale: number,
): Uint8Array {
  if (data.length < 16) return data;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);

  // Check if first box is moof
  const moofSize = view.getUint32(0);
  const tag = String.fromCharCode(data[4], data[5], data[6], data[7]);
  if (tag !== "moof" || moofSize > data.length || moofSize < 16) return data;

  let moofOffset = 8;
  let mfhdBox: Uint8Array | null = null;
  let videoTraf: Uint8Array | null = null;

  while (moofOffset + 8 <= moofSize) {
    const boxSize = view.getUint32(moofOffset);
    const boxTag = String.fromCharCode(
      data[moofOffset + 4],
      data[moofOffset + 5],
      data[moofOffset + 6],
      data[moofOffset + 7],
    );
    if (boxSize < 8 || moofOffset + boxSize > moofSize) break;

    if (boxTag === "mfhd") {
      mfhdBox = data.subarray(moofOffset, moofOffset + boxSize);
    } else if (boxTag === "traf") {
      // Find tfhd inside traf to check track ID
      let trafOffset = moofOffset + 8;
      let trackId = 0;
      while (trafOffset + 8 <= moofOffset + boxSize) {
        const childSize = view.getUint32(trafOffset);
        const childTag = String.fromCharCode(
          data[trafOffset + 4],
          data[trafOffset + 5],
          data[trafOffset + 6],
          data[trafOffset + 7],
        );
        if (childSize < 8) break;
        if (childTag === "tfhd" && trafOffset + 16 <= moofOffset + boxSize) {
          trackId = view.getUint32(trafOffset + 12);
          break;
        }
        trafOffset += childSize;
      }
      if (trackId === 1) {
        videoTraf = data.subarray(moofOffset, moofOffset + boxSize);
      }
    }
    moofOffset += boxSize;
  }

  if (!mfhdBox || !videoTraf) return data;

  // Deconstruct videoTraf boxes into an array of boxes
  const trafBoxes: { tag: string; data: Uint8Array }[] = [];
  let trafPos = 8;
  let tfdtFound = false;
  const trafView = new DataView(
    videoTraf.buffer,
    videoTraf.byteOffset,
    videoTraf.byteLength,
  );

  while (trafPos + 8 <= videoTraf.length) {
    const childSize = trafView.getUint32(trafPos);
    const childTag = String.fromCharCode(
      videoTraf[trafPos + 4],
      videoTraf[trafPos + 5],
      videoTraf[trafPos + 6],
      videoTraf[trafPos + 7],
    );
    if (childSize < 8 || trafPos + childSize > videoTraf.length) break;

    const boxBytes = videoTraf.slice(trafPos, trafPos + childSize);

    if (childTag === "tfhd") {
      // tfhd: size(4), 'tfhd'(4), ver(1), flags(3), track_id(4)
      const flags = (boxBytes[9] << 16) | (boxBytes[10] << 8) | boxBytes[11];
      const trackId = new DataView(
        boxBytes.buffer,
        boxBytes.byteOffset,
      ).getUint32(12);

      let optionalFieldsOffset = 16;
      if (flags & 0x000001) {
        // base-data-offset present (8 bytes) -> MUST be stripped for MSE compliance
        optionalFieldsOffset += 8;
      }
      const restOfTfhd = boxBytes.subarray(optionalFieldsOffset);

      // New flags: clear 0x000001 (base-data-offset), set 0x020000 (default-base-is-moof)
      const newFlags = (flags & ~0x000001) | 0x020000;
      const newTfhdLen = 16 + restOfTfhd.length;
      const newTfhd = new Uint8Array(newTfhdLen);
      const newTfhdView = new DataView(newTfhd.buffer);
      newTfhdView.setUint32(0, newTfhdLen);
      newTfhd.set([0x74, 0x66, 0x68, 0x64], 4); // "tfhd"
      newTfhd[8] = boxBytes[8]; // version
      newTfhd[9] = (newFlags >> 16) & 0xff;
      newTfhd[10] = (newFlags >> 8) & 0xff;
      newTfhd[11] = newFlags & 0xff;
      newTfhdView.setUint32(12, trackId);
      newTfhd.set(restOfTfhd, 16);

      trafBoxes.push({ tag: childTag, data: newTfhd });
    } else if (childTag === "tfdt") {
      tfdtFound = true;
      trafBoxes.push({ tag: childTag, data: boxBytes });
    } else if (childTag === "trun") {
      // In trun: size(4), 'trun'(4), ver(1), flags(3), sample_count(4)
      const flags = (boxBytes[9] << 16) | (boxBytes[10] << 8) | boxBytes[11];
      const sampleCount = new DataView(
        boxBytes.buffer,
        boxBytes.byteOffset,
      ).getUint32(12);

      let trunBox: Uint8Array;
      if (flags & 0x000001) {
        trunBox = boxBytes;
      } else {
        // Add data-offset (4 bytes) and set flag 0x000001
        const newFlags = flags | 0x000001;
        const newLen = boxBytes.length + 4;
        trunBox = new Uint8Array(newLen);
        const trunView = new DataView(trunBox.buffer);
        trunView.setUint32(0, newLen);
        trunBox.set([0x74, 0x72, 0x75, 0x6e], 4); // "trun"
        trunBox[8] = boxBytes[8]; // version
        trunBox[9] = (newFlags >> 16) & 0xff;
        trunBox[10] = (newFlags >> 8) & 0xff;
        trunBox[11] = newFlags & 0xff;
        trunView.setUint32(12, sampleCount);
        trunView.setUint32(16, 0); // placeholder for data-offset
        trunBox.set(boxBytes.subarray(16), 20);
      }
      trafBoxes.push({ tag: childTag, data: trunBox });
    } else {
      trafBoxes.push({ tag: childTag, data: boxBytes });
    }

    trafPos += childSize;
  }

  // If no tfdt, inject one (version 1, 20 bytes) right after tfhd
  if (!tfdtFound) {
    const tfdtBox = new Uint8Array(20);
    const tfdtView = new DataView(tfdtBox.buffer);
    tfdtView.setUint32(0, 20);
    tfdtBox.set([0x74, 0x66, 0x64, 0x74], 4); // "tfdt"
    tfdtBox[8] = 1; // version 1
    const ticks = BigInt(Math.max(0, Math.round(startTimeSec * timescale)));
    tfdtView.setBigUint64(12, ticks);
    trafBoxes.splice(1, 0, { tag: "tfdt", data: tfdtBox });
  }

  // Calculate new video_traf length
  const trafPayloadLen = trafBoxes.reduce((sum, item) => sum + item.data.length, 0);
  const newTrafLen = 8 + trafPayloadLen;
  const newTraf = new Uint8Array(newTrafLen);
  const newTrafView = new DataView(newTraf.buffer);
  newTrafView.setUint32(0, newTrafLen);
  newTraf.set([0x74, 0x72, 0x61, 0x66], 4); // "traf"

  let offsetInTraf = 8;
  for (const item of trafBoxes) {
    newTraf.set(item.data, offsetInTraf);
    offsetInTraf += item.data.length;
  }

  // Calculate newMoofLen: 8 (moof header) + mfhdBox.length + newTraf.length
  const newMoofLen = 8 + mfhdBox.length + newTraf.length;
  const dataOffsetVal = newMoofLen + 8; // start of mdat payload

  // Write data_offset into trun in newTraf
  for (let scanOffset = 8; scanOffset + 8 <= newTraf.length; ) {
    const boxSize = newTrafView.getUint32(scanOffset);
    const boxTag = String.fromCharCode(
      newTraf[scanOffset + 4],
      newTraf[scanOffset + 5],
      newTraf[scanOffset + 6],
      newTraf[scanOffset + 7],
    );
    if (boxSize < 8) break;
    if (boxTag === "trun" && scanOffset + 20 <= newTraf.length) {
      newTrafView.setInt32(scanOffset + 16, dataOffsetVal);
      break;
    }
    scanOffset += boxSize;
  }

  // Construct new moof
  const newMoof = new Uint8Array(newMoofLen);
  const newMoofView = new DataView(newMoof.buffer);
  newMoofView.setUint32(0, newMoofLen);
  newMoof.set([0x6d, 0x6f, 0x6f, 0x66], 4); // "moof"
  newMoof.set(mfhdBox, 8);
  newMoof.set(newTraf, 8 + mfhdBox.length);

  // Combine new moof with mdat
  const mdatData = data.subarray(moofSize);
  const result = new Uint8Array(newMoofLen + mdatData.length);
  result.set(newMoof, 0);
  result.set(mdatData, newMoofLen);
  return result;
}

interface PendingWaiter {
  resolve: (entry: CachedFragmentEntry) => void;
  reject: (error: unknown) => void;
}

class ActiveCoalescedWindow {
  readonly specs: readonly WindowFragmentSpec[];
  readonly snSet: ReadonlySet<number>;
  readonly abortController = new AbortController();
  readonly waiters = new Map<number, Set<PendingWaiter>>();
  private readonly completedInWindow = new Set<number>();

  constructor(specs: readonly WindowFragmentSpec[]) {
    this.specs = specs;
    this.snSet = new Set(specs.map((spec) => spec.sn));
  }

  contains(sn: number): boolean {
    return this.snSet.has(sn) && !this.completedInWindow.has(sn);
  }

  markCompleted(sn: number): void {
    this.completedInWindow.add(sn);
  }

  hasPendingWaiters(): boolean {
    for (const waiterSet of this.waiters.values()) {
      if (waiterSet.size > 0) return true;
    }
    return false;
  }

  waitForFragment(
    sn: number,
    signal: AbortSignal,
    onAllWaitersAborted: () => void,
  ): Promise<CachedFragmentEntry> {
    if (signal.aborted) {
      return Promise.reject(createAbortError());
    }

    return new Promise<CachedFragmentEntry>((resolve, reject) => {
      const waiter: PendingWaiter = {
        resolve: (entry) => {
          signal.removeEventListener("abort", handleAbort);
          resolve(entry);
        },
        reject: (error) => {
          signal.removeEventListener("abort", handleAbort);
          reject(error);
        },
      };

      const handleAbort = () => {
        const setForSn = this.waiters.get(sn);
        if (setForSn) {
          setForSn.delete(waiter);
          if (setForSn.size === 0) {
            this.waiters.delete(sn);
          }
        }
        reject(createAbortError());
        if (!this.hasPendingWaiters()) {
          onAllWaitersAborted();
        }
      };

      let setForSn = this.waiters.get(sn);
      if (!setForSn) {
        setForSn = new Set();
        this.waiters.set(sn, setForSn);
      }
      setForSn.add(waiter);
      signal.addEventListener("abort", handleAbort, { once: true });
    });
  }

  resolveWaitersFor(sn: number, entry: CachedFragmentEntry): boolean {
    const setForSn = this.waiters.get(sn);
    if (!setForSn || setForSn.size === 0) {
      return false;
    }
    this.waiters.delete(sn);
    for (const waiter of setForSn) {
      waiter.resolve(entry);
    }
    return true;
  }

  rejectRemainingWaiters(error: unknown): void {
    for (const setForSn of this.waiters.values()) {
      for (const waiter of setForSn) {
        waiter.reject(error);
      }
    }
    this.waiters.clear();
  }

  abort(): void {
    this.abortController.abort();
    this.rejectRemainingWaiters(createAbortError());
  }
}

export class CoalescingFragmentSession {
  private readonly getFragments: (
    level: number,
  ) => readonly PlaylistFragmentLike[] | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly maxFragmentsPerWindow: number;
  private readonly maxBytesPerWindow: number;
  private readonly maxCacheBytes: number;
  private readonly maxConcurrentWindows: number;
  private readonly pipelineThresholdFragments: number;
  private readonly streamIdleTimeoutMs: number;

  private timescale = DEFAULT_VIDEO_TIMESCALE;
  private initTimescalePromise: Promise<number> | null = null;
  private readonly cachedFragments = new Map<number, CachedFragmentEntry>();
  private cachedBytes = 0;
  private readonly activeWindows = new Set<ActiveCoalescedWindow>();
  private destroyed = false;

  constructor(options: CoalescingFragmentSessionOptions) {
    this.getFragments = options.getFragments;
    this.fetchImpl = options.fetchImpl ?? ((...args) => globalThis.fetch(...args));
    this.maxFragmentsPerWindow =
      options.maxFragmentsPerWindow ?? DEFAULT_MAX_FRAGMENTS_PER_WINDOW;
    this.maxBytesPerWindow =
      options.maxBytesPerWindow ?? DEFAULT_MAX_BYTES_PER_WINDOW;
    this.maxCacheBytes = options.maxCacheBytes ?? DEFAULT_MAX_CACHE_BYTES;
    this.maxConcurrentWindows =
      options.maxConcurrentWindows ?? DEFAULT_MAX_CONCURRENT_WINDOWS;
    this.pipelineThresholdFragments =
      options.pipelineThresholdFragments ??
      DEFAULT_PIPELINE_THRESHOLD_FRAGMENTS;
    this.streamIdleTimeoutMs =
      options.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS;
  }

  get currentCachedBytes(): number {
    return this.cachedBytes;
  }

  get activeWindowCount(): number {
    return this.activeWindows.size;
  }

  destroy(): void {
    this.destroyed = true;
    this.abortAllWindows();
    this.cachedFragments.clear();
    this.cachedBytes = 0;
  }

  createLoaderClass(): FragmentLoaderConstructor {
    const session = this;

    class SessionBoundFragmentLoader implements Loader<FragmentLoaderContext> {
      context: FragmentLoaderContext | null = null;
      stats: LoaderStats = createInitialLoaderStats();
      private requestAbortController: AbortController | null = null;
      private timeoutHandle: ReturnType<typeof setTimeout> | null = null;
      private callbacks: LoaderCallbacks<FragmentLoaderContext> | null = null;
      private finished = false;

      constructor(_config: HlsConfig) {}

      destroy(): void {
        this.clearTimer();
        if (this.requestAbortController && !this.finished) {
          this.stats.aborted = true;
          this.requestAbortController.abort();
        }
        this.requestAbortController = null;
        this.callbacks = null;
        this.context = null;
      }

      abort(): void {
        if (this.finished) return;
        this.finished = true;
        this.clearTimer();
        this.stats.aborted = true;
        if (this.requestAbortController) {
          this.requestAbortController.abort();
          this.requestAbortController = null;
        }
        if (this.callbacks?.onAbort && this.context) {
          this.callbacks.onAbort(this.stats, this.context, null);
        }
      }

      getCacheAge(): number | null {
        return null;
      }

      getResponseHeader(_name: string): string | null {
        return null;
      }

      load(
        context: FragmentLoaderContext,
        config: LoaderConfiguration,
        callbacks: LoaderCallbacks<FragmentLoaderContext>,
      ): void {
        this.context = context;
        this.callbacks = callbacks;
        this.finished = false;

        const stats = this.stats;
        stats.aborted = false;
        stats.loaded = 0;
        stats.loading.start = performance.now();
        stats.loading.first = 0;
        stats.loading.end = 0;

        const abortController = new AbortController();
        this.requestAbortController = abortController;

        const timeoutMs =
          config.loadPolicy?.maxLoadTimeMs ?? config.timeout ?? 60000;
        if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
          this.timeoutHandle = setTimeout(() => {
            if (this.finished) return;
            this.finished = true;
            this.clearTimer();
            stats.aborted = true;
            abortController.abort();
            this.requestAbortController = null;
            callbacks.onTimeout(stats, context, null);
          }, timeoutMs);
        }

        session
          .loadContext(context, abortController.signal)
          .then((result) => {
            if (this.finished || stats.aborted) return;
            this.finished = true;
            this.clearTimer();
            this.requestAbortController = null;

            const now = performance.now();
            stats.loading.first = Math.max(now, stats.loading.start);
            stats.loading.end = Math.max(now, stats.loading.first);
            stats.loaded = result.buffer.byteLength;
            stats.total = result.buffer.byteLength;
            const durationMs = Math.max(
              1,
              stats.loading.end - stats.loading.start,
            );
            stats.bwEstimate = (stats.total * 8000) / durationMs;

            const response: LoaderResponse = {
              url: result.url,
              data: result.buffer,
              code: result.statusCode,
            };
            callbacks.onSuccess(response, stats, context, null);
          })
          .catch((error: unknown) => {
            if (this.finished || stats.aborted || isAbortError(error)) {
              return;
            }
            this.finished = true;
            this.clearTimer();
            this.requestAbortController = null;

            const code = error instanceof HttpStatusError ? error.statusCode : 0;
            const text =
              error instanceof HttpStatusError
                ? error.statusText
                : error instanceof Error
                  ? error.message
                  : String(error);
            callbacks.onError({ code, text }, context, null, stats);
          });
      }

      private clearTimer(): void {
        if (this.timeoutHandle !== null) {
          clearTimeout(this.timeoutHandle);
          this.timeoutHandle = null;
        }
      }
    }

    return SessionBoundFragmentLoader;
  }

  async loadContext(
    context: FragmentLoaderContext,
    signal: AbortSignal,
  ): Promise<FragmentLoadResult> {
    if (this.destroyed) {
      throw createAbortError();
    }

    const frag = context.frag;
    const isMediaFragWithRange =
      frag &&
      typeof frag.sn === "number" &&
      typeof context.rangeStart === "number" &&
      typeof context.rangeEnd === "number" &&
      context.rangeEnd > context.rangeStart;

    if (!isMediaFragWithRange) {
      return await this.loadSingleRequest(context, signal);
    }

    const spec: WindowFragmentSpec = {
      sn: frag.sn as number,
      startSec: frag.start ?? 0,
      url: context.url,
      byteStart: context.rangeStart as number,
      byteEnd: context.rangeEnd as number,
    };

    return await this.loadMediaFragment(spec, frag.level ?? 0, context.headers, signal);
  }

  private async resolveTimescale(): Promise<number> {
    if (this.initTimescalePromise) {
      try {
        return await this.initTimescalePromise;
      } catch {
        return this.timescale;
      }
    }
    return this.timescale;
  }

  private async loadSingleRequest(
    context: FragmentLoaderContext,
    signal: AbortSignal,
  ): Promise<FragmentLoadResult> {
    const headers: Record<string, string> = { ...(context.headers ?? {}) };
    if (
      typeof context.rangeStart === "number" &&
      typeof context.rangeEnd === "number" &&
      context.rangeEnd > context.rangeStart
    ) {
      headers["Range"] = `bytes=${context.rangeStart}-${context.rangeEnd - 1}`;
    }

    const isInitSegment = context.frag?.sn === "initSegment";
    let resolveInitTimescale: ((timescale: number) => void) | null = null;
    if (isInitSegment) {
      this.initTimescalePromise = new Promise<number>((resolve) => {
        resolveInitTimescale = resolve;
      });
    }

    try {
      const response = await this.fetchImpl(context.url, { headers, signal });
      if (response.status < 200 || response.status >= 300) {
        throw new HttpStatusError(response.status, response.statusText);
      }

      const rawBuffer = await response.arrayBuffer();
      const rawBytes = new Uint8Array(rawBuffer);

      if (rawBytes.byteLength >= 16) {
        const boxTag = String.fromCharCode(
          rawBytes[4],
          rawBytes[5],
          rawBytes[6],
          rawBytes[7],
        );
        if (boxTag === "ftyp" || boxTag === "moov") {
          this.timescale = extractTimescale(rawBytes);
          resolveInitTimescale?.(this.timescale);
          resolveInitTimescale = null;
          return {
            buffer: rawBuffer,
            statusCode: response.status,
            url: response.url || context.url,
          };
        }
        if (boxTag === "moof") {
          const timescale = await this.resolveTimescale();
          const sanitized = sanitizeFragment(
            rawBytes,
            context.frag?.start ?? 0,
            timescale,
          );
          return {
            buffer: sliceExactArrayBuffer(sanitized),
            statusCode: response.status,
            url: response.url || context.url,
          };
        }
      }

      resolveInitTimescale?.(this.timescale);
      resolveInitTimescale = null;
      return {
        buffer: rawBuffer,
        statusCode: response.status,
        url: response.url || context.url,
      };
    } finally {
      if (resolveInitTimescale) {
        (resolveInitTimescale as (timescale: number) => void)(this.timescale);
      }
    }
  }

  private async loadMediaFragment(
    spec: WindowFragmentSpec,
    level: number,
    headers: Record<string, string> | undefined,
    signal: AbortSignal,
  ): Promise<FragmentLoadResult> {
    if (signal.aborted) {
      throw createAbortError();
    }

    // 1. Direct RAM cache hit
    const cached = this.consumeCachedFragment(spec.sn);
    if (cached) {
      this.evictBehind(spec.sn - 1);
      this.maybePipelineNextWindow(spec.sn, level, headers);
      return await this.finalizeMediaEntry(cached, spec.startSec);
    }

    // 2. Currently streaming inside an active coalesced window
    const existingWindow = this.findWindowContaining(spec.sn);
    if (existingWindow) {
      this.evictBehind(spec.sn - 1);
      this.maybePipelineNextWindow(spec.sn, level, headers);
      const entry = await existingWindow.waitForFragment(
        spec.sn,
        signal,
        () => {
          existingWindow.abort();
          this.activeWindows.delete(existingWindow);
        },
      );
      return await this.finalizeMediaEntry(entry, spec.startSec);
    }

    // 3. Miss (initial load or seek outside prefetched windows): abort stale streams and open new window
    this.abortAllWindows();
    this.pruneDisjointCache(spec.sn);

    const plan = this.buildWindowPlan(spec.sn, level, spec);
    const nextWindow = this.startWindow(plan, headers);
    const entry = await nextWindow.waitForFragment(spec.sn, signal, () => {
      nextWindow.abort();
      this.activeWindows.delete(nextWindow);
    });
    this.maybePipelineNextWindow(spec.sn, level, headers);
    return await this.finalizeMediaEntry(entry, spec.startSec);
  }

  private async finalizeMediaEntry(
    entry: CachedFragmentEntry,
    fallbackStartSec: number,
  ): Promise<FragmentLoadResult> {
    const rawBytes = entry.rawBytes;
    if (rawBytes.byteLength >= 16) {
      const boxTag = String.fromCharCode(
        rawBytes[4],
        rawBytes[5],
        rawBytes[6],
        rawBytes[7],
      );
      if (boxTag === "moof") {
        const timescale = await this.resolveTimescale();
        const sanitized = sanitizeFragment(
          rawBytes,
          entry.startSec ?? fallbackStartSec,
          timescale,
        );
        return {
          buffer: sliceExactArrayBuffer(sanitized),
          statusCode: entry.statusCode,
          url: entry.url,
        };
      }
    }
    return {
      buffer: sliceExactArrayBuffer(rawBytes),
      statusCode: entry.statusCode,
      url: entry.url,
    };
  }

  private buildWindowPlan(
    startSn: number,
    level: number,
    fallbackSpec: WindowFragmentSpec,
  ): WindowFragmentSpec[] {
    const playlistFrags = this.getFragments(level);
    if (!playlistFrags || playlistFrags.length === 0) {
      return [fallbackSpec];
    }

    const startIndex = playlistFrags.findIndex((item) => item.sn === startSn);
    if (startIndex === -1) {
      return [fallbackSpec];
    }

    const firstFrag = playlistFrags[startIndex];
    if (
      typeof firstFrag.sn !== "number" ||
      typeof firstFrag.byteRangeStartOffset !== "number" ||
      typeof firstFrag.byteRangeEndOffset !== "number" ||
      firstFrag.byteRangeEndOffset <= firstFrag.byteRangeStartOffset
    ) {
      return [fallbackSpec];
    }

    const plan: WindowFragmentSpec[] = [
      {
        sn: firstFrag.sn,
        startSec: firstFrag.start,
        url: firstFrag.url || fallbackSpec.url,
        byteStart: firstFrag.byteRangeStartOffset,
        byteEnd: firstFrag.byteRangeEndOffset,
      },
    ];

    const windowByteStart = plan[0].byteStart;
    const baseUrl = plan[0].url;
    let previousByteEnd = plan[0].byteEnd;

    for (
      let i = startIndex + 1;
      i < playlistFrags.length && plan.length < this.maxFragmentsPerWindow;
      i++
    ) {
      const candidate = playlistFrags[i];
      if (typeof candidate.sn !== "number") break;
      const candidateUrl = candidate.url || baseUrl;
      if (candidateUrl !== baseUrl) break;

      const candidateStart = candidate.byteRangeStartOffset;
      const candidateEnd = candidate.byteRangeEndOffset;
      if (
        typeof candidateStart !== "number" ||
        typeof candidateEnd !== "number" ||
        candidateEnd <= candidateStart
      ) {
        break;
      }

      // Require strict byte contiguity in the underlying fMP4
      if (candidateStart !== previousByteEnd) break;

      // Enforce per-window byte ceiling after the first fragment
      if (candidateEnd - windowByteStart > this.maxBytesPerWindow) break;

      // Stop if already cached or actively streaming
      if (
        this.cachedFragments.has(candidate.sn) ||
        this.findWindowContaining(candidate.sn) !== null
      ) {
        break;
      }

      plan.push({
        sn: candidate.sn,
        startSec: candidate.start,
        url: candidateUrl,
        byteStart: candidateStart,
        byteEnd: candidateEnd,
      });
      previousByteEnd = candidateEnd;
    }

    return plan;
  }

  private maybePipelineNextWindow(
    currentSn: number,
    level: number,
    headers: Record<string, string> | undefined,
  ): void {
    if (this.destroyed) return;
    if (this.activeWindows.size >= this.maxConcurrentWindows) return;
    if (this.cachedBytes >= this.maxCacheBytes) return;

    const playlistFrags = this.getFragments(level);
    if (!playlistFrags || playlistFrags.length === 0) return;

    let coveredAhead = 0;
    let probeSn = currentSn + 1;
    while (
      this.cachedFragments.has(probeSn) ||
      this.findWindowContaining(probeSn) !== null
    ) {
      coveredAhead++;
      probeSn++;
    }

    if (coveredAhead >= this.pipelineThresholdFragments) {
      return;
    }

    const nextFrag = playlistFrags.find((item) => item.sn === probeSn);
    if (
      !nextFrag ||
      typeof nextFrag.sn !== "number" ||
      typeof nextFrag.byteRangeStartOffset !== "number" ||
      typeof nextFrag.byteRangeEndOffset !== "number" ||
      nextFrag.byteRangeEndOffset <= nextFrag.byteRangeStartOffset
    ) {
      return;
    }

    // Verify contiguity from probeSn - 1 so we don't pipeline across a discontinuity unless immediately next
    const fallbackSpec: WindowFragmentSpec = {
      sn: nextFrag.sn,
      startSec: nextFrag.start,
      url: nextFrag.url,
      byteStart: nextFrag.byteRangeStartOffset,
      byteEnd: nextFrag.byteRangeEndOffset,
    };

    const nextPlan = this.buildWindowPlan(probeSn, level, fallbackSpec);
    if (nextPlan.length > 0) {
      this.startWindow(nextPlan, headers);
    }
  }

  private startWindow(
    plan: readonly WindowFragmentSpec[],
    headers: Record<string, string> | undefined,
  ): ActiveCoalescedWindow {
    const activeWindow = new ActiveCoalescedWindow(plan);
    this.activeWindows.add(activeWindow);

    this.runWindowStream(activeWindow, headers).catch(() => {
      // Waiters receive rejections directly via rejectRemainingWaiters; background-only windows fail silently
    });

    return activeWindow;
  }

  private async runWindowStream(
    activeWindow: ActiveCoalescedWindow,
    extraHeaders: Record<string, string> | undefined,
  ): Promise<void> {
    const specs = activeWindow.specs;
    const firstSpec = specs[0];
    const lastSpec = specs[specs.length - 1];
    const windowByteStart = firstSpec.byteStart;
    const windowByteEnd = lastSpec.byteEnd;

    const headers: Record<string, string> = {
      ...(extraHeaders ?? {}),
      Range: `bytes=${windowByteStart}-${windowByteEnd - 1}`,
    };

    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    const resetIdleTimer = () => {
      if (idleTimer !== null) clearTimeout(idleTimer);
      if (
        Number.isFinite(this.streamIdleTimeoutMs) &&
        this.streamIdleTimeoutMs > 0
      ) {
        idleTimer = setTimeout(() => {
          activeWindow.abort();
        }, this.streamIdleTimeoutMs);
      }
    };
    const clearIdleTimer = () => {
      if (idleTimer !== null) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };

    try {
      resetIdleTimer();
      const response = await this.fetchImpl(firstSpec.url, {
        headers,
        signal: activeWindow.abortController.signal,
      });
      resetIdleTimer();

      if (response.status < 200 || response.status >= 300) {
        throw new HttpStatusError(response.status, response.statusText);
      }
      if (response.status === 200 && windowByteStart > 0) {
        throw new Error(
          `Expected 206 Partial Content for non-zero Range request on ${firstSpec.url}, received 200`,
        );
      }

      const resolvedUrl = response.url || firstSpec.url;
      const statusCode = response.status;

      let specIndex = 0;
      let currentBuffer = new Uint8Array(
        specs[0].byteEnd - specs[0].byteStart,
      );
      let writtenInCurrent = 0;

      const pushChunk = (chunk: Uint8Array) => {
        let chunkOffset = 0;
        while (chunkOffset < chunk.byteLength && specIndex < specs.length) {
          const remainingForFragment =
            currentBuffer.byteLength - writtenInCurrent;
          const availableInChunk = chunk.byteLength - chunkOffset;
          const copyLength = Math.min(remainingForFragment, availableInChunk);

          currentBuffer.set(
            chunk.subarray(chunkOffset, chunkOffset + copyLength),
            writtenInCurrent,
          );
          writtenInCurrent += copyLength;
          chunkOffset += copyLength;

          if (writtenInCurrent === currentBuffer.byteLength) {
            const completedSpec = specs[specIndex];
            const entry: CachedFragmentEntry = {
              rawBytes: currentBuffer,
              startSec: completedSpec.startSec,
              url: resolvedUrl,
              statusCode,
            };
            activeWindow.markCompleted(completedSpec.sn);
            if (!activeWindow.resolveWaitersFor(completedSpec.sn, entry)) {
              this.storeCachedFragment(completedSpec.sn, entry);
            }

            specIndex++;
            writtenInCurrent = 0;
            if (specIndex < specs.length) {
              currentBuffer = new Uint8Array(
                specs[specIndex].byteEnd - specs[specIndex].byteStart,
              );
            }
          }
        }
      };

      if (response.body) {
        const reader = response.body.getReader();
        try {
          while (specIndex < specs.length) {
            const { done, value } = await reader.read();
            resetIdleTimer();
            if (done) break;
            if (value && value.byteLength > 0) {
              pushChunk(value);
            }
          }
          if (specIndex >= specs.length) {
            await reader.cancel().catch(() => {});
          }
        } finally {
          reader.releaseLock();
        }
      } else {
        const fullBuffer = new Uint8Array(await response.arrayBuffer());
        resetIdleTimer();
        pushChunk(fullBuffer);
      }

      if (specIndex < specs.length) {
        throw new Error(
          `Premature EOF in coalesced Range response at fragment sn=${specs[specIndex].sn}`,
        );
      }
    } catch (error) {
      activeWindow.rejectRemainingWaiters(error);
      throw error;
    } finally {
      clearIdleTimer();
      this.activeWindows.delete(activeWindow);
    }
  }

  private storeCachedFragment(sn: number, entry: CachedFragmentEntry): void {
    if (this.destroyed) return;
    const existing = this.cachedFragments.get(sn);
    if (existing) {
      this.cachedBytes -= existing.rawBytes.byteLength;
      this.cachedFragments.delete(sn);
    }

    this.cachedFragments.set(sn, entry);
    this.cachedBytes += entry.rawBytes.byteLength;

    while (
      this.cachedBytes > this.maxCacheBytes &&
      this.cachedFragments.size > 1
    ) {
      const oldestKey = this.cachedFragments.keys().next().value;
      if (oldestKey === undefined) break;
      const oldestEntry = this.cachedFragments.get(oldestKey);
      this.cachedFragments.delete(oldestKey);
      if (oldestEntry) {
        this.cachedBytes -= oldestEntry.rawBytes.byteLength;
      }
    }
  }

  private consumeCachedFragment(sn: number): CachedFragmentEntry | undefined {
    const entry = this.cachedFragments.get(sn);
    if (!entry) return undefined;
    this.cachedFragments.delete(sn);
    this.cachedBytes -= entry.rawBytes.byteLength;
    return entry;
  }

  private evictBehind(minSnToKeep: number): void {
    for (const [sn, entry] of this.cachedFragments) {
      if (sn < minSnToKeep) {
        this.cachedFragments.delete(sn);
        this.cachedBytes -= entry.rawBytes.byteLength;
      }
    }
  }

  private pruneDisjointCache(targetSn: number): void {
    const maxAheadSn = targetSn + this.maxFragmentsPerWindow * 2;
    for (const [sn, entry] of this.cachedFragments) {
      if (sn < targetSn || sn > maxAheadSn) {
        this.cachedFragments.delete(sn);
        this.cachedBytes -= entry.rawBytes.byteLength;
      }
    }
  }

  private findWindowContaining(sn: number): ActiveCoalescedWindow | null {
    for (const activeWindow of this.activeWindows) {
      if (activeWindow.contains(sn)) {
        return activeWindow;
      }
    }
    return null;
  }

  private abortAllWindows(): void {
    for (const activeWindow of this.activeWindows) {
      activeWindow.abort();
    }
    this.activeWindows.clear();
  }
}
