import { css, html, LitElement } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { SignalWatcher } from "@lit-labs/signals";
import { State } from "../state.ts";
import type { Video } from "../types.ts";
import { buildChronoUrl } from "../utils/scrubber.ts";
import "@shoelace-style/shoelace/dist/components/icon-button/icon-button.js";
import "@shoelace-style/shoelace/dist/components/button/button.js";
import "@shoelace-style/shoelace/dist/components/dropdown/dropdown.js";
import "@shoelace-style/shoelace/dist/components/menu/menu.js";
import "@shoelace-style/shoelace/dist/components/menu-item/menu-item.js";

function formatDuration(seconds?: number) {
  if (!seconds) return "";
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  return (h > 0 ? `${h}h ` : "") + `${m}m ${s}s`;
}

const CATEGORY_MAP: Record<string, string> = {
  "1": "animal",
  "2": "person",
  "3": "vehicle",
};

export function formatClassification(category: unknown): string {
  if (category === null || category === undefined) return "unknown";
  if (Array.isArray(category)) return String(category[0] ?? "unknown");
  const str = String(category);
  return CATEGORY_MAP[str] || str;
}

export function formatSize(bytes: number) {
  if (bytes === 0) return "0 B";
  const k = 1024;
  const sizes = ["B", "KB", "MB", "GB"];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + " " + sizes[i];
}

export class VideoList extends SignalWatcher(LitElement) {
  declare state: State;
  private loadedThumbUrls: Set<string>;
  private thumbObserver: IntersectionObserver | null;
  private pendingThumbTimers: Map<HTMLImageElement, ReturnType<typeof setTimeout>>;

  static override properties = {
    state: { attribute: false },
  };

  constructor() {
    super();
    this.loadedThumbUrls = new Set<string>();
    this.thumbObserver = null;
    this.pendingThumbTimers = new Map<HTMLImageElement, ReturnType<typeof setTimeout>>();
  }

  static override styles = [css`
    :host {
      display: flex;
      flex-direction: column;
      height: 100%;
      overflow-y: auto;
      background: var(--sl-color-neutral-50);
    }
    .section-title {
      font-size: 0.8rem;
      text-transform: uppercase;
      letter-spacing: 0.5px;
      color: var(--sl-color-neutral-500);
      font-weight: 600;
      margin: 0;
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .list-header {
      padding: var(--sl-spacing-medium);
      position: sticky;
      top: 0;
      background: var(--sl-color-neutral-50);
      z-index: 1;
      border-bottom: 1px solid var(--sl-color-neutral-200);
      display: flex;
      flex-direction: column;
      gap: var(--sl-spacing-small);
      flex-shrink: 0;
    }
    .header-row {
        display: flex;
        justify-content: space-between;
        align-items: center;
    }
    .list-header h3 {
        margin: 0;
    }
    .video-item {
      padding: var(--sl-spacing-medium);
      cursor: pointer;
      border-bottom: 1px solid var(--sl-color-neutral-200);
      display: flex;
      flex-direction: column;
      gap: 6px;
      flex-shrink: 0;
      transition: background 0.2s;
    }
    .video-item:hover {
      background-color: var(--sl-color-neutral-100);
    }
    .video-item.active {
      background-color: var(--sl-color-primary-50);
      border-left: 4px solid var(--sl-color-primary-600);
    }
    .video-thumb {
      width: 100%;
      aspect-ratio: 16 / 9;
      border-radius: 6px;
      overflow: hidden;
      background: var(--sl-color-neutral-200);
      flex-shrink: 0;
    }
    .video-thumb[hidden] {
      display: none;
    }
    .video-thumb img {
      width: 100%;
      height: 100%;
      object-fit: cover;
      display: block;
    }
    .video-thumb img:not([src]) {
      opacity: 0;
    }
    .video-header-row {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 6px;
      min-width: 0;
    }
    .video-title {
      font-weight: 500;
      font-size: 0.9rem;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      flex: 1;
      min-width: 0;
    }
    .tag-container {
      display: flex;
      gap: 4px;
      flex-wrap: wrap;
    }
    .tag {
      display: inline-block;
      padding: 2px 6px;
      border-radius: 4px;
      font-size: 0.7rem;
      background: var(--sl-color-neutral-200);
      color: var(--sl-color-neutral-700);
      font-weight: 500;
    }
    .tag.state-unprocessed {
      background: var(--sl-color-neutral-200);
      color: var(--sl-color-neutral-700);
    }
    .tag.state-candidate {
      background: #e0e7ff;
      color: #3730a3;
      font-weight: 600;
    }
    .tag.info-stride {
      background: #eef2ff;
      color: #4338ca;
      border: 1px solid #c7d2fe;
    }
    .tag.state-blank {
      background: var(--sl-color-neutral-200);
      color: var(--sl-color-neutral-600);
    }
    .tag.state-detected {
      background: #fef3c7;
      color: #92400e;
      font-weight: 600;
    }
    .tag.state-annotated {
      background: var(--sl-color-success-100);
      color: var(--sl-color-success-800);
      font-weight: 600;
    }
    .tag.processed {
      background: #f0fdf4;
      color: #15803d;
      border: 1px solid #bbf7d0;
    }
    .tag.category-animal {
      background: #fce7f3;
      color: #9d174d;
      border: 1px solid #fbcfe8;
    }
    .tag.category-person {
      background: #e0f2fe;
      color: #0369a1;
      border: 1px solid #bae6fd;
    }
    .tag.category-vehicle {
      background: #fee2e2;
      color: #b91c1c;
      border: 1px solid #fecaca;
    }
    .tag.upload-tag {
      background: #ffedd5;
      color: #9a3412;
    }
    .tag.progress {
      background: var(--sl-color-primary-100);
      color: var(--sl-color-primary-700);
    }
    .delete-btn {
      font-size: 1rem;
    }
    .status-btn {
        flex: 1;
    }
    .status-btn::part(label) {
        display: flex;
        align-items: center;
        gap: 6px;
        width: 100%;
    }
    .status-text {
        display: flex;
        flex-direction: column;
        align-items: start;
        text-align: left;
        line-height: 1.1;
        flex: 1;
    }
    .status-primary {
        font-weight: 600;
        font-size: 0.8rem;
    }
    .status-secondary {
        font-size: 0.7rem;
        opacity: 0.8;
    }
    .load-more {
        padding: 10px;
        text-align: center;
        flex-shrink: 0;
    }

    .actions-container {
        display: flex;
        align-items: center;
        gap: var(--sl-spacing-small);
        width: 100%;
    }
    .process-btn {
        flex: 1;
    }
    .list-header .section-title {
        margin: 0;
        display: flex;
        align-items: center;
        gap: var(--sl-spacing-x-small);
    }

    /* Mobile responsive */
    @media (max-width: 768px) {
      .list-header {
        padding: var(--sl-spacing-small);
      }
      .actions-container {
          flex-direction: column;
          align-items: stretch;
      }
      .video-item {
        padding: var(--sl-spacing-small);
        gap: 4px;
      }
      .video-title {
        font-size: 0.8rem;
      }
      .tag {
        font-size: 0.65rem;
        padding: 1px 4px;
      }
      .section-title {
        font-size: 0.7rem;
      }
    }
  `];

