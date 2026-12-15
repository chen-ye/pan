import { css, html, LitElement } from "lit";
import type {
  CacheStatusResponse,
  LibraryIndexStatus,
  SeederPauseReason,
  SeederStatusState,
} from "../types.ts";
import "@shoelace-style/shoelace/dist/components/dialog/dialog.js";
import type SlDialog from "@shoelace-style/shoelace/dist/components/dialog/dialog.js";
import "@shoelace-style/shoelace/dist/components/button/button.js";
import "@shoelace-style/shoelace/dist/components/icon/icon.js";
import "@shoelace-style/shoelace/dist/components/badge/badge.js";
import "@shoelace-style/shoelace/dist/components/progress-bar/progress-bar.js";
import "@shoelace-style/shoelace/dist/components/spinner/spinner.js";
import "@shoelace-style/shoelace/dist/components/divider/divider.js";
import "@shoelace-style/shoelace/dist/components/alert/alert.js";
import "@shoelace-style/shoelace/dist/components/tag/tag.js";

const POLL_INTERVAL_MS = 3000;

function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return "Unknown";
  if (bytes <= 0) return "0 B";
  const unitBase = 1024;
  const units = ["B", "KB", "MB", "GB", "TB"];
  const unitIndex = Math.min(
    units.length - 1,
    Math.floor(Math.log(bytes) / Math.log(unitBase)),
  );
  const scaled = bytes / Math.pow(unitBase, unitIndex);
  const precision = scaled >= 100 || unitIndex <= 1 ? 0 : 1;
  return `${scaled.toFixed(precision)} ${units[unitIndex]}`;
}

function formatPercent(part: number, total: number): number {
  if (total <= 0) return 0;
  return Math.min(100, Math.max(0, (part / total) * 100));
}

function formatDurationMs(durationMs: number | null): string {
  if (durationMs === null || !Number.isFinite(durationMs)) return "";
  if (durationMs < 1000) return `${Math.round(durationMs)} ms`;
  return `${(durationMs / 1000).toFixed(1)}s`;
}

