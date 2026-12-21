import { css, html, LitElement } from "lit";
import { keyed } from "lit/directives/keyed.js";
import { repeat } from "lit/directives/repeat.js";
import { SignalWatcher } from "@lit-labs/signals";
import Hls from "hls.js";
import { clampPlaybackSpeed, State } from "../state.ts";
import { CoalescingFragmentSession } from "../utils/hls-fragment-loader.ts";
import {
  bucketDetectionMarkers,
  buildChronoUrl,
  buildFilmstripUrl,
  computeScrubPercent,
  computeScrubTimestamp,
  formatScrubTime,
} from "../utils/scrubber.ts";
import "@shoelace-style/shoelace/dist/components/button/button.js";
import "@shoelace-style/shoelace/dist/components/icon/icon.js";
import "@shoelace-style/shoelace/dist/components/range/range.js";
import type SlRange from "@shoelace-style/shoelace/dist/components/range/range.js";
import "@shoelace-style/shoelace/dist/components/tag/tag.js";
import "@shoelace-style/shoelace/dist/components/progress-bar/progress-bar.js";

function formatDuration(seconds?: number) {
  if (!seconds) return "";
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  return (h > 0 ? `${h}h ` : "") + `${m}m ${s}s`;
}

export class VideoDetail extends SignalWatcher(LitElement) {
  declare state: State;
  declare showChrono: boolean;
  declare scrubPreviewTime: number | null;
  declare scrubPreviewPct: number;
  declare filmstripError: boolean;
  declare chronoError: boolean;

  animReq: number | undefined;
  lastVideoPath: string | null;
  private renderedVideoPath: string | null;
  private hls: Hls | null;
  private isDraggingScrubber: boolean;
  private wasPlayingBeforeScrub: boolean;
  private isApplyingPlaybackRate: boolean;

  static override properties = {
    state: { attribute: false },
    showChrono: { state: true },
    scrubPreviewTime: { state: true },
    scrubPreviewPct: { state: true },
    filmstripError: { state: true },
    chronoError: { state: true },
  };

  constructor() {
    super();
    this.showChrono = false;
    this.scrubPreviewTime = null;
    this.scrubPreviewPct = 0;
    this.filmstripError = false;
    this.chronoError = false;
    this.lastVideoPath = null;
    this.renderedVideoPath = null;
    this.hls = null;
    this.isDraggingScrubber = false;
    this.wasPlayingBeforeScrub = false;
    this.isApplyingPlaybackRate = false;
  }

