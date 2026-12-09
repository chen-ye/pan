import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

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

const MIN_BROWSER_RATE = 0.0625;
const MAX_BROWSER_RATE = 16;

function validateBrowserPlaybackRate(rate: number) {
  if (!Number.isFinite(rate)) {
    throw new TypeError("Failed to set playbackRate: non-finite double value");
  }
  if (rate < MIN_BROWSER_RATE || rate > MAX_BROWSER_RATE) {
    throw new DOMException(
      `The provided playback rate (${rate}) is not in the supported playback range.`,
      "NotSupportedError",
    );
  }
}

interface MediaRateState {
  playbackRate: number;
  defaultPlaybackRate: number;
  srcAttr: string;
}

/**
 * Installs spec-compliant HTMLMediaElement playbackRate / defaultPlaybackRate / load / src
 * behavior onto HTMLMediaElement.prototype so jsdom faithfully reproduces browser load resets
 * and Chromium's [0.0625, 16] NotSupportedError range check from initial element creation.
 */
function installSpecMediaElementPrototype() {
  const mediaStates = new WeakMap<HTMLMediaElement, MediaRateState>();

  const getState = (media: HTMLMediaElement): MediaRateState => {
    let entry = mediaStates.get(media);
    if (!entry) {
      entry = {
        playbackRate: 1.0,
        defaultPlaybackRate: 1.0,
        srcAttr: media.getAttribute("src") ?? "",
      };
      mediaStates.set(media, entry);
    }
    return entry;
  };

  const runMediaLoadReset = (media: HTMLMediaElement) => {
    const entry = getState(media);
    if (entry.playbackRate !== entry.defaultPlaybackRate) {
      entry.playbackRate = entry.defaultPlaybackRate;
      queueMicrotask(() => media.dispatchEvent(new Event("ratechange")));
    }
  };

  Object.defineProperty(HTMLMediaElement.prototype, "defaultPlaybackRate", {
    configurable: true,
    get(this: HTMLMediaElement) {
      return getState(this).defaultPlaybackRate;
    },
    set(this: HTMLMediaElement, next: number) {
      validateBrowserPlaybackRate(next);
      const entry = getState(this);
      if (entry.defaultPlaybackRate !== next) {
        entry.defaultPlaybackRate = next;
        queueMicrotask(() => this.dispatchEvent(new Event("ratechange")));
      }
    },
  });

  Object.defineProperty(HTMLMediaElement.prototype, "playbackRate", {
    configurable: true,
    get(this: HTMLMediaElement) {
      return getState(this).playbackRate;
    },
    set(this: HTMLMediaElement, next: number) {
      validateBrowserPlaybackRate(next);
      const entry = getState(this);
      if (entry.playbackRate !== next) {
        entry.playbackRate = next;
        queueMicrotask(() => this.dispatchEvent(new Event("ratechange")));
      }
    },
  });

  Object.defineProperty(HTMLMediaElement.prototype, "src", {
    configurable: true,
    get(this: HTMLMediaElement) {
      return getState(this).srcAttr;
    },
    set(this: HTMLMediaElement, next: string) {
      const entry = getState(this);
      entry.srcAttr = String(next);
      if (entry.srcAttr) {
        this.setAttribute("src", entry.srcAttr);
      } else {
        this.removeAttribute("src");
      }
      runMediaLoadReset(this);
    },
  });

  HTMLMediaElement.prototype.load = function (this: HTMLMediaElement) {
    const entry = getState(this);
    entry.srcAttr = this.getAttribute("src") ?? "";
    runMediaLoadReset(this);
  };

  HTMLMediaElement.prototype.play = function () {
    return Promise.resolve();
  };

  HTMLMediaElement.prototype.pause = function () {};
}

