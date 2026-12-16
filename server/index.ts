import express, { type Request, Response, NextFunction } from "express";
import helmet from "helmet";
import { requestLogLine } from "./request-log";
import { registerRoutes } from "./routes";
import { serveStatic } from "./static";
import { createServer } from "http";
import session from "express-session";
import connectPgSimple from "connect-pg-simple";
import rateLimit from "express-rate-limit";
import { createKeylessLimiter, keylessPerMinute } from "./public-rate-limit";
import { clientIpKey } from "./client-ip";
import { authenticateApiKey } from "./auth";
import { identityService } from "./identity";
import { verificationService, registerVerificationRoutes, setVerificationNotifications } from "./verification";
import { personalEntitlementsService, userDirectoryService } from "./personal-entitlements";
import { notificationDataService } from "./notification-data";
import { encryptValue, decryptValue, isEncryptionConfigured } from "./storage";
import type { NotificationsService } from "@vox/plugin-sdk";
import { pool } from "./storage";
import { startLocationServices } from "./location";
import { runAccountSessionRetention } from "./account-session-service";
import { setupClashWebSocket } from "./clash-ws";
import { setupBrowserAgentBridge } from "./browser-agent-bridge";
import { registerVoiceWorkerBodyParsers } from "./voice-naturalness";
import { coreRouting } from "./core-routing-runtime";
import { loadPlugins } from "./plugins/loader";
import { setMarketplace, type EvalMarketplace } from "./marketplace";
import { setOrganizations, type OrganizationsProvider } from "./organizations";
import { processScheduledJobs, runMaintenanceTasks } from "./scheduler";
import { log } from "./log";
import pkg from "pg";
const { Pool } = pkg;

const app = express();
const httpServer = createServer(app);
// Keep idle connections open longer than clients and proxies reuse them.
// Node's 5 s default closes a socket just as a client sends its next request
// on it — "socket hang up" / ECONNRESET (seen in the E2E suite, #201; the same
// race applies behind a reverse proxy such as Coolify's). headersTimeout must
// exceed keepAliveTimeout.
httpServer.keepAliveTimeout = 65_000;
httpServer.headersTimeout = 66_000;

// Security headers (CSP disabled — Vite injects inline scripts, shadcn/ui uses inline styles)
app.use(helmet({ contentSecurityPolicy: false }));
// Authenticate and parse the bounded raw envelope before the general JSON parser.
// It is not an API/session endpoint and never enters request-body logging.
coreRouting.register(app);

// Trust proxy when behind reverse proxy (Coolify, nginx, etc.)
if (process.env["NODE_ENV"] === "production") {
  app.set("trust proxy", 1);
}

const PgSession = connectPgSimple(session);
const sessionPool = new Pool({ connectionString: process.env.DATABASE_URL });

// Determine cookie security at runtime (bracket notation prevents esbuild inlining)
// COOKIE_SECURE: "true" = always secure, "false" = never secure, unset = auto (production only)
const cookieSecureEnv = process.env["COOKIE_SECURE"];
const isSecureCookie = cookieSecureEnv === "true" ? true
  : cookieSecureEnv === "false" ? false
  : process.env["NODE_ENV"] === "production";

const sessionSecret = process.env.SESSION_SECRET;
if (!sessionSecret && process.env["NODE_ENV"] === "production") {
  throw new Error("SESSION_SECRET environment variable is required in production");
}

app.use(
  session({
    store: new PgSession({
      pool: sessionPool,
      tableName: "user_sessions",
      createTableIfMissing: false, // Table created via Drizzle schema
    }),
    secret: sessionSecret || "vox-dev-secret-change-in-production",
    resave: false,
    saveUninitialized: false,
    cookie: {
      secure: isSecureCookie,
      httpOnly: true,
      sameSite: "lax",
      maxAge: 7 * 24 * 60 * 60 * 1000,
    },
  })
);


declare module "http" {
  interface IncomingMessage {
    rawBody: unknown;
  }
}

app.use("/api/eval-jobs/:id/browser", express.json({ limit: "16kb" }));
// A 2 MiB state can expand sixfold when embedded as a JSON string. Bound the
// transport before the general artifact API's larger parser gets a chance.
app.use(["/api/eval-agent/jobs/:id/account-session", "/api/brokers/account-session"], express.json({ limit: "13mb" }));
// Post-Eval worker routes: a body over its route's limit is refused (413)
// before the worker's token is checked.
registerVoiceWorkerBodyParsers(app);
app.use(
  express.json({
    limit: "50mb",
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  }),
);