  override connectedCallback() {
    super.connectedCallback();
    if (typeof IntersectionObserver !== "undefined") {
      this.thumbObserver = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            const img = entry.target as HTMLImageElement;
            if (entry.isIntersecting) {
              if (!this.pendingThumbTimers.has(img) && !img.getAttribute("src")) {
                const timerId = globalThis.setTimeout(() => {
                  this.pendingThumbTimers.delete(img);
                  const dataSrc = img.dataset.src;
                  if (dataSrc && img.isConnected) {
                    img.src = dataSrc;
                    this.loadedThumbUrls.add(dataSrc);
                    this.thumbObserver?.unobserve(img);
                  }
                }, 150);
                this.pendingThumbTimers.set(img, timerId);
              }
            } else {
              const existingTimer = this.pendingThumbTimers.get(img);
              if (existingTimer !== undefined) {
                globalThis.clearTimeout(existingTimer);
                this.pendingThumbTimers.delete(img);
              }
            }
          }
        },
        { root: this, rootMargin: "160px 0px" },
      );
    }
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    for (const timerId of this.pendingThumbTimers.values()) {
      globalThis.clearTimeout(timerId);
    }
    this.pendingThumbTimers.clear();
    this.thumbObserver?.disconnect();
    this.thumbObserver = null;
  }

  override updated() {
    if (!this.thumbObserver || !this.shadowRoot) return;
    const pendingImages = this.shadowRoot.querySelectorAll<HTMLImageElement>(
      ".video-thumb img[data-src]:not([src])",
    );
    for (const img of pendingImages) {
      this.thumbObserver.observe(img);
    }
  }

  private onThumbError(evt: Event) {
    const img = evt.currentTarget as HTMLImageElement | null;
    if (img?.parentElement) {
      img.parentElement.hidden = true;
    }
  }

  override render() {
    if (!this.state) {
      return html``;
    }

    const sortLabel = {
        name: "Name",
        date: "Date",
        size: "Size"
    }[this.state.sortBy.get()] || "Name";

    return html`
      <div class="list-header">
        <div class="header-row">
            <div class="section-title">
                Videos (${this.state.totalVideos.get()})
                ${this.state.isLoading.get() ? html`<sl-spinner style="font-size: 1rem;"></sl-spinner>` : ''}
            </div>

            <sl-dropdown>
              <sl-button slot="trigger" size="small" caret variant="text">
                Sort: ${sortLabel}
                ${this.state.sortOrder.get() === 'asc' ? '↑' : '↓'}
              </sl-button>
              <sl-menu>
                <sl-menu-item @click=${() => this.state.setSort('name')}>Name</sl-menu-item>
                <sl-menu-item @click=${() => this.state.setSort('date')}>Date</sl-menu-item>
                <sl-menu-item @click=${() => this.state.setSort('size')}>Size</sl-menu-item>
              </sl-menu>
            </sl-dropdown>
        </div>

        <div class="actions-container">
            ${(() => {
                 const job = this.state.processingJob.get();
                 const queue = this.state.processingQueue.get();

                 if (job || queue.length > 0) {
                     return html`
                       <sl-button class="status-btn" variant="default" size="small" @click=${() => this.dispatchEvent(new CustomEvent('open-queue', {bubbles: true, composed: true}))}>
                         <sl-icon slot="prefix" name="cpu"></sl-icon>
                         <div class="status-text" id="queue-count">
                            <span class="status-primary">
                                ${job ? `Processing ${(job.progress * 100).toFixed(0)}%` : 'Queue Active'}
                            </span>
                            ${queue.length > 0 ? html`<span class="status-secondary">${queue.length} pending</span>` : ''}
                         </div>
                       </sl-button>
                     `;
                 }
                 return html``;
             })()}

            <sl-button
              class="process-btn"
              size="small"
              variant="primary"
              ?loading="${this.state.isBatchProcessing.get()}"
              @click="${() => this.state.processBatch()}"
            >
                <sl-icon slot="prefix" name="stack"></sl-icon>
                Process Page
            </sl-button>
        </div>
      </div>

      ${repeat(
        this.state.videos.get(),
        (video: Video) => video.path,
        (video: Video) => {
          const job = this.state.processingJob.get();
          const isProcessing = job && job.path === video.path;
          const thumbUrl = buildChronoUrl(video.path, 320);
          const alreadyLoaded = this.loadedThumbUrls.has(thumbUrl);
          return html`
            <div class="video-item ${this.state.currentVideoPath.get() === video.path ? "active" : ""}"
                 @click="${() => this.state.selectVideo(video.path)}">
              <div class="video-thumb">
                ${alreadyLoaded
                  ? html`
                    <img
                      width="320"
                      height="180"
                      decoding="async"
                      src="${thumbUrl}"
                      alt=""
                      @error="${this.onThumbError}"
                    />
                  `
                  : html`
                    <img
                      width="320"
                      height="180"
                      decoding="async"
                      data-src="${thumbUrl}"
                      alt=""
                      @error="${this.onThumbError}"
                    />
                  `}
              </div>
              <div class="video-header-row">
                <div class="video-title" title="${video.name}">${video.name}</div>
                ${isProcessing
                  ? html`<sl-spinner style="font-size: 1rem; --track-width: 2px;"></sl-spinner>`
                  : html`
                    <sl-icon-button
                      name="trash"
                      class="delete-btn"
                      label="Delete"
                      @click="${(evt: Event) => {
                        evt.stopPropagation();
                        this.state.deleteVideo(video.path);
                      }}"
                    ></sl-icon-button>
                  `}
              </div>
              <div class="tag-container">
                ${(() => {
                  const state = video.state || (video.processed ? (video.classifications?.length ? "annotated" : "blank") : "unprocessed");
                  switch (state) {
                    case "candidate":
                      return html`<span class="tag state-candidate">Candidate</span>`;
                    case "detected":
                      return html`<span class="tag state-detected">Detected</span>`;
                    case "annotated":
                      return html`<span class="tag state-annotated">Annotated</span>`;
                    case "blank":
                      return html`<span class="tag state-blank">Blank</span>`;
                    case "unprocessed":
                    default:
                      return html`<span class="tag state-unprocessed">Unprocessed</span>`;
                  }
                })()}
                ${video.state === "candidate" && video.stride ? html`<span class="tag info-stride">Stride ${video.stride}</span>` : ""}
                ${(video.state === "detected" || video.state === "annotated") && video.classifications
                  ? video.classifications
                      .map(formatClassification)
                      .filter(categoryName => categoryName.toLowerCase() !== "upload")
                      .map(categoryName => html`<span class="tag processed category-${categoryName.toLowerCase()}">${categoryName}</span>`)
                  : ""}
                ${video.classifications?.some(category => formatClassification(category).toLowerCase() === "upload")
                  ? html`<span class="tag upload-tag">Upload</span>`
                  : ""}
                ${isProcessing ? html`<span class="tag progress">${Math.round((job?.progress || 0) * 100)}%</span>` : ""}
                <span class="tag">${formatSize(video.size)}</span>
                ${video.duration ? html`<span class="tag">${formatDuration(video.duration)}</span>` : ""}
              </div>
            </div>
          `;
        }
      )}

      ${this.state.hasMore.get()
        ? html`
          <div class="load-more">
            <sl-button variant="default" ?loading="${this.state.isLoading.get()}" @click="${() => this.state.loadVideos()}">
                Load More
            </sl-button>
          </div>
        `
        : ""}
    `;
  }
}
customElements.define("video-list", VideoList);
