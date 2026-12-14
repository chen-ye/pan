import { join } from "@std/path";

function parsePositiveInt(envVal: string | undefined, fallback: number): number {
  if (!envVal) return fallback;
  const parsed = Number.parseInt(envVal, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseNonNegativeInt(envVal: string | undefined, fallback: number): number {
  if (envVal === undefined || envVal === "") return fallback;
  const parsed = Number.parseInt(envVal, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

export const CONFIG = {
  DATA_DIR: Deno.env.get("DATA_DIR") || "./data",
  WORKER_URL: Deno.env.get("WORKER_URL") || "http://worker:5000",
  PORT: 8000,
  METADATA_FILE: "metadata.json", // Relative to DATA_DIR
  LIBRARY_DB_PATH: Deno.env.get("LIBRARY_DB_PATH") || "./.pan_library.db",
  LIBRARY_REFRESH_INTERVAL_SECONDS: parseNonNegativeInt(
    Deno.env.get("LIBRARY_REFRESH_INTERVAL_SECONDS"),
    600,
  ),
  NGINX_URL: (Deno.env.get("NGINX_URL") || "http://nginx").replace(/\/+$/, ""),
  THUMBNAIL_URL: (Deno.env.get("THUMBNAIL_URL") || "http://thumbnail:8080").replace(/\/+$/, ""),
  THUMBNAIL_CACHE_DIR: Deno.env.get("THUMBNAIL_CACHE_DIR") || "/var/cache/nginx/thumbnails",
  SEEDER_ENABLED: Deno.env.get("SEEDER_ENABLED") !== "false",
  SEEDER_IDLE_SECONDS: parsePositiveInt(Deno.env.get("SEEDER_IDLE_SECONDS"), 30),
  SEEDER_MAX_CACHE_BYTES: parsePositiveInt(
    Deno.env.get("SEEDER_MAX_CACHE_BYTES"),
    Math.floor(6.8 * 1024 * 1024 * 1024),
  ),
  SEEDER_MIN_FREE_DISK_BYTES: parsePositiveInt(
    Deno.env.get("SEEDER_MIN_FREE_DISK_BYTES"),
    10 * 1024 * 1024 * 1024,
  ),
  SEEDER_MAX_GPU_UTIL: parsePositiveInt(Deno.env.get("SEEDER_MAX_GPU_UTIL"), 15),
};

export const GLOBAL_OPTS = {
  // Computed paths
  METADATA_PATH: join(CONFIG.DATA_DIR, CONFIG.METADATA_FILE),
};