app.use(express.urlencoded({ extended: false }));

// Rate limiting only applies in production
const isProduction = process.env["NODE_ENV"] === "production";

// Runtime kill-switch for local/dev containers. `isProduction` above is baked
// to a constant `true` at esbuild time (scripts/build.ts inlines NODE_ENV), so
// the compiled bundle can't tell a dev Docker container apart from prod — the
// container's NODE_ENV=development is dead. This var is a genuine RUNTIME read
// (esbuild only inlines NODE_ENV), and must be the literal "true" to disable.
// Prod never sets it → rate limiting stays on; only docker-compose (dev) opts out.
const rateLimitDisabled = process.env["RATE_LIMIT_DISABLED"] === "true";

// Paths exempt from rate limiting (lightweight read-only checks)
const rateLimitExempt = new Set(["/api/auth/status", "/api/plugins/oauth/providers"]);
const isSessionBrowserRequest = (req: Request) => !!req.session?.userId && /^\/api\/eval-jobs\/\d+\/browser(?:\/|$)/.test(req.path);

// Ten views use about 4,400 polls/minute; leave bounded headroom for input and control.
const browserLimiter = rateLimit({
  windowMs: 60_000, max: 6000, standardHeaders: true, legacyHeaders: false,
  keyGenerator: (req) => String(req.session!.userId),
  skip: (req) => rateLimitDisabled || !isProduction || !isSessionBrowserRequest(req),
  message: { error: "Browser request limit reached. Close the view and try again shortly." },
});

// Rate limiting for API routes
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 1000, // Limit each IP to 1000 requests per windowMs
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many requests, please try again later." },
  keyGenerator: clientIpKey, // the real caller behind Cloudflare (server/client-ip.ts)
  skip: (req) => rateLimitDisabled || !isProduction || !req.path.startsWith("/api") || rateLimitExempt.has(req.path) || isSessionBrowserRequest(req),
});

// Stricter rate limit for authentication endpoints
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many authentication attempts, please try again later." },
  keyGenerator: clientIpKey,
  skip: () => rateLimitDisabled || !isProduction,
});

app.use(apiLimiter);
app.use(browserLimiter);
app.use("/api/auth/login", authLimiter);
app.use("/api/auth/register", authLimiter);
app.use("/api/auth/activate", authLimiter);
// change-password verifies the current password via bcrypt — an online
// brute-force surface, so it belongs on the strict auth limiter, not the loose
// /api/* one.
app.use("/api/user/change-password", authLimiter);

// API key authentication middleware (checks Bearer token for vox_live_ prefix)
app.use(authenticateApiKey);

// Keyless requests to the public v1 API (metrics, providers…) are limited per
// IP; a request with an API key or a session isn't counted here. After
// authenticateApiKey, which is what tells them apart.
app.use("/api/v1", createKeylessLimiter({ enabled: !rateLimitDisabled && isProduction, perMinute: keylessPerMinute() }));

// Moved to server/log.ts (so the background workers can log without importing
// this entry point); re-exported here to keep the existing import path valid.
export { log };


app.use((req, res, next) => {
  const start = Date.now();
  const path = req.path;
  let capturedJsonResponse: Record<string, any> | undefined = undefined;

  const originalResJson = res.json;
  res.json = function (bodyJson, ...args) {
    capturedJsonResponse = bodyJson;
    return originalResJson.apply(res, [bodyJson, ...args]);
  };

  res.on("finish", () => {
    const duration = Date.now() - start;
    if (path.startsWith("/api") && !/^\/api\/eval-jobs\/\d+\/browser(?:\/|$)/.test(path)) {
      // Bodies only on failure, capped and without URL query strings (#208).
      log(requestLogLine(req.method, path, res.statusCode, duration, capturedJsonResponse));
    }
  });

  next();
});