  static override styles = [css`
    :host {
      display: flex;
      flex-direction: column;
      flex: 1;
      height: 100%;
      background: var(--sl-color-neutral-200);
      position: relative;
      overflow-y: auto;
    }
    .video-container {
      position: relative;
      width: 100%;
      height: 100%;
      display: flex;
      justify-content: center;
      align-items: center;
      flex-grow: 1;
      min-height: 300px;
      background: #000;
      overflow: hidden;
    }
    /* Grid wrapper ensures canvas patches video element exactly */
    .media-stack {
      display: grid;
      place-items: center;
      max-width: 100%;
      max-height: 100%;
      position: relative;
    }
    .media-stack > * {
      grid-area: 1 / 1;
    }
    video {
      max-width: 100%;
      max-height: 100%;
      display: block;
      /* Ensure the element shrinks to fit content aspect ratio */
      width: auto;
      height: auto;
    }
    #overlay-canvas {
      width: 100%;
      height: 100%;
      pointer-events: none;
      z-index: 10;
    }
    .chrono-overlay {
      max-width: 100%;
      max-height: 100%;
      width: 100%;
      height: 100%;
      object-fit: contain;
      display: block;
      z-index: 15;
      background: #000;
    }
    .filmstrip-scrubber {
      background: #111318;
      padding: 6px var(--sl-spacing-medium);
      border-top: 1px solid #262932;
      flex-shrink: 0;
    }
    .filmstrip-track {
      position: relative;
      height: 44px;
      border-radius: 6px;
      background: #1e222b;
      box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.14);
      user-select: none;
      touch-action: none;
      cursor: ew-resize;
    }
    .filmstrip-clip {
      position: absolute;
      inset: 0;
      border-radius: 6px;
      overflow: hidden;
    }
    .filmstrip-img {
      width: 100%;
      height: 100%;
      object-fit: fill;
      display: block;
      pointer-events: none;
    }
    .filmstrip-marker {
      position: absolute;
      bottom: 0;
      width: 2px;
      height: 6px;
      transform: translateX(-50%);
      border-radius: 1px 1px 0 0;
      pointer-events: none;
      opacity: 0.95;
      box-shadow: 0 0 2px rgba(0, 0, 0, 0.75);
    }
    .filmstrip-playhead {
      position: absolute;
      top: -3px;
      bottom: -3px;
      left: var(--playhead-pct, 0%);
      width: 3px;
      transform: translateX(-50%);
      background: #ffffff;
      border-radius: 2px;
      box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.65), 0 1px 4px rgba(0, 0, 0, 0.8);
      pointer-events: none;
      z-index: 4;
    }
    .scrub-tooltip {
      position: absolute;
      bottom: calc(100% + 6px);
      left: 0;
      transform: translateX(-50%);
      background: rgba(15, 17, 23, 0.92);
      color: #ffffff;
      font-size: 0.72rem;
      font-variant-numeric: tabular-nums;
      font-weight: 600;
      padding: 2px 6px;
      border-radius: 4px;
      border: 1px solid rgba(255, 255, 255, 0.18);
      white-space: nowrap;
      pointer-events: none;
      z-index: 20;
    }
    .controls-bar {
      /* ... existing styles */
      background: var(--sl-color-neutral-0);
      padding: var(--sl-spacing-medium);
      border-top: 1px solid var(--sl-color-neutral-200);
      display: flex;
      gap: var(--sl-spacing-medium);
      align-items: center;
    }
    .speed-label {
      font-size: 0.9rem;
      min-width: 60px;
    }
    .speed-slider {
      width: 200px;
    }
    .spacer {
      flex: 1;
    }
    .info-panel {
      padding: var(--sl-spacing-medium);
      background: var(--sl-color-neutral-0);
      border-bottom: 1px solid var(--sl-color-neutral-200);
    }
    .empty-state {
      display: flex;
      justify-content: center;
      align-items: center;
      height: 100%;
    }
    .thumbnail-gallery {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(120px, 1fr));
      gap: var(--sl-spacing-small);
      margin-top: var(--sl-spacing-medium);
    }
    .thumbnail-item {
      position: relative;
      cursor: pointer;
      border: 2px solid var(--sl-color-neutral-200);
      border-radius: 4px;
      overflow: hidden;
      aspect-ratio: 16/9;
      transition: border-color 0.2s, transform 0.2s;
    }
    .thumbnail-item:hover {
      border-color: var(--sl-color-primary-600);
      transform: scale(1.05);
    }
    .thumbnail-item img {
      width: 100%;
      height: 100%;
      object-fit: cover;
    }
    .thumbnail-label {
      position: absolute;
      bottom: 0;
      left: 0;
      right: 0;
      background: rgba(0, 0, 0, 0.7);
      color: white;
      padding: 2px 4px;
      font-size: 0.7rem;
      text-align: center;
    }

    /* Mobile responsive */
    @media (max-width: 768px) {
      .video-container {
        min-height: 200px;
      }
      .filmstrip-scrubber {
        padding: 4px var(--sl-spacing-small);
      }
      .filmstrip-track {
        height: 36px;
      }
      .controls-bar {
        flex-wrap: wrap;
        padding: var(--sl-spacing-small);
        gap: var(--sl-spacing-small);
      }
      .speed-slider {
        width: 120px;
      }
      .speed-label {
        min-width: 45px;
        font-size: 0.8rem;
      }
      .spacer {
        flex-basis: 100%;
        height: 0;
      }
      .controls-bar sl-button {
        font-size: 0.75rem;
      }
      .info-panel {
        padding: var(--sl-spacing-small);
      }
      .info-panel h3 {
        font-size: 0.9rem;
        margin: 0.5em 0;
      }
      .info-panel p {
        font-size: 0.8rem;
        margin: 0.3em 0;
      }
      .thumbnail-gallery {
        grid-template-columns: repeat(auto-fill, minmax(80px, 1fr));
      }
    }
  `];

  override connectedCallback() {
    super.connectedCallback();
    this.animationLoop();
  }

  animationLoop() {
    this.drawOverlays();
    this.syncPlayhead();
    this.animReq = requestAnimationFrame(() => this.animationLoop());
  }

