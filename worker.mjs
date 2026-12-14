import { createServer } from "node:http";
import { httpServerHandler } from "cloudflare:node";

let appReady;
let databaseInitPromise;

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
  if (asset.status !== 404) {
    const pathname = new URL(request.url).pathname;
    const excluded = pathname.startsWith("/admin") || pathname === "/visitor-analytics.html";
    if (request.method === "GET" && !excluded && (asset.headers.get("content-type") || "").includes("text/html")) {
      const html = await asset.text();
      if (!html.includes("/site-visitor-tracker.js")) {
        const tag = '<script src="/site-visitor-tracker.js" defer></script>';
        const updated = html.includes("</body>") ? html.replace("</body>", tag + "</body>") : html + tag;
        const headers = new Headers(asset.headers);
        headers.delete("content-length");
        headers.delete("content-encoding");
        headers.delete("etag");
        return new Response(updated, { status: asset.status, statusText: asset.statusText, headers });
      }
    }
    return asset;
  }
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
      SMARTSUPP_WEBHOOK_SECRET: env.SMARTSUPP_WEBHOOK_SECRET || "",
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
        return await serveAsset(request, env);
      } catch (error) {
        console.error("DKP Structures asset serving failed:", error);
        return Response.json({ error: "Website assets could not be served." }, { status: 500 });
      }
    }
    if (!isApi) return new Response("Not found", { status: 404 });

    if (!env.HYPERDRIVE?.connectionString) {
      return Response.json({ error: "The database connection is not configured yet." }, { status: 503 });
    }
    if (!env.SESSION_SECRET || env.SESSION_SECRET.length < 32) {
      return Response.json({ error: "The session secret is not configured correctly." }, { status: 503 });
    }

    // Keep health diagnostics independent from Express startup so a failed
    // Node HTTP bridge cannot hide whether Hyperdrive/PostgreSQL is reachable.
    if (url.pathname === "/api/health" && request.method === "GET") {
      try {
        const { init, withWorkerDatabase } = await ensureApplication(env);
        await withWorkerDatabase(env.HYPERDRIVE.connectionString, async () => {
          await initializeDatabase(init);
        });
        return Response.json({
          ok: true,
          service: "DKP Structures API",
          database: "PostgreSQL",
          runtime: "Cloudflare Workers",
          schema: "ready"
        });
      } catch (error) {
        console.error("DKP Structures database health check failed:", {
          name: error?.name || "Error",
          message: error?.message || String(error),
          code: error?.code || null,
          stack: error?.stack || "No stack trace available"
        });
        return Response.json(
          { ok: false, stage: error?.dkpStartupStage || "database_initialization", error: "PostgreSQL application initialization failed." },
          { status: 503 }
        );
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
        const geo = request.cf || {};
        const forwardedHeaders = new Headers(request.headers);
        const geoFields = [
          ["x-dkp-geo-country", geo.country],
          ["x-dkp-geo-city", geo.city],
          ["x-dkp-geo-region", geo.region]
        ];
        for (const [name, value] of geoFields) {
          if (typeof value === "string" && value.trim()) forwardedHeaders.set(name, value.trim());
          else forwardedHeaders.delete(name);
        }
        const apiRequest = new Request(request, { headers: forwardedHeaders });
        return await nodeHandler.fetch(apiRequest, env, ctx);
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
      return Response.json(
        {
          error: "The application could not complete this request.",
          stage: failureStage,
          errorType: error?.name || "Error",
          errorCode: error?.code || null,
          detail: safeMessage
        },
        { status: 500 }
      );
    }
  }
};