(async () => {
  // storage is ready as soon as the module graph loads (importing `pool` above
  // pulls it in); start mmdb/Tor/ASN loaders before routes so early requests get a
  // (possibly still-loading) detection shell rather than a crash.
  startLocationServices();

  await registerRoutes(httpServer, app);
  registerVerificationRoutes(app);
  setupClashWebSocket(httpServer);
  setupBrowserAgentBridge(httpServer);

  // Load enabled plugins (routes mounted before the error handler + vite catch-all).
  // Any misconfiguration throws here — fail-before-listen (strict startup).
  // vox.identity: Core users and sessions, for plugins that sign people in (oauth).
  const plugins = await loadPlugins(app, pool, undefined, undefined, {
    "vox.identity": { version: "1.0.0", impl: identityService },
    "vox.users": { version: "1.0.0", impl: userDirectoryService },
    "vox.notification-data": { version: "1.0.0", impl: notificationDataService },
    "vox.verification": { version: "1.0.0", impl: verificationService },
    "vox.personal-entitlements": { version: "1.0.0", impl: personalEntitlementsService },
    "vox.encryption": { version: "1.0.0", impl: { encrypt: encryptValue, decrypt: decryptValue, configured: isEncryptionConfigured } },
  });
  setVerificationNotifications(plugins.services.optional<NotificationsService>("vox.notifications", "^1.0.0"));
  // Sign-in with GitHub/Google lives in the oauth plugin. Credentials without
  // the plugin would otherwise just make the buttons vanish, indistinguishable
  // from "not configured".
  const pluginIds = (process.env.VOX_PLUGINS ?? "").split(",").map((id) => id.trim());
  if ((process.env.GITHUB_CLIENT_ID || process.env.GOOGLE_CLIENT_ID) && !pluginIds.includes("oauth")) {
    console.warn(
      "[oauth] GitHub/Google credentials are set but the oauth plugin is not in VOX_PLUGINS — " +
        "sign-in with GitHub/Google is OFF. Add oauth to VOX_PLUGINS to enable it.",
    );
  }
  setMarketplace(plugins.services.optional<EvalMarketplace>("vox.eval-marketplace", "^1.0.0"));

  // Organizations: PLUGIN-OR-ABSENT (Release A flip). The `organizations`
  // plugin owns membership/org/org-secret data; there is no Core fallback
  // anymore — `CoreOrganizations` is deleted, deliberately: after the copy
  // migration the Core columns are frozen, so a fallback would answer
  // authorization questions from pre-cutover data (design §6). An instance
  // without the plugin in VOX_PLUGINS gets genuine absence: the org feature is
  // INERT (501s, scheduler skips, fences fail closed — server/organizations.ts
  // §7), never silently stale.
  setOrganizations(
    plugins.services.optional<OrganizationsProvider>("vox.organizations", "^1.0.0") ?? null,
  );

  // Graceful shutdown: stop workers and deactivate plugins in reverse order.
  // Guard against re-entrancy — two signals in quick succession must not run the
  // stop/deactivate sequence twice concurrently.
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await coreRouting.stop();
    await plugins.shutdown();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  // Every Core and plugin API route is registered above. Anything else under
  // /api is a 404 — not the web app's index.html with a 200, which the SPA
  // fallback below would otherwise send for any path and any method (#212).
  app.use("/api", (_req: Request, res: Response) => {
    res.status(404).json({ error: "Not found" });
  });

  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    const status = err.status || err.statusCode || 500;
    const message = err.message || "Internal Server Error";

    res.status(status).json({ message });
    console.error(err);
  });

  // importantly only setup vite in development and after
  // setting up all the other routes so the catch-all route
  // doesn't interfere with the other routes
  if (process.env.NODE_ENV === "production") {
    serveStatic(app);
  } else {
    const { setupVite } = await import("./vite");
    await setupVite(httpServer, app);
  }

  // ALWAYS serve the app on the port specified in the environment variable PORT
  // Other ports are firewalled. Default to 5000 if not specified.
  // this serves both the API and the client.
  // It is the only port that is not firewalled.
  const port = parseInt(process.env.PORT || "5000", 10);
  httpServer.listen(
    {
      port,
      host: "0.0.0.0",
      reusePort: true,
    },
    () => {
      log(`serving on port ${port}`);
      coreRouting.start();

      // Start background worker for stale job detection and agent status
      startBackgroundWorker();

    },
  );
})();

// Background worker for eval agent system maintenance. The ticks themselves
// live in server/scheduler.ts; this is only the wiring.
function startBackgroundWorker() {
  const CHECK_INTERVAL_MS = 60 * 1000; // Run every minute

  // Run immediately on startup, then every minute
  runMaintenanceTasks();
  void runAccountSessionRetention();
  processScheduledJobs();
  setInterval(runMaintenanceTasks, CHECK_INTERVAL_MS);
  setInterval(() => { void runAccountSessionRetention(); }, CHECK_INTERVAL_MS);
  setInterval(processScheduledJobs, CHECK_INTERVAL_MS);

  log("Background worker started (stale job detection + job scheduler)", "worker");
}