function formatRefreshTimestamp(timestamp: number | null): string {
  if (!timestamp) return "Never";
  return new Date(timestamp).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function formatRefreshInterval(seconds: number): string {
  if (seconds <= 0) return "Disabled";
  if (seconds < 60) return `Every ${seconds}s`;
  const minutes = Math.round(seconds / 60);
  return `Every ${minutes}m`;
}

function getStatusBadgeVariant(
  status: SeederStatusState,
): "primary" | "success" | "neutral" | "warning" | "danger" {
  switch (status) {
    case "seeding":
      return "primary";
    case "complete":
      return "success";
    case "paused":
    case "idle":
      return "warning";
    case "full":
      return "danger";
    case "disabled":
    case "unavailable":
      return "neutral";
  }
}

function formatPauseReason(
  reason: SeederPauseReason | null,
  idleSecondsRemaining: number | null,
): string {
  if (!reason) return "";
  switch (reason) {
    case "manual":
      return "Manually paused";
    case "library_refreshing":
      return "Refreshing library index";
    case "user_activity":
      return idleSecondsRemaining !== null && idleSecondsRemaining > 0
        ? `Waiting for idle (${idleSecondsRemaining}s)`
        : "Paused for user activity";
    case "processing":
      return "Paused while processing queue is active";
    case "gpu_busy":
      return "Paused while GPU is busy";
    case "thumbnail_busy":
      return idleSecondsRemaining !== null && idleSecondsRemaining > 0
        ? `Thumbnail worker busy (${idleSecondsRemaining}s)`
        : "Thumbnail worker busy";
    case "cache_cap":
      return "Seeder cache cap reached";
    case "low_disk":
      return "NVMe free space below safety floor";
    case "unavailable":
      return "Cache or thumbnail service unavailable";
  }
}

interface RefreshApiResponse {
  started: boolean;
  refreshing: boolean;
  index: LibraryIndexStatus;
}

/** Modal dialog displaying thumbnail cache coverage, idle seeder controls, and SQLite index stats. */
export class CacheStatusDialog extends LitElement {
  declare isOpen: boolean;
  declare loading: boolean;
  declare actionBusy: boolean;
  declare refreshBusy: boolean;
  declare error: string | null;
  declare data: CacheStatusResponse | null;

  private pollTimer: ReturnType<typeof setInterval> | null;
  private inFlight: boolean;

  static override properties = {
    isOpen: { state: true },
    loading: { state: true },
    actionBusy: { state: true },
    refreshBusy: { state: true },
    error: { state: true },
    data: { state: true },
  };

  constructor() {
    super();
    this.isOpen = false;
    this.loading = false;
    this.actionBusy = false;
    this.refreshBusy = false;
    this.error = null;
    this.data = null;
    this.pollTimer = null;
    this.inFlight = false;
  }

  static override styles = css`
    .section {
      display: flex;
      flex-direction: column;
      gap: 0.6rem;
    }

    .section-title {
      font-size: 0.75rem;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--sl-color-neutral-500);
    }

    .status-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.75rem;
      flex-wrap: wrap;
    }

    .status-left {
      display: flex;
      align-items: center;
      gap: 0.6rem;
      flex-wrap: wrap;
    }

    .reason-text {
      font-size: 0.875rem;
      color: var(--sl-color-neutral-600);
    }

    .active-banner {
      display: flex;
      align-items: center;
      gap: 0.6rem;
      padding: 0.55rem 0.75rem;
      border-radius: var(--sl-border-radius-medium);
      background: var(--sl-color-primary-50);
      border: 1px solid var(--sl-color-primary-200);
      font-size: 0.825rem;
    }

    .active-path {
      font-family: var(--sl-font-mono);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      flex: 1;
      min-width: 0;
    }

    .bar-block {
      display: flex;
      flex-direction: column;
      gap: 0.3rem;
    }

    .bar-label {
      display: flex;
      justify-content: space-between;
      align-items: baseline;
      font-size: 0.85rem;
      gap: 0.5rem;
    }

    .bar-meta {
      font-variant-numeric: tabular-nums;
      color: var(--sl-color-neutral-600);
      font-size: 0.8rem;
    }

    .stat-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 0.5rem;
    }

    .stat-card {
      padding: 0.55rem 0.7rem;
      border-radius: var(--sl-border-radius-medium);
      background: var(--sl-color-neutral-50);
      border: 1px solid var(--sl-color-neutral-200);
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 0.5rem;
      font-size: 0.825rem;
    }

    .stat-label {
      color: var(--sl-color-neutral-600);
    }

    .stat-value {
      font-weight: 600;
      font-variant-numeric: tabular-nums;
    }

    .tag-row {
      display: flex;
      flex-wrap: wrap;
      gap: 0.4rem;
      align-items: center;
    }

    .meta-line {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 0.5rem;
      flex-wrap: wrap;
      font-size: 0.8rem;
      color: var(--sl-color-neutral-600);
    }

    .footer-actions {
      display: flex;
      justify-content: space-between;
      align-items: center;
      width: 100%;
      gap: 0.5rem;
      flex-wrap: wrap;
    }

    .footer-left {
      display: flex;
      gap: 0.5rem;
      flex-wrap: wrap;
    }

    sl-divider {
      --spacing: 0.9rem;
    }
  `;

  async show(): Promise<void> {
    this.isOpen = true;
    this.error = null;
    const dialog = this.shadowRoot?.querySelector("sl-dialog") as SlDialog | null;
    dialog?.show();

    if (!this.pollTimer) {
      this.pollTimer = setInterval(() => {
        this.fetchStatus();
      }, POLL_INTERVAL_MS);
    }

    await this.fetchStatus();
  }

  hide(): void {
    this.stopPolling();
    this.isOpen = false;
    const dialog = this.shadowRoot?.querySelector("sl-dialog") as SlDialog | null;
    dialog?.hide();
  }

  private handleAfterHide = () => {
    this.stopPolling();
    this.isOpen = false;
  };

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.stopPolling();
  }

  private stopPolling() {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  async fetchStatus(): Promise<void> {
    if (!this.isOpen || this.inFlight) return;
    this.inFlight = true;
    if (!this.data) {
      this.loading = true;
    }

    try {
      const response = await fetch("/api/cache/seeder?includeCoverage=1");
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const payload = await response.json() as CacheStatusResponse;
      if (!this.isOpen) return;
      this.data = payload;
      this.error = null;
    } catch (err) {
      if (!this.isOpen) return;
      this.error = err instanceof Error ? err.message : String(err);
    } finally {
      this.inFlight = false;
      this.loading = false;
    }
  }

  async togglePause(): Promise<void> {
    if (!this.data || this.actionBusy) return;
    this.actionBusy = true;
    const endpoint = this.data.manualPaused
      ? "/api/cache/seeder/resume"
      : "/api/cache/seeder/pause";
    try {
      const response = await fetch(endpoint, { method: "POST" });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const snapshot = await response.json() as CacheStatusResponse;
      if (this.data) {
        this.data = { ...this.data, ...snapshot };
      } else {
        this.data = snapshot;
      }
      this.error = null;
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err);
    } finally {
      this.actionBusy = false;
    }
    await this.fetchStatus();
  }

  async triggerRefresh(): Promise<void> {
    if (this.refreshBusy) return;
    this.refreshBusy = true;
    try {
      const response = await fetch("/api/library/refresh", { method: "POST" });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const payload = await response.json() as RefreshApiResponse;
      if (this.data && payload.index) {
        this.data = { ...this.data, index: payload.index };
      }
      this.error = null;
    } catch (err) {
      this.error = err instanceof Error ? err.message : String(err);
    } finally {
      this.refreshBusy = false;
    }
    await this.fetchStatus();
  }

  private renderStorageSection(data: CacheStatusResponse) {
    const cachePct = formatPercent(data.cacheBytes, data.maxCacheBytes);
    const lowDiskWarning = data.freeDiskBytes !== null &&
      data.freeDiskBytes < data.minFreeDiskBytes;

    return html`
      <div class="section">
        <div class="section-title">Storage</div>
        <div class="bar-block">
          <div class="bar-label">
            <span>Nginx Chronophoto Cache</span>
            <span class="bar-meta">
              ${formatBytes(data.cacheBytes)} / ${formatBytes(data.maxCacheBytes)} (${cachePct
                .toFixed(1)}%)
            </span>
          </div>
          <sl-progress-bar .value=${cachePct}></sl-progress-bar>
          <div class="meta-line">
            <span>Seeder stops at ${formatBytes(data.maxCacheBytes)} inside 8 GB Nginx cap</span>
            <span style=${lowDiskWarning ? "color: var(--sl-color-danger-600); font-weight: 600;" : ""}>
              NVMe Free: ${formatBytes(data.freeDiskBytes)} (floor ${formatBytes(
                data.minFreeDiskBytes,
              )})
            </span>
          </div>
        </div>
      </div>
    `;
  }

  private renderCoverageSection(data: CacheStatusResponse) {
    const coverage = data.coverage;
    if (!coverage) return "";

    const playableTotal = Math.max(0, coverage.totalVideos - coverage.unplayableCount);
    const blanksPct = formatPercent(coverage.blanksCached, coverage.knownBlanks);
    const totalPct = formatPercent(coverage.totalCached, playableTotal);

    return html`
      <sl-divider></sl-divider>
      <div class="section">
        <div class="section-title">Cache Coverage</div>
        <div class="bar-block">
          <div class="bar-label">
            <span>Blank Clips (Priority 1)</span>
            <span class="bar-meta">
              ${coverage.blanksCached.toLocaleString()} / ${coverage.knownBlanks
                .toLocaleString()} (${blanksPct.toFixed(1)}%)
            </span>
          </div>
          <sl-progress-bar .value=${blanksPct}></sl-progress-bar>
        </div>

        <div class="bar-block">
          <div class="bar-label">
            <span>Full Library (Playable)</span>
            <span class="bar-meta">
              ${coverage.totalCached.toLocaleString()} / ${playableTotal
                .toLocaleString()} (${totalPct.toFixed(1)}%)
            </span>
          </div>
          <sl-progress-bar .value=${totalPct}></sl-progress-bar>
        </div>

        <div class="stat-grid">
          <div class="stat-card">
            <span class="stat-label">Session Seeded</span>
            <span class="stat-value">${data.seededCount.toLocaleString()}</span>
          </div>
          <div class="stat-card">
            <span class="stat-label">Unenriched</span>
            <span class="stat-value">${coverage.unenrichedCount.toLocaleString()}</span>
          </div>
          <div class="stat-card">
            <span class="stat-label">Cooldown Failures</span>
            <span class="stat-value">${data.failedCount.toLocaleString()}</span>
          </div>
          <div class="stat-card">
            <span class="stat-label">Unplayable Clips</span>
            <span class="stat-value">${coverage.unplayableCount.toLocaleString()}</span>
          </div>
          <div class="stat-card">
            <span class="stat-label">Playable Clips</span>
            <span class="stat-value">${playableTotal.toLocaleString()}</span>
          </div>
          <div class="stat-card">
            <span class="stat-label">Total Indexed</span>
            <span class="stat-value">${coverage.totalVideos.toLocaleString()}</span>
          </div>
        </div>
      </div>
    `;
  }

  private renderIndexSection(index: LibraryIndexStatus | undefined) {
    if (!index) return "";

    return html`
      <sl-divider></sl-divider>
      <div class="section">
        <div class="section-title">Local SQLite Index</div>
        <div class="tag-row">
          <sl-tag size="small" variant="neutral">Blank: ${index.byState.blank.toLocaleString()}</sl-tag>
          <sl-tag size="small" variant="neutral">Unprocessed: ${index.byState.unprocessed
            .toLocaleString()}</sl-tag>
          <sl-tag size="small" variant="neutral">Candidate: ${index.byState.candidate
            .toLocaleString()}</sl-tag>
          <sl-tag size="small" variant="neutral">Detected: ${index.byState.detected
            .toLocaleString()}</sl-tag>
          <sl-tag size="small" variant="neutral">Annotated: ${index.byState.annotated
            .toLocaleString()}</sl-tag>
          <sl-tag size="small" variant="neutral">Unenriched: ${index.byState.unenriched
            .toLocaleString()}</sl-tag>
          ${index.refreshing
            ? html`
              <sl-tag size="small" variant="primary">
                <sl-spinner style="margin-right: 0.3rem;"></sl-spinner>Syncing
              </sl-tag>
            `
            : ""}
        </div>
        <div class="meta-line">
          <span>
            Last refresh: ${formatRefreshTimestamp(index.lastRefreshAt)}${index
                .lastRefreshDurationMs !== null
              ? ` (${formatDurationMs(index.lastRefreshDurationMs)})`
              : ""}
          </span>
          <span>Auto-refresh: ${formatRefreshInterval(index.refreshIntervalSeconds)}</span>
        </div>
      </div>
    `;
  }

  private renderErrorAlerts(data: CacheStatusResponse | null) {
    const messages: string[] = [];
    if (this.error) messages.push(`Status request failed: ${this.error}`);
    if (data?.lastError) messages.push(`Seeder: ${data.lastError}`);
    if (data?.index?.lastRefreshError) {
      messages.push(`Index refresh: ${data.index.lastRefreshError}`);
    }
    if (messages.length === 0) return "";

    return html`
      <sl-alert variant="warning" open style="margin-top: 0.75rem;">
        <sl-icon slot="icon" name="exclamation-triangle"></sl-icon>
        ${messages.map((msg) => html`<div>${msg}</div>`)}
      </sl-alert>
    `;
  }

  override render() {
    const data = this.data;
    const isRefreshing = this.refreshBusy || Boolean(data?.index?.refreshing);

    return html`
      <sl-dialog
        label="Cache & Index Status"
        style="--width: 560px;"
        @sl-after-hide=${this.handleAfterHide}
      >
        ${this.loading && !data
          ? html`
            <div style="display: flex; align-items: center; gap: 0.75rem; padding: 1rem 0;">
              <sl-spinner></sl-spinner>
              <span>Loading cache and index telemetry...</span>
            </div>
          `
          : data
          ? html`
            <div class="section">
              <div class="status-header">
                <div class="status-left">
                  <sl-badge
                    variant=${getStatusBadgeVariant(data.status)}
                    ?pulse=${data.status === "seeding"}
                  >
                    ${data.status.toUpperCase()}
                  </sl-badge>
                  ${data.pauseReason
                    ? html`
                      <span class="reason-text">
                        ${formatPauseReason(data.pauseReason, data.idleSecondsRemaining)}
                      </span>
                    `
                    : ""}
                </div>
              </div>

              ${data.currentPath
                ? html`
                  <div class="active-banner">
                    <sl-spinner></sl-spinner>
                    <span class="active-path" title=${data.currentPath}>
                      Seeding: ${data.currentPath}
                    </span>
                  </div>
                `
                : ""}
            </div>

            <sl-divider></sl-divider>
            ${this.renderStorageSection(data)}
            ${this.renderCoverageSection(data)}
            ${this.renderIndexSection(data.index)}
          `
          : ""}

        ${this.renderErrorAlerts(data)}

        <div slot="footer" class="footer-actions">
          <div class="footer-left">
            ${data && data.enabled
              ? html`
                <sl-button
                  variant=${data.manualPaused ? "success" : "warning"}
                  outline
                  ?loading=${this.actionBusy}
                  @click=${() => this.togglePause()}
                >
                  <sl-icon
                    slot="prefix"
                    name=${data.manualPaused ? "play-circle" : "pause-circle"}
                  ></sl-icon>
                  ${data.manualPaused ? "Resume Seeding" : "Pause Seeding"}
                </sl-button>
              `
              : ""}
            <sl-button
              variant="neutral"
              outline
              ?loading=${isRefreshing}
              @click=${() => this.triggerRefresh()}
            >
              <sl-icon slot="prefix" name="arrow-clockwise"></sl-icon>
              Refresh Index
            </sl-button>
          </div>
          <sl-button variant="primary" @click=${() => this.hide()}>Close</sl-button>
        </div>
      </sl-dialog>
    `;
  }
}

customElements.define("cache-status-dialog", CacheStatusDialog);
