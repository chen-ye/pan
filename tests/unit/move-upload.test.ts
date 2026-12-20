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

  static isSupported() {
    return true;
  }

  on() {}
  loadSource() {}
  attachMedia() {}
  startLoad() {}
  recoverMediaError() {}
  destroy() {}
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
    window.history.replaceState({}, "", "/");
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
});