  private getEffectiveDuration(video?: HTMLVideoElement | null): number {
    const domVideo = video ?? (this.shadowRoot?.querySelector("#main-video") as HTMLVideoElement | null);
    if (domVideo && Number.isFinite(domVideo.duration) && domVideo.duration > 0) {
      return domVideo.duration;
    }
    const currentPath = this.state?.currentVideoPath.get();
    if (!currentPath) return 0;
    const vidData = this.state.videos.get().find((item) => item.path === currentPath);
    return vidData?.duration && Number.isFinite(vidData.duration) && vidData.duration > 0
      ? vidData.duration
      : 0;
  }

  private syncPlayhead() {
    if (this.isDraggingScrubber) return;
    const track = this.shadowRoot?.querySelector("#filmstrip-track") as HTMLElement | null;
    const video = this.shadowRoot?.querySelector("#main-video") as HTMLVideoElement | null;
    if (!track || !video) return;
    const duration = this.getEffectiveDuration(video);
    if (duration <= 0) {
      track.style.setProperty("--playhead-pct", "0%");
      return;
    }
    const pct = Math.max(0, Math.min(100, (video.currentTime / duration) * 100));
    track.style.setProperty("--playhead-pct", `${pct.toFixed(3)}%`);
  }

  drawOverlays() {
    const video = this.shadowRoot?.querySelector("video") as HTMLVideoElement | null;
    const canvas = this.shadowRoot?.querySelector(
      "#overlay-canvas",
    ) as HTMLCanvasElement | null;
    if (!video || !canvas) return;

    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const results = this.state.currentResults.get();
    if (!results || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      return;
    }

    // Match canvas size to video display size
    if (
      canvas.width !== video.clientWidth || canvas.height !== video.clientHeight
    ) {
      canvas.width = video.clientWidth;
      canvas.height = video.clientHeight;
    }

    ctx.clearRect(0, 0, canvas.width, canvas.height);

    const currentTime = video.currentTime;
    // Find detections close to current time
    // Note: Using a wider threshold or finding exact frame match would be better, but this matches original logic
    const threshold = 0.1;

    const detections = results.detections || [];
    const currentDetections = detections.filter((d) =>
      Math.abs(d.timestamp - currentTime) < threshold
    );

    currentDetections.forEach((d) => {
      const [x, y, w, h] = d.bbox; // MegaDetector [x, y, w, h] normalized

      const rx = x * canvas.width;
      const ry = y * canvas.height;
      const rw = w * canvas.width;
      const rh = h * canvas.height;

      // Draw Box
      ctx.strokeStyle = "#f00";
      if (d.category === "animal") ctx.strokeStyle = "#e91e63"; // Pink for animal
      if (d.category === "person") ctx.strokeStyle = "#2196f3"; // Blue

      ctx.lineWidth = 3;
      ctx.strokeRect(rx, ry, rw, rh);

      // Draw Label
      ctx.fillStyle = ctx.strokeStyle;
      ctx.font = "14px sans-serif";
      ctx.fillText(`${d.category} ${(d.conf * 100).toFixed(0)}%`, rx, ry - 5);
    });
  }

  private teardownVideoMedia() {
    if (this.hls) {
      this.hls.destroy();
      this.hls = null;
    }
    const video = this.shadowRoot?.querySelector("#main-video") as HTMLVideoElement | null;
    if (video) {
      video.onerror = null;
      video.pause();
      video.removeAttribute("src");
      video.load();
    }
    this.lastVideoPath = null;
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.teardownVideoMedia();
    if (this.animReq) {
      cancelAnimationFrame(this.animReq);
      this.animReq = undefined;
    }
  }

  private applyPlaybackSpeed(video: HTMLVideoElement) {
    const targetSpeed = clampPlaybackSpeed(this.state.playbackSpeed.get());
    this.isApplyingPlaybackRate = true;
    try {
      if (video.defaultPlaybackRate !== targetSpeed) {
        video.defaultPlaybackRate = targetSpeed;
      }
      if (video.playbackRate !== targetSpeed) {
        video.playbackRate = targetSpeed;
      }
    } catch (err) {
      console.warn("Failed to apply playback rate:", err);
    } finally {
      this.isApplyingPlaybackRate = false;
    }
  }