describe("VideoDetail playback speed persistence", () => {
  beforeAll(() => {
    vi.stubGlobal("EventSource", MockEventSource);
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
    installSpecMediaElementPrototype();
  });

  beforeEach(() => {
    window.history.replaceState({}, "", "/");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({}), { status: 200 })),
    );
  });

  afterEach(() => {
    document.body.innerHTML = "";
    vi.restoreAllMocks();
  });

  async function mountVideoDetail(initialUrl = "/") {
    window.history.replaceState({}, "", initialUrl);
    const { State } = await import("../../frontend/src/state.ts");
    const { VideoDetail } = await import("../../frontend/src/components/video-detail.ts");

    const state = new State();
    state.videos.set([
      { path: "cam/clip1.mp4", name: "clip1.mp4", processed: false, size: 1000, duration: 30 },
      { path: "cam/clip2.mp4", name: "clip2.mp4", processed: false, size: 1200, duration: 45 },
    ]);

    const element = document.createElement("video-detail") as InstanceType<typeof VideoDetail>;
    element.state = state;
    document.body.appendChild(element);
    await element.updateComplete;

    return { state, element };
  }

  it("keeps defaultPlaybackRate and playbackRate at configured speed across video switches without dropping to 1x", async () => {
    const { state, element } = await mountVideoDetail();

    await state.selectVideo("cam/clip1.mp4");
    await element.updateComplete;

    const video = element.shadowRoot?.querySelector("#main-video") as HTMLVideoElement;
    expect(video).toBeTruthy();

    element.setSpeed("8");
    await element.updateComplete;
    expect(video.playbackRate).toBe(8);
    expect(video.defaultPlaybackRate).toBe(8);

    // Switch to second video: setupVideo runs media load algorithm before loadedmetadata arrives
    await state.selectVideo("cam/clip2.mp4");
    await element.updateComplete;

    expect(video.defaultPlaybackRate).toBe(8);
    expect(video.playbackRate).toBe(8);

    video.dispatchEvent(new Event("loadedmetadata"));
    await element.updateComplete;
    expect(video.playbackRate).toBe(8);
  });

  it("caps speed slider at 16x (0.5 step) and clamps out-of-range values instead of throwing NotSupportedError", async () => {
    const { state, element } = await mountVideoDetail("/?speed=18");

    expect(state.playbackSpeed.get()).toBe(16);

    await state.selectVideo("cam/clip1.mp4");
    await element.updateComplete;

    const slider = element.shadowRoot?.querySelector(".speed-slider");
    expect(slider?.getAttribute("min")).toBe("0.5");
    expect(slider?.getAttribute("max")).toBe("16");
    expect(slider?.getAttribute("step")).toBe("0.5");

    const video = element.shadowRoot?.querySelector("#main-video") as HTMLVideoElement;

    expect(() => element.setSpeed("18")).not.toThrow();
    expect(state.playbackSpeed.get()).toBe(16);
    expect(video.playbackRate).toBe(16);

    await state.selectVideo("cam/clip2.mp4");
    await element.updateComplete;
    expect(() => video.dispatchEvent(new Event("loadedmetadata"))).not.toThrow();
    expect(video.playbackRate).toBe(16);
  });

  it("syncs native <video> ratechange back to State.playbackSpeed and preserves it across video switches", async () => {
    const { state, element } = await mountVideoDetail();

    await state.selectVideo("cam/clip1.mp4");
    await element.updateComplete;

    const video = element.shadowRoot?.querySelector("#main-video") as HTMLVideoElement;
    video.dispatchEvent(new Event("loadedmetadata"));
    await element.updateComplete;
    expect(video.playbackRate).toBe(5);

    // Simulate user picking 1.5x in native <video controls> playback speed menu
    video.playbackRate = 1.5;
    await Promise.resolve();
    await element.updateComplete;

    expect(state.playbackSpeed.get()).toBe(1.5);
    expect(video.defaultPlaybackRate).toBe(1.5);

    // Switch to second video: must stay 1.5x instead of resetting back to 5x
    await state.selectVideo("cam/clip2.mp4");
    await element.updateComplete;
    video.dispatchEvent(new Event("loadedmetadata"));
    await element.updateComplete;

    expect(state.playbackSpeed.get()).toBe(1.5);
    expect(video.playbackRate).toBe(1.5);
  });

  it("updates playback speed immediately on sl-input so background updates do not revert slider mid-drag", async () => {
    const { state, element } = await mountVideoDetail();

    await state.selectVideo("cam/clip1.mp4");
    await element.updateComplete;

    const video = element.shadowRoot?.querySelector("#main-video") as HTMLVideoElement;
    const slider = element.shadowRoot?.querySelector(".speed-slider") as HTMLElement & {
      value: number;
    };
    slider.value = 3.5;
    slider.dispatchEvent(new CustomEvent("sl-input", { bubbles: true, composed: true }));

    // Trigger unrelated signal update while still dragging before sl-change
    state.processingJob.set({ path: "other.mp4", progress: 0.5, status: "Processing..." });
    await element.updateComplete;

    expect(state.playbackSpeed.get()).toBe(3.5);
    expect(video.playbackRate).toBe(3.5);
  });

  it("ignores ratechange during empty-source media teardown", async () => {
    const { state, element } = await mountVideoDetail();

    await state.selectVideo("cam/clip1.mp4");
    await element.updateComplete;

    const video = element.shadowRoot?.querySelector("#main-video") as HTMLVideoElement;
    element.setSpeed("6");
    await element.updateComplete;

    // Simulate hls.destroy() removing src and a browser resetting playbackRate to 1 with readyState 0
    video.removeAttribute("src");
    video.load();
    video.playbackRate = 1;
    await Promise.resolve();
    await element.updateComplete;

    expect(state.playbackSpeed.get()).toBe(6);
  });
});
