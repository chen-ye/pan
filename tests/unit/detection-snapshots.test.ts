import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Result } from "../../frontend/src/types.ts";

class MockHls {
  static Events = {
    DESTROYING: "hlsDestroying",
    MANIFEST_PARSED: "hlsManifestParsed",
    FRAG_LOADED: "hlsFragLoaded",
    ERROR: "hlsError",
  };
  static ErrorTypes = {
    NETWORK_ERROR: "networkError",
    MEDIA_ERROR: "mediaError",
  };
  static instances: MockHls[] = [];

  static isSupported() {
    return true;
  }

  listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  sourceUrl = "";
  destroyed = false;

  constructor(_config?: unknown) {
    MockHls.instances.push(this);
  }

  on(eventName: string, handler: (...args: unknown[]) => void) {
    let set = this.listeners.get(eventName);
    if (!set) {
      set = new Set();
      this.listeners.set(eventName, set);
    }
    set.add(handler);
  }

  emit(eventName: string, ...args: unknown[]) {
    for (const handler of this.listeners.get(eventName) ?? []) {
      handler(...args);
    }
  }

  loadSource(url: string) {
    this.sourceUrl = url;
  }

  attachMedia(_media: HTMLMediaElement) {}

  startLoad() {}

  recoverMediaError() {}

  destroy() {
    this.destroyed = true;
    this.emit(MockHls.Events.DESTROYING);
  }
}

vi.mock("hls.js", () => ({ default: MockHls }));

class MockEventSource {
  static latest: MockEventSource | null = null;
  url: string;
  listeners = new Map<string, Set<(evt: MessageEvent) => void>>();

  constructor(url: string) {
    this.url = url;
    MockEventSource.latest = this;
  }

  addEventListener(type: string, listener: (evt: MessageEvent) => void) {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: (evt: MessageEvent) => void) {
    this.listeners.get(type)?.delete(listener);
  }

  emit(type: string, payload: unknown) {
    const evt = new MessageEvent(type, { data: JSON.stringify(payload) });
    for (const listener of this.listeners.get(type) ?? []) {
      listener(evt);
    }
  }

  close() {}
}

class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

function makeResult(category: string, timestamp: number, conf = 0.92): Result {
  return {
    detections: [
      {
        category,
        conf,
        timestamp,
        bbox: [0.1, 0.2, 0.3, 0.4],
      },
    ],
    metadata: { width: 3840, height: 2160 },
  };
}