  private setupVideo(video: HTMLVideoElement, path: string) {
    video.onerror = null;
    this.applyPlaybackSpeed(video);

    if (this.hls) {
      this.hls.destroy();
      this.hls = null;
    }

    const m3u8Url = `/videos/${path}.m3u8`;
    const mp4Url = `/videos/${path}`;
    let hasLoadedCurrentVideo = false;

    const fallbackToMp4 = (reason?: string) => {
      if (this.lastVideoPath !== path) return;
      video.onerror = null;
      this.applyPlaybackSpeed(video);
      if (this.hls) {
        this.hls.destroy();
        this.hls = null;
      }
      if (reason) {
        console.info(`HLS fallback to direct MP4 (${reason}): ${path}`);
      }
      const previousTime = hasLoadedCurrentVideo ? video.currentTime : 0;
      video.src = mp4Url;
      this.applyPlaybackSpeed(video);
      if (previousTime > 0) {
        video.currentTime = previousTime;
      }
      video.play().catch(() => {});
    };

    if (Hls.isSupported()) {
      let hlsInstance: Hls | null = null;
      const fragmentSession = new CoalescingFragmentSession({
        getFragments: (level) => hlsInstance?.levels?.[level]?.details?.fragments,
      });

      const hls = new Hls({
        maxBufferLength: 120,
        maxMaxBufferLength: 180,
        backBufferLength: 30,
        startFragPrefetch: true,
        enableWorker: true,
        fLoader: fragmentSession.createLoaderClass(),
        manifestLoadingTimeOut: 45000,
        manifestLoadingMaxRetry: 4,
        manifestLoadingRetryDelay: 1000,
        manifestLoadingMaxRetryTimeout: 64000,
        manifestLoadPolicy: {
          default: {
            maxTimeToFirstByteMs: 45000,
            maxLoadTimeMs: 60000,
            timeoutRetry: {
              maxNumRetry: 4,
              retryDelayMs: 1000,
              maxRetryDelayMs: 5000,
              backoff: "exponential",
            },
            errorRetry: {
              maxNumRetry: 4,
              retryDelayMs: 1000,
              maxRetryDelayMs: 5000,
              backoff: "exponential",
            },
          },
        },
        playlistLoadPolicy: {
          default: {
            maxTimeToFirstByteMs: 45000,
            maxLoadTimeMs: 60000,
            timeoutRetry: {
              maxNumRetry: 4,
              retryDelayMs: 1000,
              maxRetryDelayMs: 5000,
              backoff: "exponential",
            },
            errorRetry: {
              maxNumRetry: 4,
              retryDelayMs: 1000,
              maxRetryDelayMs: 5000,
              backoff: "exponential",
            },
          },
        },
        fragLoadPolicy: {
          default: {
            maxTimeToFirstByteMs: 30000,
            maxLoadTimeMs: 60000,
            timeoutRetry: {
              maxNumRetry: 4,
              retryDelayMs: 500,
              maxRetryDelayMs: 4000,
              backoff: "exponential",
            },
            errorRetry: {
              maxNumRetry: 4,
              retryDelayMs: 1000,
              maxRetryDelayMs: 4000,
              backoff: "exponential",
            },
          },
        },
      });
      hlsInstance = hls;
      hls.on(Hls.Events.DESTROYING, () => {
        fragmentSession.destroy();
      });

      let networkRetryCount = 0;
      let mediaRetryCount = 0;
      const MAX_NETWORK_RETRIES = 3;

      hls.loadSource(m3u8Url);
      hls.attachMedia(video);
      this.applyPlaybackSpeed(video);

      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        if (this.hls !== hls || this.lastVideoPath !== path) return;
        hasLoadedCurrentVideo = true;
        networkRetryCount = 0;
        mediaRetryCount = 0;
        this.applyPlaybackSpeed(video);
        video.play().catch(() => {});
      });

