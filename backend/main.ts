import { Application, isHttpError, send } from "@oak/oak";
import { join } from "@std/path";
import { CONFIG } from "./src/config.ts";
import { router } from "./src/router.ts";
import { cacheSeederService } from "./src/services/cacheSeeder.ts";
import { libraryService } from "./src/services/library.ts";
import { statsService } from "./src/services/stats.ts";

console.log("Backend starting...");

// Start background library indexing, GPU stats polling, and idle cache seeder
libraryService.start();
statsService.start();
cacheSeederService.start();

const app = new Application();

// Middleware: CORS & Error Handling
app.use(async (ctx, next) => {
  ctx.response.headers.set("Access-Control-Allow-Origin", "*");
  ctx.response.headers.set(
    "Access-Control-Allow-Methods",
    "GET, POST, PUT, DELETE, OPTIONS",
  );
  ctx.response.headers.set(
    "Access-Control-Allow-Headers",
    "Content-Type, Range",
  );
  ctx.response.headers.set(
    "Access-Control-Expose-Headers",
    "Content-Length, Content-Range",
  );

  if (ctx.request.method === "OPTIONS") {
    ctx.response.status = 204;
    return;
  }

  const pathname = ctx.request.url.pathname;
  const isSeederBypass =
    pathname === "/api/events" ||
    pathname.startsWith("/api/cache/seeder") ||
    pathname === "/api/library/refresh" ||
    ctx.request.headers.get("x-pan-purpose")?.toLowerCase() === "seed";
  const endUserRequest = isSeederBypass
    ? null
    : cacheSeederService.beginUserRequest();

  try {
    await next();
  } catch (err: unknown) {
    const status = isHttpError(err) ? err.status : 500;
    if (status >= 500) {
      console.error("Server error:", err);
    }
    ctx.response.status = status;
    ctx.response.body = {
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    endUserRequest?.();
  }
});

// Register routes
app.use(router.routes());
app.use(router.allowedMethods());

// Serve Frontend (Fallback for everything else)
app.use(async (ctx) => {
  const fsRoot = join(Deno.cwd(), "frontend/dist");
  try {
    await send(ctx, ctx.request.url.pathname, {
      root: fsRoot,
      index: "index.html",
    });
  } catch {
    // Fallback to index.html for SPA
    await send(ctx, "index.html", {
      root: fsRoot,
    });
  }
});

console.log("Starting server setup...");
console.log(`Server running on http://0.0.0.0:${CONFIG.PORT}`);

await app.listen({ port: CONFIG.PORT });
