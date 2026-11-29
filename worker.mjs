import { createServer } from "node:http";
import { httpServerHandler } from "cloudflare:node";

let appReady;
let databaseInitPromise;

function withSecurityHeaders(response, request, isApi = false) {
  const headers = new Headers(response.headers);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  if (new URL(request.url).protocol === "https:") {
    headers.set("Strict-Transport-Security", "max-age=15552000");
  }
  if (isApi) headers.set("Cache-Control", "no-store");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

async function initializeDatabase(init) {
  if (!databaseInitPromise) {
    databaseInitPromise = init().catch(error => {
      databaseInitPromise = undefined;
      throw error;
    });
  }
  await databaseInitPromise;
}

async function serveAsset(request, env) {
  const asset = await env.ASSETS.fetch(request);
  if (asset.status !== 404) return asset;
  const fallbackUrl = new URL("/index.html", request.url);
  return env.ASSETS.fetch(new Request(fallbackUrl, request));
}

async function checkDatabase(connectionString) {
  const { Client } = await import("pg");
  const client = new Client({
    connectionString,
    ssl: { rejectUnauthorized: false },
    connectionTimeoutMillis: 10000
  });
  try {
    await client.connect();
    await client.query("SELECT 1");
    return true;
  } finally {
    await client.end().catch(error => {
      console.error("DKP health-check PostgreSQL cleanup failed:", error?.message || error);
    });
  }
}

async function ensureApplication(env) {
  if (!appReady) {
    globalThis.__DKP_ENV = {
      NODE_ENV: "production",
      CF_WORKER: "true",
      DATABASE_URL: env.HYPERDRIVE.connectionString,
      SESSION_SECRET: env.SESSION_SECRET,
      SUPPORT_EMAIL: env.SUPPORT_EMAIL || "dkpstructures@gmail.com",
      SMARTSUPP_KEY: env.SMARTSUPP_KEY || "",
      RESEND_API_KEY: env.RESEND_API_KEY || "",
      EMAIL_FROM: env.EMAIL_FROM || "",
      TERMS_VERSION: env.TERMS_VERSION || "2026-11-10",
      PGPOOL_MAX: "5"
    };

    let startupStage = "server_module_import";
    appReady = (async () => {
      // Probe the runtime dependencies individually before evaluating the full
      // Express application, so a Worker-only module incompatibility is visible.
      const dependencies = [
        ["dotenv_import", () => import("dotenv")],
        ["express_import", () => import("express")],
        ["express_session_import", () => import("express-session")],
        ["connect_pg_simple_import", () => import("connect-pg-simple")],
        ["pg_import", () => import("pg")],
        ["bcryptjs_import", () => import("bcryptjs")],
        ["helmet_import", () => import("helmet")],
        ["express_rate_limit_import", () => import("express-rate-limit")],
        ["node_async_hooks_import", () => import("node:async_hooks")],
        ["node_url_import", () => import("node:url")]
      ];
      for (const [stage, load] of dependencies) {
        startupStage = stage;
        await load();
      }
      startupStage = "server_module_evaluation";
      const { app, init, withWorkerDatabase } = await import("./server.mjs");
      startupStage = "node_http_server_creation";
      const server = createServer(app);
      startupStage = "cloudflare_http_adapter_creation";
      // Cloudflare's documented httpServerHandler(server) result is a
      // Worker handler object (with a fetch method), not a bare function.
      const nodeHandler = httpServerHandler(server);
      if (!nodeHandler || typeof nodeHandler.fetch !== "function") {
        throw new Error(
          "Cloudflare did not create a Fetch handler. Returned type: " +
          (nodeHandler === null ? "null" : typeof nodeHandler) +
          "; keys: " + Object.keys(nodeHandler || {}).join(",")
        );
      }
      startupStage = "application_ready";
      return { init, withWorkerDatabase, nodeHandler };
    })().catch((error) => {
      appReady = undefined;
      error.dkpStartupStage = startupStage;
      console.error("DKP Structures application startup failed:", {
        stage: startupStage,
        name: error?.name || "Error",
        message: error?.message || String(error),
        code: error?.code || null,
        stack: error?.stack || "No stack trace available"
      });
      throw error;
    });
  }
  return await appReady;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const isApi = url.pathname === "/api" || url.pathname.startsWith("/api/");

    if (!isApi && (request.method === "GET" || request.method === "HEAD")) {
      try {
        return withSecurityHeaders(await serveAsset(request, env), request);
      } catch (error) {
        console.error("DKP Structures asset serving failed:", error);
        return withSecurityHeaders(Response.json({ error: "Website assets could not be served." }, { status: 500 }), request);
      }
    }
    if (!isApi) return withSecurityHeaders(new Response("Not found", { status: 404 }), request);

    if (!env.HYPERDRIVE?.connectionString) {
      return withSecurityHeaders(Response.json({ error: "The database connection is not configured yet." }, { status: 503 }), request, true);
    }
    if (!env.SESSION_SECRET || env.SESSION_SECRET.length < 32) {
      return withSecurityHeaders(Response.json({ error: "The service is temporarily unavailable." }, { status: 503 }), request, true);
    }

    // Keep health diagnostics independent from Express startup so a failed
    // Node HTTP bridge cannot hide whether Hyperdrive/PostgreSQL is reachable.
    if (url.pathname === "/api/health" && request.method === "GET") {
      try {
        const { init, withWorkerDatabase } = await ensureApplication(env);
        await withWorkerDatabase(env.HYPERDRIVE.connectionString, async () => {
          await initializeDatabase(init);
        });
        return withSecurityHeaders(Response.json({
          ok: true,
          service: "DKP Structures API",
          database: "PostgreSQL",
          runtime: "Cloudflare Workers",
          schema: "ready"
        }), request, true);
      } catch (error) {
        console.error("DKP Structures database health check failed:", {
          name: error?.name || "Error",
          message: error?.message || String(error),
          code: error?.code || null,
          stack: error?.stack || "No stack trace available"
        });
        return withSecurityHeaders(Response.json(
          { ok: false, error: "PostgreSQL application initialization failed." },
          { status: 503 }
        ), request, true);
      }
    }

    let stage = "application_startup";
    try {
      const { init, withWorkerDatabase, nodeHandler } = await ensureApplication(env);
      stage = "database_connection";
      return await withWorkerDatabase(env.HYPERDRIVE.connectionString, async () => {
        stage = "database_initialization";
        await initializeDatabase(init);
        stage = "express_http_adapter";
        return withSecurityHeaders(await nodeHandler.fetch(request, env, ctx), request, true);
      });
    } catch (error) {
      const failureStage = error?.dkpStartupStage || stage;
      const safeMessage = String(error?.message || error || "Unknown error")
        .replace(/postgres(?:ql)?:\/\/[^\s"'\x60]+/gi, "[redacted database URL]")
        .replace(/(password|secret|token|api[_-]?key)\s*[=:]\s*[^\s,;]+/gi, "$1=[redacted]");
      console.error("DKP Structures Worker request failed:", {
        stage: failureStage,
        name: error?.name || "Error",
        message: safeMessage,
        code: error?.code || null,
        stack: error?.stack || "No stack trace available"
      });
      return withSecurityHeaders(Response.json(
        { error: "The application could not complete this request." },
        { status: 500 }
      ), request, true);
    }
  }
};