describe("VideoDetail detection snapshot isolation & derived state audit fixes", () => {
  beforeAll(() => {
    vi.stubGlobal("EventSource", MockEventSource);
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
    HTMLMediaElement.prototype.play = function () {
      return Promise.resolve();
    };
    HTMLMediaElement.prototype.pause = function () {};
    HTMLMediaElement.prototype.load = function () {};
  });

  beforeEach(() => {
    MockHls.instances = [];
    MockEventSource.latest = null;
    window.history.replaceState({}, "", "/");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/results/")) {
          return new Response(JSON.stringify(makeResult("animal", 1.0)), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ items: [], total: 0 }), { status: 200 });
      }),
    );
  });

  afterEach(() => {
    document.body.innerHTML = "";
    vi.restoreAllMocks();
  });

  async function mountVideoDetail() {
    const { State } = await import("../../frontend/src/state.ts");
    const { VideoDetail } = await import("../../frontend/src/components/video-detail.ts");

    const state = new State();
    state.videos.set([
      { path: "cam/clipA.mp4", name: "clipA.mp4", processed: true, size: 1000, duration: 30 },
      { path: "cam/clipB.mp4", name: "clipB.mp4", processed: true, size: 1200, duration: 45 },
      {
        path: "cam/unprocB.mp4",
        name: "unprocB.mp4",
        processed: false,
        state: "unprocessed",
        size: 900,
        duration: 20,
      },
      { path: "cam/clipC.mp4", name: "clipC.mp4", processed: true, size: 1400, duration: 50 },
    ]);

    const element = document.createElement("video-detail") as InstanceType<typeof VideoDetail>;
    element.state = state;
    document.body.appendChild(element);
    await element.updateComplete;

    return { state, element };
  }

  it("mounts brand-new gallery and filmstrip <img> nodes when switching between cached videos", async () => {
    const { state, element } = await mountVideoDetail();

    state.resultsCache.set("cam/clipA.mp4", makeResult("animal", 4.5, 0.95));
    state.resultsCache.set("cam/clipB.mp4", makeResult("person", 12.0, 0.88));

    await state.selectVideo("cam/clipA.mp4");
    await element.updateComplete;

    const filmstripA = element.shadowRoot?.querySelector(".filmstrip-img") as HTMLImageElement | null;
    const galleryImgsA = Array.from(
      element.shadowRoot?.querySelectorAll("#thumbnail-gallery img") ?? [],
    ) as HTMLImageElement[];
    expect(filmstripA).toBeTruthy();
    expect(galleryImgsA).toHaveLength(1);
    expect(galleryImgsA[0].getAttribute("src")).toContain(encodeURIComponent("cam/clipA.mp4"));

    // Synchronous cached switch (mirrors prefetchNeighbors behavior): Lit must NOT reuse old <img> elements
    await state.selectVideo("cam/clipB.mp4");
    await element.updateComplete;

    const filmstripB = element.shadowRoot?.querySelector(".filmstrip-img") as HTMLImageElement | null;
    const galleryImgsB = Array.from(
      element.shadowRoot?.querySelectorAll("#thumbnail-gallery img") ?? [],
    ) as HTMLImageElement[];
    expect(filmstripB).toBeTruthy();
    expect(filmstripB).not.toBe(filmstripA);
    expect(filmstripB?.getAttribute("src")).toContain(encodeURIComponent("cam/clipB.mp4"));

    expect(galleryImgsB).toHaveLength(1);
    expect(galleryImgsB[0]).not.toBe(galleryImgsA[0]);
    const srcB = galleryImgsB[0].getAttribute("src") ?? "";
    expect(srcB).toContain(encodeURIComponent("cam/clipB.mp4"));
    expect(srcB).not.toContain("clipA.mp4");
  });

  it("derives currentResults via SignalMap so out-of-order fetches cannot overwrite active video", async () => {
    let resolveSlowFetch: ((resp: Response) => void) | null = null;
    let slowSignal: AbortSignal | undefined;

    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/api/results/cam/clipA.mp4")) {
          slowSignal = init?.signal ?? undefined;
          return new Promise<Response>((resolve) => {
            resolveSlowFetch = resolve;
          });
        }
        if (url.includes("/api/results/cam/clipC.mp4")) {
          return Promise.resolve(
            new Response(JSON.stringify(makeResult("vehicle", 21.0, 0.91)), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            }),
          );
        }
        return Promise.resolve(new Response(JSON.stringify({}), { status: 404 }));
      }),
    );

    const { state, element } = await mountVideoDetail();

    // 1. Start loading slow clipA, then switch to unprocessed clip before clipA resolves
    const pendingSelectA = state.selectVideo("cam/clipA.mp4");
    await Promise.resolve();
    expect(slowSignal).toBeDefined();
    expect(slowSignal?.aborted).toBe(false);

    await state.selectVideo("cam/unprocB.mp4");
    await element.updateComplete;
    expect(slowSignal?.aborted).toBe(true);

    // Even if a late response resolves and populates clipA in SignalMap, unprocB stays null
    resolveSlowFetch?.(
      new Response(JSON.stringify(makeResult("animal", 3.0, 0.99)), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    await pendingSelectA;
    await element.updateComplete;

    expect(state.currentVideoPath.get()).toBe("cam/unprocB.mp4");
    expect(state.currentResults.get()).toBeNull();
    expect(element.shadowRoot?.querySelector("#thumbnail-gallery")).toBeNull();

    // 2. Switching from slow clipA to fast processed clipC preserves clipC when clipA lands late
    state.resultsCache.clear();
    let resolveSlowA2: ((resp: Response) => void) | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/results/cam/clipA.mp4")) {
          return new Promise<Response>((resolve) => {
            resolveSlowA2 = resolve;
          });
        }
        if (url.includes("/api/results/cam/clipC.mp4")) {
          return Promise.resolve(
            new Response(JSON.stringify(makeResult("vehicle", 21.0, 0.91)), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            }),
          );
        }
        return Promise.resolve(new Response(JSON.stringify({}), { status: 404 }));
      }),
    );

    const pendingSelectA2 = state.selectVideo("cam/clipA.mp4");
    await state.selectVideo("cam/clipC.mp4");
    await element.updateComplete;

    resolveSlowA2?.(
      new Response(JSON.stringify(makeResult("animal", 2.0, 0.99)), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    await pendingSelectA2;
    await element.updateComplete;

    expect(state.currentVideoPath.get()).toBe("cam/clipC.mp4");
    expect(state.currentResults.get()?.detections[0]?.category).toBe("vehicle");
    const imgsC = Array.from(
      element.shadowRoot?.querySelectorAll("#thumbnail-gallery img") ?? [],
    ) as HTMLImageElement[];
    expect(imgsC).toHaveLength(1);
    expect(imgsC[0].getAttribute("src")).toContain(encodeURIComponent("cam/clipC.mp4"));
  });

  it("updates currentResults reactively from prefetch and invalidates on video_processed SSE", async () => {
    let resultVersion = 1;
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/videos/search")) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                items: [
                  {
                    path: "cam/clipA.mp4",
                    name: "clipA.mp4",
                    processed: true,
                    size: 1000,
                    duration: 30,
                  },
                ],
                total: 1,
                page: 1,
                limit: 50,
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            ),
          );
        }
        if (url.includes("/api/results/cam/clipA.mp4")) {
          return Promise.resolve(
            new Response(
              JSON.stringify(
                makeResult(resultVersion === 1 ? "animal" : "person", resultVersion === 1 ? 4.0 : 9.0),
              ),
              { status: 200, headers: { "Content-Type": "application/json" } },
            ),
          );
        }
        return Promise.resolve(new Response(JSON.stringify({}), { status: 404 }));
      }),
    );

    const { state, element } = await mountVideoDetail();

    // Writing to SignalMap via prefetchResult populates currentResults when currentVideoPath matches
    state.currentVideoPath.set("cam/clipA.mp4");
    await state.prefetchResult("cam/clipA.mp4");
    await element.updateComplete;
    expect(state.currentResults.get()?.detections[0]?.category).toBe("animal");

    // Re-processing finishes via SSE: cache invalidates and reloads updated result without manual set
    resultVersion = 2;
    MockEventSource.latest?.emit("video_processed", { path: "cam/clipA.mp4" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    await element.updateComplete;

    expect(state.currentResults.get()?.detections[0]?.category).toBe("person");
    const imgsUpdated = Array.from(
      element.shadowRoot?.querySelectorAll("#thumbnail-gallery img") ?? [],
    ) as HTMLImageElement[];
    expect(imgsUpdated[0].getAttribute("src")).toContain("time=9");
  });

  it("aborts superseded reset searches when loadVideos(true) runs while loading", async () => {
    let resolveFirstSearch: ((resp: Response) => void) | null = null;
    const signals: AbortSignal[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/api/videos/search")) {
          if (init?.signal) signals.push(init.signal);
          if (signals.length === 1) {
            return new Promise<Response>((resolve) => {
              resolveFirstSearch = resolve;
            });
          }
          return Promise.resolve(
            new Response(
              JSON.stringify({
                items: [{ path: "cam/clipB.mp4", name: "clipB.mp4", processed: false, size: 500 }],
                total: 1,
                page: 1,
                limit: 50,
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            ),
          );
        }
        return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
      }),
    );

    const { state } = await mountVideoDetail();
    const firstLoad = state.loadVideos(true);
    expect(signals).toHaveLength(1);
    expect(signals[0].aborted).toBe(false);

    // Filter changes rapidly before first search resolves -> aborts first, applies second cleanly
    await state.loadVideos(true);
    expect(signals).toHaveLength(2);
    expect(signals[0].aborted).toBe(true);
    expect(state.videos.get().map((video) => video.path)).toEqual(["cam/clipB.mp4"]);

    resolveFirstSearch?.(
      new Response(
        JSON.stringify({
          items: [{ path: "cam/staleA.mp4", name: "staleA.mp4", processed: false, size: 100 }],
          total: 1,
          page: 1,
          limit: 50,
        }),
        { status: 200 },
      ),
    );
    await firstLoad;

    expect(state.videos.get().map((video) => video.path)).toEqual(["cam/clipB.mp4"]);
  });

  it("ignores stale HLS 404 fallback errors emitted after switching to another video", async () => {
    const { state, element } = await mountVideoDetail();

    await state.selectVideo("cam/clipA.mp4");
    await element.updateComplete;
    expect(MockHls.instances).toHaveLength(1);
    const hlsA = MockHls.instances[0];

    await state.selectVideo("cam/clipB.mp4");
    await element.updateComplete;
    expect(MockHls.instances).toHaveLength(2);
    expect(hlsA.destroyed).toBe(true);

    const video = element.shadowRoot?.querySelector("#main-video") as HTMLVideoElement;
    expect(video.getAttribute("src")).toBeNull();

    // Even if hlsA's error callback fires late after switching to clipB, it must NOT fallback to clipA.mp4
    hlsA.emit(MockHls.Events.ERROR, null, {
      fatal: true,
      type: MockHls.ErrorTypes.NETWORK_ERROR,
      response: { code: 404 },
    });
    expect(video.getAttribute("src")).toBeNull();

    // Whereas clipB's active HLS instance falling back with 404 sets src=/videos/cam/clipB.mp4 without copying stale currentTime
    const hlsB = MockHls.instances[1];
    video.currentTime = 17.5;
    const currentTimeSetSpy = vi.spyOn(video, "currentTime", "set");
    hlsB.emit(MockHls.Events.ERROR, null, {
      fatal: true,
      type: MockHls.ErrorTypes.NETWORK_ERROR,
      response: { code: 404 },
    });
    expect(video.getAttribute("src")).toBe("/videos/cam/clipB.mp4");
    expect(currentTimeSetSpy).not.toHaveBeenCalled();
  });
});
