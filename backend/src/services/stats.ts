import { CONFIG } from "../config.ts";
import { sseService } from "./sse.ts";

export interface GpuStats {
  gpu_name?: string;
  memory_free?: number;
  memory_total?: number;
  memory_used?: number;
  utilization?: number;
  error?: string;
}

class StatsService {
  private pollInterval: ReturnType<typeof setInterval> | null = null;
  private latestStats: GpuStats | null = null;
  private latestStatsAt = 0;

  start() {
    // Poll worker stats every 5 seconds and broadcast via SSE
    this.pollInterval = setInterval(() => this.fetchAndBroadcast(), 5000);
    // Initial fetch
    this.fetchAndBroadcast();
  }

  stop() {
    if (this.pollInterval) {
      clearInterval(this.pollInterval);
      this.pollInterval = null;
    }
  }

  getLatestStats(): { stats: GpuStats | null; updatedAt: number } {
    return {
      stats: this.latestStats,
      updatedAt: this.latestStatsAt,
    };
  }

  private async fetchAndBroadcast() {
    try {
      const res = await fetch(`${CONFIG.WORKER_URL}/stats`);
      if (res.ok) {
        const stats = await res.json() as GpuStats;
        this.latestStats = stats;
        this.latestStatsAt = Date.now();
        sseService.broadcastEvent("gpu_stats", stats);
      }
    } catch {
      // Worker might be down, ignore
    }
  }
}

export const statsService = new StatsService();