      hls.on(Hls.Events.FRAG_LOADED, () => {
        if (this.hls !== hls || this.lastVideoPath !== path) return;
        hasLoadedCurrentVideo = true;
        networkRetryCount = 0;
        mediaRetryCount = 0;
      });

      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (this.hls !== hls || this.lastVideoPath !== path) return;
        if (data.fatal) {
          switch (data.type) {
            case Hls.ErrorTypes.NETWORK_ERROR: {
              const status = data.response?.code;
              // If the server explicitly responded with 404, this video is not an fMP4
              if (status === 404) {
                fallbackToMp4("Not a fragmented MP4 (404)");
                return;
              }
              if (networkRetryCount < MAX_NETWORK_RETRIES) {
                networkRetryCount++;
                console.warn(
                  `HLS network error (${data.details}), recovering attempt ${networkRetryCount}/${MAX_NETWORK_RETRIES}...`
                );
                setTimeout(() => {
                  if (this.hls === hls && this.lastVideoPath === path) {
                    hls.startLoad();
                  }
                }, 1000 * networkRetryCount);
                return;
              }
              fallbackToMp4(`${data.details}: ${data.error?.message || data.error}`);
              break;
            }
            case Hls.ErrorTypes.MEDIA_ERROR:
              if (mediaRetryCount < 1) {
                mediaRetryCount++;
                console.warn(`HLS media error (${data.details}), attempting recovery...`);
                hls.recoverMediaError();
                this.applyPlaybackSpeed(video);
              } else {
                fallbackToMp4(`Unrecoverable media error (${data.details})`);
              }
              break;
            default:
              fallbackToMp4(`${data.details}: ${data.error?.message || data.error}`);
              break;
          }
        }
      });
      this.hls = hls;
    } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
      // Native HLS support (Safari on iOS where MSE is not supported)
      video.src = m3u8Url;
      this.applyPlaybackSpeed(video);
      video.onerror = () => {
        if (this.lastVideoPath === path) {
          fallbackToMp4("Native HLS error");
        }
      };
    } else {
      fallbackToMp4();
    }
  }

  override willUpdate() {
    const currentPath = this.state?.currentVideoPath.get() ?? null;
    if (currentPath !== this.renderedVideoPath) {
      this.renderedVideoPath = currentPath;
      this.showChrono = false;
      this.filmstripError = false;
      this.chronoError = false;
      this.scrubPreviewTime = null;
      this.isDraggingScrubber = false;
      this.wasPlayingBeforeScrub = false;
    }
  }

  override updated() {
    const currentPath = this.state?.currentVideoPath.get();
    const isMutatingCurrent =
      Boolean(currentPath) && this.state?.mutatingVideoPath.get() === currentPath;
    if (!currentPath || isMutatingCurrent) {
      this.teardownVideoMedia();
      return;
    }

    const video = this.shadowRoot?.querySelector("#main-video") as HTMLVideoElement | null;
    if (currentPath !== this.lastVideoPath) {
      this.lastVideoPath = currentPath;
      const track = this.shadowRoot?.querySelector("#filmstrip-track") as HTMLElement | null;
      track?.style.setProperty("--playhead-pct", "0%");

      if (video) {
        this.setupVideo(video, currentPath);
      }
    } else if (video) {
      this.applyPlaybackSpeed(video);
    }
  }

  override render() {
    if (!this.state) {
      return html`

      `;
    }
    const currentPath = this.state.currentVideoPath.get();

    if (!currentPath) {
      return html`
        <div class="empty-state">
          <p>Select a video to view</p>
        </div>
      `;
    }

    const vidData = this.state.videos.get().find((v) => v.path === currentPath);
    const isProcessed = vidData && vidData.processed;
    const isMutatingCurrent = this.state.mutatingVideoPath.get() === currentPath;

    const results = this.state.currentResults.get();
    const resultDetections = results?.detections ?? [];
    const playbackSpeed = this.state.playbackSpeed.get();

    const job = this.state.processingJob.get();
    const isProcessingCurrent = job && job.path === currentPath;
    const processingStatus = isProcessingCurrent ? job.status : null;
    const processingProgress = isProcessingCurrent ? job.progress : 0;
    const effectiveDuration = this.getEffectiveDuration();
    const detectionMarkers = bucketDetectionMarkers(
      resultDetections,
      effectiveDuration,
    );

    return html`
      <div class="video-container">
        <div class="media-stack">
            <video
              id="main-video"
              controls
              autoplay
              muted
              loop
              preload="metadata"
              crossorigin="anonymous"
              @loadedmetadata="${this.onVideoLoad}"
              @ratechange="${this.onRateChange}"
            >
            </video>
            <canvas id="overlay-canvas"></canvas>
            ${this.showChrono && !isMutatingCurrent
              ? keyed(
                currentPath,
                html`
                  <img
                    class="chrono-overlay"
                    width="1280"
                    height="720"
                    decoding="async"
                    src="${buildChronoUrl(currentPath, 1280)}"
                    alt="Chronophotograph summary"
                    @error="${this.onChronoError}"
                  />
                `,
              )
              : ""}
        </div>
      </div>

      <div class="filmstrip-scrubber">
        <div
          id="filmstrip-track"
          class="filmstrip-track"
          @pointerdown="${this.onScrubPointerDown}"
          @pointermove="${this.onScrubPointerMove}"
          @pointerup="${this.onScrubPointerUp}"
          @pointercancel="${this.onScrubPointerUp}"
          @pointerleave="${this.onScrubPointerLeave}"
        >
          <div class="filmstrip-clip">
            ${!this.filmstripError && !isMutatingCurrent
              ? keyed(
                currentPath,
                html`
                  <img
                    class="filmstrip-img"
                    width="1280"
                    height="72"
                    decoding="async"
                    src="${buildFilmstripUrl(currentPath)}"
                    alt=""
                    draggable="false"
                    @error="${this.onFilmstripError}"
                  />
                `,
              )
              : ""}
            ${detectionMarkers.map(
              (marker) => html`
                <span
                  class="filmstrip-marker"
                  style="left: ${marker.pct}%; background: ${marker.color};"
                ></span>
              `,
            )}
          </div>
          <div class="filmstrip-playhead"></div>
          ${this.scrubPreviewTime !== null
            ? html`
              <div
                class="scrub-tooltip"
                style="left: ${this.scrubPreviewPct.toFixed(2)}%"
              >
                ${formatScrubTime(this.scrubPreviewTime)}
              </div>
            `
            : ""}
        </div>
      </div>

      <div class="controls-bar">
        <sl-icon name="speedometer"></sl-icon>
        <span class="speed-label">${playbackSpeed}x</span>
        <sl-range
          class="speed-slider"
          min="0.5"
          max="16"
          step="0.5"
          .value="${playbackSpeed}"
          @sl-input="${(evt: Event) =>
            this.setSpeed((evt.currentTarget as SlRange).value)}"
          @sl-change="${(evt: Event) =>
            this.setSpeed((evt.currentTarget as SlRange).value)}"
        ></sl-range>

        ${!this.chronoError
          ? html`
            <sl-button
              size="small"
              variant="${this.showChrono ? "primary" : "default"}"
              @click="${this.toggleChrono}"
            >
              <sl-icon slot="prefix" name="layers"></sl-icon>
              Chronophoto
            </sl-button>
          `
          : ""}

        <div class="spacer"></div>

        ${!isProcessed
          ? html`
            <sl-button
              id="process-btn"
              variant="primary"
              ?disabled="${isProcessingCurrent || this.state.processingQueue.get().includes(currentPath)}"
              ?loading="${!!processingStatus}"
              @click="${() => this.state.processVideo(currentPath)}"
            >
              <sl-icon slot="prefix" name="cpu"></sl-icon>
              ${this.state.processingQueue.get().includes(currentPath) ? "Queued" : "Process with AI"}
            </sl-button>
          `
          : html`
            <sl-button
                ?disabled="${isProcessingCurrent || this.state.processingQueue.get().includes(currentPath)}"
                ?loading="${!!processingStatus}"
                @click="${() => this.state.processVideo(currentPath)}"
            >
                ${this.state.processingQueue.get().includes(currentPath) ? "Queued" : "Re-process"}
            </sl-button>
          `}

        ${this.state.canMoveCurrentVideo.get()
          ? html`
            <sl-button
              id="move-upload-btn"
              variant="warning"
              outline
              ?disabled="${isMutatingCurrent}"
              ?loading="${isMutatingCurrent}"
              @click="${() => this.state.moveVideo(currentPath)}"
            >
              <sl-icon slot="prefix" name="cloud-upload"></sl-icon>
              Move to Upload
            </sl-button>
          `
          : ""}

        <sl-button
          id="delete-video-btn"
          variant="danger"
          outline
          ?disabled="${isMutatingCurrent}"
          ?loading="${isMutatingCurrent}"
          @click="${() => this.state.deleteVideo(currentPath)}"
        >
          <sl-icon slot="prefix" name="trash"></sl-icon>
          Delete
        </sl-button>
      </div>

      ${processingStatus
        ? html`
          <div
            style="padding: 10px; background: var(--sl-color-neutral-0); border-bottom: 1px solid var(--sl-color-neutral-200);"
          >
            <div
              style="display:flex; justify-content:space-between; margin-bottom: 5px; font-size: 0.8rem;"
            >
              <span>${processingStatus}</span>
              <span>${(processingProgress * 100).toFixed(0)}%</span>
            </div>
            <sl-progress-bar value="${processingProgress *
              100}"></sl-progress-bar>
          </div>
        `
        : ""}

      <div class="info-panel">
        <div style="margin-bottom: var(--sl-spacing-medium); display: flex; gap: 6px; flex-wrap: wrap;">
          ${(() => {
            const state = vidData?.state || (isProcessed ? (vidData?.classifications?.length ? "annotated" : "blank") : "unprocessed");
            switch (state) {
              case "candidate":
                return html`
                  <sl-tag variant="primary">Candidate</sl-tag>
                  ${vidData?.stride ? html`<sl-tag variant="neutral">Stride ${vidData.stride}</sl-tag>` : ""}
                `;
              case "detected":
                return html`<sl-tag variant="warning">Detected</sl-tag>`;
              case "annotated":
                return html`<sl-tag variant="success">Annotated</sl-tag>`;
              case "blank":
                return html`<sl-tag variant="neutral">Blank</sl-tag>`;
              case "unprocessed":
              default:
                return html`<sl-tag variant="neutral">Unprocessed</sl-tag>`;
            }
          })()}
        </div>
        <h3>Metadata</h3>
        <p><strong>File:</strong> ${currentPath}</p>
        ${vidData?.duration
          ? html`
            <p><strong>Duration:</strong> ${formatDuration(
              vidData.duration,
            )}</p>
          `
          : ""} ${results
          ? html`
            <p><strong>Detections:</strong> ${resultDetections.length}</p>
            ${results.metadata
              ? html`<p><strong>Resolution:</strong> ${results.metadata.width}x${results.metadata.height}</p>`
              : ""}
            ${results.info?.screening ? html`
              <p><strong>Screening Status:</strong> ${results.info.screening.status || "N/A"}</p>
              ${results.info.screening.strides_completed ? html`
                <p><strong>Strides Completed:</strong> ${results.info.screening.strides_completed.join(", ")}</p>
              ` : ""}
              ${results.info.screening.early_exit ? html`
                <p><strong>Early Exit:</strong> Frame ${results.info.screening.early_exit_frame ?? "N/A"}</p>
              ` : ""}
            ` : ""}

            ${resultDetections.length > 0 && !isMutatingCurrent
              ? html`
                <h3 style="margin-top: var(--sl-spacing-medium);">
                  Detection Snapshots (${Math.min(resultDetections.length, 30)}${resultDetections.length > 30 ? ` of ${resultDetections.length}` : ""})
                </h3>
                ${keyed(
                  currentPath,
                  html`
                    <div class="thumbnail-gallery" id="thumbnail-gallery">
                      ${repeat(
                        resultDetections.slice(0, 30),
                        (det, idx) =>
                          `${currentPath}:${idx}:${det.timestamp}:${det.bbox.join(",")}`,
                        (det) => {
                          const [bboxX, bboxY, bboxW, bboxH] = det.bbox;
                          const thumbUrl = `/thumbnail/?path=${encodeURIComponent(currentPath)}&time=${det.timestamp}&bbox=${bboxX},${bboxY},${bboxW},${bboxH}&size=320`;
                          return html`
                            <div class="thumbnail-item" @click="${() => this.seekToTimestamp(det.timestamp)}" title="Jump to ${det.timestamp.toFixed(1)}s">
                              <img loading="lazy" src="${thumbUrl}" alt="${det.category} detection" />
                              <div class="thumbnail-label">
                                ${det.category} ${(det.conf * 100).toFixed(0)}% @ ${det.timestamp.toFixed(1)}s
                              </div>
                            </div>
                          `;
                        },
                      )}
                    </div>
                  `,
                )}
              `
              : ""}
          `
          : ""}
      </div>
    `;
  }

  private toggleChrono() {
    const nextState = !this.showChrono;
    this.showChrono = nextState;
    if (nextState) {
      const video = this.shadowRoot?.querySelector("#main-video") as HTMLVideoElement | null;
      video?.pause();
    }
  }

  private onChronoError() {
    this.chronoError = true;
    this.showChrono = false;
  }

  private onFilmstripError() {
    this.filmstripError = true;
  }

  private onScrubPointerDown(evt: PointerEvent) {
    if (evt.pointerType === "mouse" && evt.button !== 0) return;
    const track = evt.currentTarget as HTMLElement;
    const video = this.shadowRoot?.querySelector("#main-video") as HTMLVideoElement | null;
    const duration = this.getEffectiveDuration(video);
    if (!video || duration <= 0) return;

    evt.preventDefault();
    track.setPointerCapture(evt.pointerId);
    this.isDraggingScrubber = true;
    this.wasPlayingBeforeScrub = !video.paused;
    video.pause();
    if (this.showChrono) {
      this.showChrono = false;
    }

    const rect = track.getBoundingClientRect();
    const pct = computeScrubPercent(evt.clientX, rect.left, rect.width);
    const targetTime = computeScrubTimestamp(evt.clientX, rect.left, rect.width, duration);
    video.currentTime = targetTime;
    track.style.setProperty("--playhead-pct", `${pct.toFixed(3)}%`);
    this.scrubPreviewPct = pct;
    this.scrubPreviewTime = targetTime;
  }

  private onScrubPointerMove(evt: PointerEvent) {
    const track = evt.currentTarget as HTMLElement;
    const video = this.shadowRoot?.querySelector("#main-video") as HTMLVideoElement | null;
    const duration = this.getEffectiveDuration(video);
    if (duration <= 0) return;

    const rect = track.getBoundingClientRect();
    const pct = computeScrubPercent(evt.clientX, rect.left, rect.width);
    const targetTime = computeScrubTimestamp(evt.clientX, rect.left, rect.width, duration);
    this.scrubPreviewPct = pct;
    this.scrubPreviewTime = targetTime;

    if (this.isDraggingScrubber && video) {
      video.currentTime = targetTime;
      track.style.setProperty("--playhead-pct", `${pct.toFixed(3)}%`);
    }
  }

  private onScrubPointerUp(evt: PointerEvent) {
    if (!this.isDraggingScrubber) return;
    const track = evt.currentTarget as HTMLElement;
    if (track.hasPointerCapture(evt.pointerId)) {
      track.releasePointerCapture(evt.pointerId);
    }
    this.isDraggingScrubber = false;
    const video = this.shadowRoot?.querySelector("#main-video") as HTMLVideoElement | null;
    if (this.wasPlayingBeforeScrub && video) {
      video.play().catch(() => {});
    }
    this.wasPlayingBeforeScrub = false;
    if (evt.type === "pointercancel" || evt.pointerType !== "mouse") {
      this.scrubPreviewTime = null;
    }
  }

  private onScrubPointerLeave() {
    if (!this.isDraggingScrubber) {
      this.scrubPreviewTime = null;
    }
  }

  seekToTimestamp(timestamp: number) {
    this.showChrono = false;
    const mainVideo = this.shadowRoot?.querySelector("#main-video") as HTMLVideoElement;
    if (mainVideo) {
      mainVideo.currentTime = timestamp;
      mainVideo.scrollIntoView({ behavior: "smooth", block: "center" });
      mainVideo.play();
    }
  }

  onVideoLoad(evt: Event) {
    const video = evt.target as HTMLVideoElement;
    this.applyPlaybackSpeed(video);
    this.requestUpdate();
  }

  onRateChange(evt: Event) {
    const video = evt.target as HTMLVideoElement;
    if (
      this.isApplyingPlaybackRate ||
      (!video.currentSrc && !video.src && video.readyState === HTMLMediaElement.HAVE_NOTHING)
    ) {
      return;
    }
    const rate = video.playbackRate;
    if (!Number.isFinite(rate) || rate <= 0) {
      return;
    }
    const clampedSpeed = clampPlaybackSpeed(rate);
    if (video.defaultPlaybackRate !== clampedSpeed) {
      this.isApplyingPlaybackRate = true;
      try {
        video.defaultPlaybackRate = clampedSpeed;
      } catch {
        // Ignore unsupported defaultPlaybackRate
      } finally {
        this.isApplyingPlaybackRate = false;
      }
    }
    if (Math.abs(this.state.playbackSpeed.get() - clampedSpeed) > 1e-6) {
      this.state.setPlaybackSpeed(clampedSpeed);
    }
  }

  setSpeed(speed: number | string) {
    const parsedSpeed = typeof speed === "number" ? speed : parseFloat(speed);
    this.state.setPlaybackSpeed(parsedSpeed);
    const video = this.shadowRoot?.querySelector(
      "#main-video",
    ) as HTMLVideoElement | null;
    if (video) {
      this.applyPlaybackSpeed(video);
    }
  }
}
customElements.define("video-detail", VideoDetail);
