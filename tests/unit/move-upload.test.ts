import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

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
  destroyed = false;

  constructor() {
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

  loadSource() {}
  attachMedia() {}
  startLoad() {}
  recoverMediaError() {}
  destroy() {
    this.destroyed = true;
    this.emit(MockHls.Events.DESTROYING);
  }
}

vi.mock("hls.js", () => ({ default: MockHls }));

class MockEventSource {
  url: string;
  constructor(url: string) {
    this.url = url;
  }
  addEventListener() {}
  removeEventListener() {}
  close() {}
}

class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

describe("Reactive canMoveCurrentVideo state and Move to Upload button", () => {
  const unknownClip = "NVR-unknown/Backyard/2026/06/13/Backyard_00_20260613140906.mp4";
  const uploadClip = "NVR-upload/Backyard/2026/06/13/Backyard_00_20260613140906.mp4";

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
    window.history.replaceState({}, "", "/");
    vi.stubGlobal("confirm", vi.fn(() => true));
    vi.stubGlobal("alert", vi.fn());
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ items: [], total: 0 }), { status: 200 })),
    );
  });

  afterEach(() => {
    document.body.innerHTML = "";
    vi.restoreAllMocks();
  });

  it("derives canMoveCurrentVideo reactively and mounts/unmounts #move-upload-btn", async () => {
    const { State } = await import("../../frontend/src/state.ts");
    const { VideoDetail } = await import("../../frontend/src/components/video-detail.ts");

    const state = new State();
    state.videos.set([
      { path: unknownClip, name: "Backyard_00_20260613140906.mp4", processed: true, size: 1000 },
      { path: uploadClip, name: "Backyard_00_20260613140906.mp4", processed: true, size: 1000 },
    ]);

    expect(state.canMoveCurrentVideo.get()).toBe(false);

    const element = document.createElement("video-detail") as InstanceType<typeof VideoDetail>;
    element.state = state;
    document.body.appendChild(element);
    await element.updateComplete;
    expect(element.shadowRoot?.querySelector("#move-upload-btn")).toBeNull();

    state.currentVideoPath.set(unknownClip);
    expect(state.canMoveCurrentVideo.get()).toBe(true);
    await element.updateComplete;
    expect(element.shadowRoot?.querySelector("#move-upload-btn")).not.toBeNull();

    state.currentVideoPath.set(uploadClip);
    expect(state.canMoveCurrentVideo.get()).toBe(false);
    await element.updateComplete;
    expect(element.shadowRoot?.querySelector("#move-upload-btn")).toBeNull();

    state.currentVideoPath.set(null);
    expect(state.canMoveCurrentVideo.get()).toBe(false);
    await element.updateComplete;
    expect(element.shadowRoot?.querySelector("#move-upload-btn")).toBeNull();
  });

  it("tears down Hls, video, filmstrip, and snapshots before POST /api/videos/move", async () => {
    const { State } = await import("../../frontend/src/state.ts");
    const { VideoDetail } = await import("../../frontend/src/components/video-detail.ts");

    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, "pause");
    const loadSpy = vi.spyOn(HTMLMediaElement.prototype, "load");

    const state = new State();
    state.videos.set([
      { path: unknownClip, name: "Backyard_00_20260613140906.mp4", processed: true, size: 1000 },
    ]);
    state.resultsCache.set(unknownClip, {
      detections: [{ category: "animal", conf: 0.9, bbox: [0.1, 0.2, 0.3, 0.4], timestamp: 2.0 }],
    });
    state.currentVideoPath.set(unknownClip);

    const element = document.createElement("video-detail") as InstanceType<typeof VideoDetail>;
    element.state = state;
    document.body.appendChild(element);
    await element.updateComplete;

    expect(MockHls.instances).toHaveLength(1);
    const activeHls = MockHls.instances[0];
    expect(activeHls.destroyed).toBe(false);
    expect(element.shadowRoot?.querySelector(".filmstrip-img")).not.toBeNull();
    expect(element.shadowRoot?.querySelector("#thumbnail-gallery")).not.toBeNull();

    let tornDownBeforeMoveFetch = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === "/api/videos/move") {
          tornDownBeforeMoveFetch =
            activeHls.destroyed &&
            pauseSpy.mock.calls.length > 0 &&
            loadSpy.mock.calls.length > 0 &&
            element.shadowRoot?.querySelector(".filmstrip-img") === null &&
            element.shadowRoot?.querySelector("#thumbnail-gallery") === null;
          return new Response(JSON.stringify({ success: true, newPath: uploadClip }), { status: 200 });
        }
        return new Response(JSON.stringify({ items: [], total: 0 }), { status: 200 });
      }),
    );

    await state.moveVideo(unknownClip);
    await element.updateComplete;

    expect(tornDownBeforeMoveFetch).toBe(true);
    expect(state.mutatingVideoPath.get()).toBeNull();
    expect(state.currentVideoPath.get()).toBeNull();
    expect(state.videos.get()).toHaveLength(0);
  });

  it("restores media cleanly and alerts when POST /api/videos/move fails", async () => {
    const { State } = await import("../../frontend/src/state.ts");
    const { VideoDetail } = await import("../../frontend/src/components/video-detail.ts");

    const alertSpy = vi.fn();
    vi.stubGlobal("alert", alertSpy);

    const state = new State();
    state.videos.set([
      { path: unknownClip, name: "Backyard_00_20260613140906.mp4", processed: true, size: 1000 },
    ]);
    state.currentVideoPath.set(unknownClip);

    const element = document.createElement("video-detail") as InstanceType<typeof VideoDetail>;
    element.state = state;
    document.body.appendChild(element);
    await element.updateComplete;

    expect(MockHls.instances).toHaveLength(1);
    const firstHls = MockHls.instances[0];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === "/api/videos/move") {
          expect(firstHls.destroyed).toBe(true);
          expect(element.shadowRoot?.querySelector(".filmstrip-img")).toBeNull();
          return new Response(JSON.stringify({ error: "Input/output error" }), { status: 500 });
        }
        return new Response(JSON.stringify({ items: [], total: 0 }), { status: 200 });
      }),
    );

    await state.moveVideo(unknownClip);
    await element.updateComplete;

    expect(alertSpy).toHaveBeenCalledWith("Move failed: Input/output error");
    expect(state.mutatingVideoPath.get()).toBeNull();
    expect(state.currentVideoPath.get()).toBe(unknownClip);
    expect(MockHls.instances).toHaveLength(2);
    expect(MockHls.instances[1].destroyed).toBe(false);
    expect(element.shadowRoot?.querySelector(".filmstrip-img")).not.toBeNull();
  });

  it("tears down media before DELETE, alerts on failure, and restores media", async () => {
    const { State } = await import("../../frontend/src/state.ts");
    const { VideoDetail } = await import("../../frontend/src/components/video-detail.ts");

    const alertSpy = vi.fn();
    vi.stubGlobal("alert", alertSpy);

    const state = new State();
    state.videos.set([
      { path: unknownClip, name: "Backyard_00_20260613140906.mp4", processed: true, size: 1000 },
    ]);
    state.currentVideoPath.set(unknownClip);

    const element = document.createElement("video-detail") as InstanceType<typeof VideoDetail>;
    element.state = state;
    document.body.appendChild(element);
    await element.updateComplete;

    expect(MockHls.instances).toHaveLength(1);
    const firstHls = MockHls.instances[0];

    let tornDownBeforeDelete = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === "DELETE" && String(input) === `/api/videos/${unknownClip}`) {
          tornDownBeforeDelete =
            firstHls.destroyed &&
            element.shadowRoot?.querySelector(".filmstrip-img") === null;
          return new Response(JSON.stringify({ error: "Permission denied" }), { status: 500 });
        }
        return new Response(JSON.stringify({ items: [], total: 0 }), { status: 200 });
      }),
    );

    await state.deleteVideo(unknownClip);
    await element.updateComplete;

    expect(tornDownBeforeDelete).toBe(true);
    expect(alertSpy).toHaveBeenCalledWith("Delete failed: Permission denied");
    expect(state.mutatingVideoPath.get()).toBeNull();
    expect(state.currentVideoPath.get()).toBe(unknownClip);
    expect(MockHls.instances).toHaveLength(2);
    expect(MockHls.instances[1].destroyed).toBe(false);
    expect(element.shadowRoot?.querySelector(".filmstrip-img")).not.toBeNull();
  });
});
