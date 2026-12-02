import { Hono } from "hono";
import type { Context } from "hono";
import { cors } from "hono/cors";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { Grant, TokenVault } from "@inboxlink/core";
import { createPkcePair, newId, randomToken } from "@inboxlink/core";
import { GmailAdapter, GmailApiError, gmailRequiresReconnect } from "@inboxlink/adapters-gmail";
import {
  ImapAdapter,
  ImapAuthError,
  ImapCredentialsError,
  ImapUnavailableError,
} from "@inboxlink/adapters-imap";
import { MicrosoftAdapter, MicrosoftApiError } from "@inboxlink/adapters-microsoft";
import {
  connectErrorStatus,
  renderConnectErrorPage,
  renderConnectPage,
  INBOXLINK_WEBSITE_URL,
  renderLandingPage,
  renderPrivacyPage,
  renderTermsPage,
} from "@inboxlink/connect-ui";
import { buildTenantSecrets, parseBearerToken, resolveTenantId } from "../auth.js";
import {
  buildCorsOriginAllowlist,
  toPublicGrant,
  toTenantGrant,
  validateExternalUserId,
  validateRedirectUri,
} from "../grants-public.js";
import {
  createPassthroughRateLimiter,
  createRateLimiter,
  type RateLimiter,
} from "../rate-limit.js";
import type { GrantStore } from "../store.js";
import type { QueueHandle } from "../queue/sync-queue.js";
import { SCHEMA_SQL } from "../db/schema.js";
import { messageCutoff, positiveTtlDays } from "../message-rules.js";
import { parseMessageListFilters } from "../message-filters.js";
import { getAccessTokenCache } from "../access-token-cache.js";
import {
  connectGrant,
  connectPolicyFor,
  retireNamedGrant,
  VaultSealError,
  type ConnectGrantOutcome,
  type ConnectPolicy,
} from "../connect-grant.js";
import { inactiveGrantError } from "../grants-replace.js";
import { markNeedsReauth, openGrantAccessToken, reusedSince } from "../gmail-access.js";
import { applyGmailPushNotification, parsePubSubPushBody } from "../sync/gmail-push.js";
import { renewAllGmailWatches, startOrRenewGmailWatch } from "../sync/gmail-watch.js";
import { drainSyncJobs } from "../queue/sync-queue.js";
import { NEEDS_REAUTH_GUIDANCE, isHealthPath, log } from "../log.js";
import { probeHealth, renderStatusPage } from "../public/index.js";
import { verifyPubSubOidc, type PushOidcConfig } from "../push-oidc.js";
import {
  WebhookLimitError,
  parseEventTypes,
  type WebhookRegistry,
} from "../webhooks/endpoints.js";
import {
  emitWebhookSafe,
  type WebhookBus,
} from "../webhooks/deliver.js";
import { createHash, timingSafeEqual } from "node:crypto";

export type AppEnv = {
  Variables: {
    tenantId: string;
  };
};

export type CreateAppOptions = {
  store: GrantStore;
  vault: TokenVault & {
    getCiphertext(grantId: string): Uint8Array | undefined | Promise<Uint8Array | undefined>;
  };
  gmail: GmailAdapter;
  /** Optional; defaults to a real imapflow-backed adapter when omitted. */
  imap?: ImapAdapter;
  /** Optional Microsoft Graph adapter (parked until Gmail is complete). */
  microsoft?: MicrosoftAdapter;
  publicBaseUrl: string;
  /** Bearer secret for the default tenant (backward compatible). */
  apiSecret: string;
  /** Optional tenantId → secret map for multi-host deployments. */
  tenantSecrets?: Record<string, string>;
  /** Tenant bound to `apiSecret` when not listed in `tenantSecrets`. */
  tenantId?: string;
  mode: "single" | "multi";
  gmailScopes: string[];
  /** Used when `microsoft` is set. */
  microsoftScopes?: string[];
  /** Registered Google redirect. Defaults to `{publicBaseUrl}/v1/oauth/gmail/callback`. */
  oauthRedirectUri?: string;
  /** Registered Microsoft redirect. Defaults to `{publicBaseUrl}/v1/oauth/microsoft/callback`. */
  microsoftOauthRedirectUri?: string;
  /** `postgres` when DATABASE_URL is set; otherwise process memory. */
  storeKind?: "memory" | "postgres";
  queue: QueueHandle | null;
  /**
   * Soft abuse guard for Connect + host APIs (single and multi).
   * Pass `null` to disable (tests). Omit to use the default in-process limiter.
   */
  rateLimiter?: RateLimiter | null;
  /**
   * Host Connect `redirectUri` origins allowlist (`null` / omit = permissive).
   * When set, session create rejects redirect URIs whose origin is not listed.
   * Also drives browser CORS (never `*`) together with `publicBaseUrl`.
   */
  allowedRedirectOrigins?: string[] | null;
  /**
   * Outbound host webhook bus (Wave C). Omit / null = no delivery.
   * Failures must never fail Connect or sync HTTP responses.
   */
  webhooks?: WebhookBus | null;
  /** Full Pub/Sub topic for Gmail users.watch (`GMAIL_PUBSUB_TOPIC`). */
  gmailPubsubTopic?: string;
  /** Shared secret for Pub/Sub push verification (`GMAIL_PUSH_SECRET`). */
  gmailPushSecret?: string;
  /** Bearer for internal cron routes (`CRON_SECRET`). */
  cronSecret?: string;
  /**
   * Days the synced store keeps a message (`INBOXLINK_MESSAGE_TTL_DAYS`, default 30).
   * Older rows go at each grant's sync and at the daily drain-sync-jobs cron.
   */
  messageTtlDays?: number;
  /** Test clock (ms) for the time limit. */
  now?: () => number;
  /** OIDC audience + service-account email for signed Pub/Sub push requests. */
  gmailPushOidc?: PushOidcConfig | null;
  /** Per-tenant webhook destinations (`/v1/webhooks`). Omit/null = routes return 501. */
  webhookRegistry?: WebhookRegistry | null;
  /**
   * Per-tenant Connect rule (`INBOXLINK_CONNECT_POLICY`). A tenant not listed
   * keeps `replace`. See `connect-grant.ts`.
   */
  connectPolicies?: Record<string, ConnectPolicy>;
};

export function createApp(opts: CreateAppOptions) {
  const app = new Hono<AppEnv>();
  const imap = opts.imap ?? new ImapAdapter();
  const tenantSecrets =
    opts.tenantSecrets && Object.keys(opts.tenantSecrets).length > 0
      ? opts.tenantSecrets
      : buildTenantSecrets({
          apiSecret: opts.apiSecret,
          tenantId: opts.tenantId,
        });
  const rateLimiter =
    opts.rateLimiter === null
      ? createPassthroughRateLimiter()
      : (opts.rateLimiter ??
        createRateLimiter({ windowMs: 60_000, maxRequests: 120 }));

  const corsOrigins = buildCorsOriginAllowlist(
    opts.allowedRedirectOrigins ?? null,
    opts.publicBaseUrl,
  );
  app.use(
    "*",
    cors({
      origin: corsOrigins.length > 0 ? corsOrigins : [],
    }),
  );
  app.use("*", async (c, next) => {
    const started = Date.now();
    await next();
    const path = c.req.path;
    const status = c.res.status;
    const contentType = c.res.headers.get("content-type") ?? "";
    if (contentType.includes("text/html")) {
      applyHtmlSecurityHeaders(c.res.headers);
    }
    if (isHealthPath(path) && status < 400) return;
    log.info("http_request", {
      method: c.req.method,
      path,
      status,
      durationMs: Date.now() - started,
      store: opts.storeKind ?? "memory",
    });
  });

  // `/` is what the production URL opens. `/health/` is the same check with a trailing slash.
  // `/status` is a human HTML view of the same probe — JSON on `/health` stays canonical.
  const runHealth = () =>
    probeHealth({
      store: opts.store,
      mode: opts.mode,
      storeKind: opts.storeKind,
      queue: opts.queue,
    });

  const healthJson = async (c: Context<AppEnv>) => {
    const result = await runHealth();
    if (!result.body.ok) {
      log.error("health_database_unavailable", { store: result.body.store });
    }
    return c.json(result.body, result.status);
  };

  const healthHtml = async (c: Context<AppEnv>) => {
    const result = await runHealth();
    if (!result.body.ok) {
      log.error("health_database_unavailable", { store: result.body.store });
    }
    return c.html(
      renderStatusPage({ health: result.body, healthJsonHref: "/health" }),
      result.status,
    );
  };

  app.get("/", healthJson);
  app.get("/health", healthJson);
  app.get("/health/", healthJson);
  app.get("/status", healthHtml);
  app.get("/status/", healthHtml);

  /** The API domain's own home page; it links to the website. */
  app.get("/home", (c) => c.html(renderLandingPage()));
  app.get("/home/", (c) => c.html(renderLandingPage()));
  // The docs moved to the website (apps/site); old links keep working.
  // 302 rather than 301 so browsers do not cache it while the site may still change domain.
  for (const path of ["/docs", "/docs/"]) app.get(path, (c) => c.redirect(`${INBOXLINK_WEBSITE_URL}/quick-start/`, 302));
  app.get("/privacy", (c) => c.html(renderPrivacyPage()));
  app.get("/terms", (c) => c.html(renderTermsPage()));

  app.use("/v1/*", async (c, next) => {
    // OAuth browser callback must remain public (state-bound).
    if (c.req.path.startsWith("/v1/oauth/")) {
      return next();
    }
    // Pub/Sub push + cron use their own secrets (not tenant Bearer).
    if (
      c.req.path.startsWith("/v1/internal/gmail/push") ||
      c.req.path.startsWith("/v1/internal/cron/")
    ) {
      return next();
    }
    if (c.req.path.startsWith("/v1/connect/")) {
      const limited = rateLimiter.check(`connect:${clientKey(c)}`);
      if (!limited.ok) {
        return c.json({ error: "rate_limited" }, 429, {
          "retry-after": String(limited.retryAfterSec),
        });
      }
      return next();
    }
    if (opts.mode === "single") {
      const limited = rateLimiter.check(`single:${clientKey(c)}`);
      if (!limited.ok) {
        return c.json({ error: "rate_limited" }, 429, {
          "retry-after": String(limited.retryAfterSec),
        });
      }
      c.set("tenantId", opts.tenantId?.trim() || "default");
      return next();
    }

    const token = parseBearerToken(c.req.header("authorization"));
    if (!token) {
      return c.json({ error: "unauthorized" }, 401);
    }
    const tenantId = resolveTenantId(token, tenantSecrets);
    if (!tenantId) {
      return c.json({ error: "unauthorized" }, 401);
    }
    const limited = rateLimiter.check(`tenant:${tenantId}`);
    if (!limited.ok) {
      return c.json({ error: "rate_limited" }, 429, {
        "retry-after": String(limited.retryAfterSec),
      });
    }
    c.set("tenantId", tenantId);
    return next();
  });

  /**
   * Schema dump for operators. Behind the same `/v1/*` auth as host APIs —
   * Bearer required in `multi` (Production) so `token_vault` / session DDL
   * is not world-readable.
   */
  app.get("/v1/schema.sql", (c) =>
    c.text(SCHEMA_SQL, 200, { "content-type": "application/sql; charset=utf-8" }),
  );

  app.post("/v1/link/sessions", async (c) => {
    const body = (await c.req.json()) as {
      externalUserId?: string;
      redirectUri?: string;
      products?: string[];
      replacesGrantId?: string;
    };
    const externalUserId = validateExternalUserId(body.externalUserId);
    const redirectUri = validateRedirectUri(
      body.redirectUri,
      opts.allowedRedirectOrigins ?? null,
    );
    if (!externalUserId || !redirectUri) {
      const basicOk = Boolean(
        body.redirectUri && validateRedirectUri(body.redirectUri, null),
      );
      if (externalUserId && basicOk && opts.allowedRedirectOrigins?.length) {
        return c.json(
          {
            error: "redirectUri_not_allowed",
            detail:
              "redirectUri origin is not in ALLOWED_REDIRECT_ORIGINS. Use an allowlisted http(s) origin, or leave ALLOWED_REDIRECT_ORIGINS unset for permissive single-tenant demos.",
          },
          400,
        );
      }
      return c.json({ error: "externalUserId and redirectUri are required" }, 400);
    }
    const tenantId = c.get("tenantId");
    let replacesGrantId: string | undefined;
    if (body.replacesGrantId !== undefined && body.replacesGrantId !== null) {
      // Only the host user's own grant can be named, in this tenant.
      const named =
        typeof body.replacesGrantId === "string" && body.replacesGrantId.length <= 128
          ? await opts.store.getGrant(body.replacesGrantId)
          : undefined;
      if (
        !named ||
        named.tenantId !== tenantId ||
        named.externalUserId !== externalUserId ||
        named.status === "revoked"
      ) {
        return c.json({ error: "invalid_replaces_grant" }, 400);
      }
      replacesGrantId = named.id;
    }
    const session = await opts.store.createSession({
      tenantId,
      externalUserId,
      redirectUri,
      products: body.products ?? ["messages"],
      ...(replacesGrantId ? { replacesGrantId } : {}),
    });
    const connectUrl = new URL(
      `/v1/connect/${encodeURIComponent(session.linkToken)}`,
      opts.publicBaseUrl,
    ).toString();
    return c.json({
      sessionId: session.id,
      linkToken: session.linkToken,
      connectUrl,
      expiresAt: session.expiresAt,
    });
  });

  app.get("/v1/link/sessions/:id", async (c) => {
    const tenantId = c.get("tenantId");
    const session = await opts.store.getSession(c.req.param("id"));
    if (!session || session.tenantId !== tenantId) return c.json({ error: "not_found" }, 404);
    return c.json({
      id: session.id,
      status: session.status,
      expiresAt: session.expiresAt,
      grantId: session.grantId,
    });
  });

  /** Connect UI — hosted Link page that starts Gmail OAuth. IMAP uses POST /imap. */
  app.get("/v1/connect/:linkToken", async (c) => {
    const session = await opts.store.getSessionByToken(c.req.param("linkToken"));
    if (!session) {
      return c.html(
        renderConnectErrorPage({ kind: "invalid" }),
        connectErrorStatus("invalid"),
      );
    }
    if (isExpired(session.expiresAt) || session.status === "expired") {
      return c.html(
        renderConnectErrorPage({ kind: "expired" }),
        connectErrorStatus("expired"),
      );
    }
    if (session.status !== "pending") {
      const kind = session.status === "completed" ? "session_completed" : "session_other";
      return c.html(
        renderConnectErrorPage({
          kind,
          sessionStatus: session.status,
        }),
        connectErrorStatus(kind),
      );
    }
    // A second visit (reload, a second tab, a link opened twice) must not cancel a Google sign-in
    // already in progress: keep the pending session's state and verifier until the callback
    // consumes them or the session expires.
    let state: string;
    let codeChallenge: string;
    if (session.oauthState && session.codeVerifier) {
      state = session.oauthState;
      codeChallenge = createHash("sha256").update(session.codeVerifier, "ascii").digest("base64url");
      log.info("connect_page_revisit", { sessionId: session.id });
    } else {
      state = randomToken(16);
      const pkce = createPkcePair();
      codeChallenge = pkce.codeChallenge;
      session.oauthState = state;
      session.codeVerifier = pkce.codeVerifier;
      await opts.store.saveSession(session);
    }
    rememberConnectReturn(c, opts, session.redirectUri, session.expiresAt);
    const redirectUri = oauthRedirectUri(opts);
    const authUrl = opts.gmail.buildAuthorizationUrl({
      state,
      redirectUri,
      scopes: opts.gmailScopes,
      codeChallenge,
    });
    const microsoftAuthUrl =
      opts.microsoft && (opts.microsoftScopes?.length ?? 0) > 0
        ? opts.microsoft.buildAuthorizationUrl({
            state,
            redirectUri: microsoftOauthRedirectUri(opts),
            scopes: opts.microsoftScopes!,
            codeChallenge,
          })
        : undefined;
    return c.html(
      renderConnectPage({
        authUrl,
        expiresAt: session.expiresAt,
        microsoftAuthUrl,
      }),
    );
  });

  /** IMAP connect — verifies login, seals credentials, completes the link session. */
  app.post("/v1/connect/:linkToken/imap", async (c) => {
    const session = await opts.store.getSessionByToken(c.req.param("linkToken"));
    if (!session || isExpired(session.expiresAt)) {
      return c.html("<h1>Invalid or expired link</h1>", 404);
    }
    if (session.status !== "pending") {
      return c.html(`<h1>Session ${session.status}</h1>`, 400);
    }

    const contentType = c.req.header("content-type") ?? "";
    let body: unknown;
    try {
      if (contentType.includes("application/json")) {
        body = await c.req.json();
      } else {
        const form = await c.req.parseBody();
        body = {
          host: form.host,
          port: form.port,
          secure: form.secure === "true" || form.secure === "on" ? true : form.secure === "false" ? false : undefined,
          user: form.user,
          password: form.password,
        };
      }
    } catch {
      return c.html("<h1>Invalid IMAP form</h1>", 400);
    }

    let prepared: ReturnType<ImapAdapter["prepareSecret"]>;
    try {
      prepared = imap.prepareSecret(body);
    } catch (err) {
      if (err instanceof ImapCredentialsError) {
        return c.html(`<h1>Invalid IMAP credentials</h1><p>${escapeHtml(err.message)}</p>`, 400);
      }
      return c.html("<h1>Invalid IMAP credentials</h1>", 400);
    }

    let email: string;
    try {
      email = (await imap.verifyConnection(prepared.credentials)).email;
    } catch (err) {
      if (err instanceof ImapAuthError) {
        return c.html(
          "<h1>IMAP login failed</h1><p>Check the host, username, and password or app-password.</p>",
          401,
        );
      }
      return c.html(
        "<h1>IMAP unavailable</h1><p>Could not reach the mailbox. Check host, port, and TLS.</p>",
        502,
      );
    }

    const grantId = newId("grant");
    const now = new Date().toISOString();
    const grant: Grant = {
      id: grantId,
      tenantId: session.tenantId,
      externalUserId: session.externalUserId,
      provider: "imap",
      email,
      status: "active",
      scopes: ["imap.read"],
      createdAt: now,
      updatedAt: now,
    };
    await opts.store.putGrant(grant);
    try {
      await opts.vault.seal(prepared.secret, {
        grantId,
        tenantId: session.tenantId,
      });
    } catch {
      await opts.store.deleteGrant(grantId, session.tenantId);
      return c.html(
        "<h1>Could not store IMAP credentials</h1><p>Set INBOXLINK_MASTER_KEY to at least 16 characters, redeploy, and start Connect again.</p>",
        500,
      );
    }

    // The grant the host said this Connect replaces (the person chose
    // "replace"). IMAP has no confirmed address to reuse on, so it never reuses.
    if (session.replacesGrantId) {
      const retired = await retireNamedGrant({
        store: opts.store,
        vault: opts.vault,
        tenantId: session.tenantId,
        externalUserId: session.externalUserId,
        replacesGrantId: session.replacesGrantId,
        replacedBy: grantId,
      });
      await emitRevokedWebhooks(opts.webhooks, { grant, reused: false, retired });
    }

    session.oauthState = undefined;
    const publicToken = randomToken(24);
    session.status = "completed";
    session.grantId = grantId;
    session.publicToken = publicToken;
    await opts.store.saveSession(session);

    if (opts.queue) {
      await opts.queue.enqueue({
        grantId,
        tenantId: session.tenantId,
        kind: "bootstrap",
      });
    }

    const redirect = new URL(session.redirectUri);
    redirect.searchParams.set("public_token", publicToken);
    redirect.searchParams.set("link_token", session.linkToken);
    return c.redirect(redirect.toString(), 302);
  });

  app.get("/v1/oauth/gmail/callback", async (c) => finishOAuthCallback(c, opts, "gmail"));

  app.get("/v1/oauth/microsoft/callback", async (c) => {
    if (!opts.microsoft) return c.html(renderConnectErrorPage({ kind: "invalid" }), 404);
    return finishOAuthCallback(c, opts, "microsoft");
  });

  async function finishOAuthCallback(
    c: Context<AppEnv>,
    appOpts: CreateAppOptions,
    provider: "gmail" | "microsoft",
  ) {
    const code = c.req.query("code");
    const state = c.req.query("state");
    const error = c.req.query("error");
    if (error) {
      log.warn("oauth_callback_failed", { reason: error, store: appOpts.storeKind ?? "memory" });
      return c.html(
        renderConnectErrorPage({ kind: "oauth_denied", providerError: error }),
        connectErrorStatus("oauth_denied"),
      );
    }
    if (!code || !state) {
      log.warn("oauth_callback_failed", { reason: "missing_code_or_state" });
      return c.html(
        renderConnectErrorPage({ kind: "oauth_missing" }),
        connectErrorStatus("oauth_missing"),
      );
    }
    const session = await appOpts.store.consumeOAuthState(state);
    if (!session) {
      const restartUrl = await connectRestartUrl(c, appOpts, state);
      log.warn("oauth_callback_failed", {
        reason: "unknown_oauth_state",
        store: appOpts.storeKind ?? "memory",
        restart: restartUrl ? "offered" : "none",
      });
      return c.html(
        renderConnectErrorPage({ kind: "oauth_unknown_state", restartUrl }),
        connectErrorStatus("oauth_unknown_state"),
      );
    }
    const redirectUri =
      provider === "gmail" ? oauthRedirectUri(appOpts) : microsoftOauthRedirectUri(appOpts);
    const scopes =
      provider === "gmail" ? appOpts.gmailScopes : (appOpts.microsoftScopes ?? []);
    let tokens;
    try {
      tokens =
        provider === "gmail"
          ? await appOpts.gmail.exchangeAuthorizationCode({
              code,
              redirectUri,
              codeVerifier: session.codeVerifier,
            })
          : await appOpts.microsoft!.exchangeAuthorizationCode({
              code,
              redirectUri,
              codeVerifier: session.codeVerifier,
            });
    } catch (err) {
      const reason = oauthErrorCode(err);
      log.warn("oauth_callback_failed", { reason, store: appOpts.storeKind ?? "memory" });
      return c.html(
        renderConnectErrorPage({
          kind: "oauth_exchange",
          detail: oauthExchangeHint(provider, reason, redirectUri),
        }),
        connectErrorStatus("oauth_exchange"),
      );
    }
    const refreshToken = tokens.refreshToken;
    if (!refreshToken) {
      log.warn("oauth_callback_failed", {
        reason: "missing_refresh_token",
        store: appOpts.storeKind ?? "memory",
      });
      return c.html(
        renderConnectErrorPage({ kind: "oauth_missing_refresh" }),
        connectErrorStatus("oauth_missing_refresh"),
      );
    }
    const policy = connectPolicyFor(appOpts.connectPolicies, session.tenantId);
    // Reuse keys on the mailbox address Gmail itself reports for this token,
    // not on the id-token address. Unavailable: a new grant is made (as `replace`).
    let verifiedAddress: string | undefined;
    if (policy === "reuse" && provider === "gmail") {
      try {
        verifiedAddress = (await appOpts.gmail.getProfile(tokens.accessToken)).emailAddress;
      } catch (err) {
        log.warn("connect_profile_failed", {
          tenantId: session.tenantId,
          gmailStatus: err instanceof GmailApiError ? err.status : undefined,
        });
      }
    }
    let outcome: ConnectGrantOutcome;
    try {
      outcome = await connectGrant({
        store: appOpts.store,
        vault: appOpts.vault,
        policy,
        tenantId: session.tenantId,
        externalUserId: session.externalUserId,
        provider,
        email: tokens.email,
        ...(verifiedAddress ? { verifiedAddress } : {}),
        fallbackEmail: provider === "gmail" ? "unknown@gmail.com" : "unknown@outlook.com",
        refreshToken,
        scopes: tokens.scopes.length ? tokens.scopes : [...scopes],
        replacesGrantId: session.replacesGrantId,
        createdAt: nextGrantCreatedAt,
        newGrantId: () => newId("grant"),
      });
    } catch (err) {
      if (!(err instanceof VaultSealError)) throw err;
      log.error("oauth_vault_seal_failed", { grantId: err.grantId, tenantId: session.tenantId });
      return c.html(
        renderConnectErrorPage({ kind: "vault_failed" }),
        connectErrorStatus("vault_failed"),
      );
    }
    const { grant } = outcome;
    const grantId = grant.id;
    session.oauthState = undefined;
    session.codeVerifier = undefined;
    const publicToken = randomToken(24);
    session.status = "completed";
    session.grantId = grantId;
    session.publicToken = publicToken;
    await appOpts.store.saveSession(session);
    log.info("oauth_callback_ok", {
      grantId,
      tenantId: session.tenantId,
      provider,
      reused: outcome.reused,
      store: appOpts.storeKind ?? "memory",
    });

    await emitWebhookSafe(appOpts.webhooks, "grant.connected", {
      grantId,
      tenantId: session.tenantId,
      externalUserId: session.externalUserId,
      provider,
      email: grant.email,
      reused: outcome.reused,
    });
    await emitRevokedWebhooks(appOpts.webhooks, outcome);

    if (provider === "gmail") {
      await startOrRenewGmailWatch({
        store: appOpts.store,
        vault: appOpts.vault,
        gmail: appOpts.gmail,
        grant,
        topicName: appOpts.gmailPubsubTopic,
      });
    }

    // Enqueue a sync job (drained by cron / deferred invoke). A reused grant
    // keeps its cache and history watermark, so it only catches up.
    if (appOpts.queue) {
      const { jobId } = await appOpts.queue.enqueue({
        grantId,
        tenantId: session.tenantId,
        kind: outcome.reused ? "incremental" : "bootstrap",
        forceBootstrap: !outcome.reused,
      });
      void drainSyncJobs({
        store: appOpts.store,
        vault: appOpts.vault,
        gmail: appOpts.gmail,
        webhooks: appOpts.webhooks,
        limit: 1,
        messageTtlDays: appOpts.messageTtlDays,
        now: appOpts.now,
      }).catch((err) => {
        log.warn("sync_drain_after_connect_failed", {
          jobId,
          error: err instanceof Error ? err.message : "unknown",
        });
      });
    }

    deleteCookie(c, CONNECT_RETURN_COOKIE, { path: CONNECT_RETURN_COOKIE_PATH });
    const redirect = new URL(session.redirectUri);
    redirect.searchParams.set("public_token", publicToken);
    redirect.searchParams.set("link_token", session.linkToken);
    return c.redirect(redirect.toString(), 302);
  }

  /** Register a webhook destination for the calling tenant. The secret is returned once. */
  app.post("/v1/webhooks", async (c) => {
    const registry = opts.webhookRegistry;
    if (!registry) return c.json({ error: "webhooks_unavailable" }, 501);
    let body: { url?: unknown; events?: unknown };
    try {
      body = (await c.req.json()) as typeof body;
    } catch {
      return c.json({ error: "invalid_json" }, 400);
    }
    const url = registry.validateUrl(body.url);
    if (!url) {
      return c.json(
        { error: "invalid_url", detail: "Use a public https URL without credentials." },
        400,
      );
    }
    const events = parseEventTypes(body.events);
    if (!events) return c.json({ error: "invalid_events" }, 400);
    try {
      const { endpoint, secret } = await registry.create({
        tenantId: c.get("tenantId"),
        url,
        events,
      });
      return c.json({ ...endpoint, secret }, 201);
    } catch (err) {
      if (err instanceof WebhookLimitError) return c.json({ error: "webhook_limit_reached" }, 409);
      throw err;
    }
  });

  app.get("/v1/webhooks", async (c) => {
    const registry = opts.webhookRegistry;
    if (!registry) return c.json({ error: "webhooks_unavailable" }, 501);
    return c.json({ webhooks: await registry.list(c.get("tenantId")) });
  });

  app.delete("/v1/webhooks/:id", async (c) => {
    const registry = opts.webhookRegistry;
    if (!registry) return c.json({ error: "webhooks_unavailable" }, 501);
    const removed = await registry.delete(c.req.param("id"), c.get("tenantId"));
    return removed ? c.body(null, 204) : c.json({ error: "not_found" }, 404);
  });

  app.post("/v1/grants/exchange", async (c) => {
    const body = (await c.req.json()) as { publicToken?: string };
    if (!body.publicToken) return c.json({ error: "publicToken required" }, 400);
    const tenantId = c.get("tenantId");
    const grantId = await opts.store.consumePublicToken(body.publicToken, tenantId);
    if (!grantId) return c.json({ error: "invalid_public_token" }, 400);
    const grant = await opts.store.getGrant(grantId);
    if (!grant || grant.tenantId !== tenantId) {
      return c.json({ error: "invalid_public_token" }, 400);
    }
    return c.json({ grantId });
  });

  app.get("/v1/grants", async (c) => {
    if (c.req.query("all") === "true") {
      // Every grant of the calling tenant, for hosts that reconcile their own
      // users (ownerless grants). Ids and status only: no address, no token.
      const limit = parseTenantListLimit(c.req.query("limit"));
      if (limit === null) return c.json({ error: "invalid_limit" }, 400);
      const after = decodeTenantCursor(c.req.query("cursor"));
      if (after === null) return c.json({ error: "invalid_cursor" }, 400);
      const page = await opts.store.listTenantGrantsPage(c.get("tenantId"), {
        limit,
        ...(after ? { after } : {}),
      });
      const last = page.grants.at(-1);
      return c.json({
        grants: page.grants.map(toTenantGrant),
        ...(page.hasMore && last ? { nextCursor: encodeTenantCursor(last) } : {}),
      });
    }
    const externalUserId = validateExternalUserId(c.req.query("externalUserId"));
    if (!externalUserId) return c.json({ error: "externalUserId required" }, 400);
    const tenantId = c.get("tenantId");
    const grants = await opts.store.listGrants(tenantId, externalUserId);
    return c.json({ grants: grants.map(toPublicGrant) });
  });

  app.delete("/v1/grants/:grantId", async (c) => {
    const grantId = c.req.param("grantId");
    const tenantId = c.get("tenantId");
    const grant = await opts.store.getGrant(grantId);
    if (!grant || grant.tenantId !== tenantId) return c.json({ error: "not_found" }, 404);
    // A host deleting its user's grant must not delete a grant that has since
    // moved to another of its users (same mailbox reconnected, `reuse`).
    const notOwner = ownerMismatch(c, grant);
    if (notOwner) return notOwner;
    // The grant row goes last: if any step fails, the host's retry still finds
    // the grant and redoes every step (each one is idempotent) instead of
    // answering 404 and leaving the cached messages behind (#88).
    await opts.vault.destroy(grantId);
    getAccessTokenCache().invalidate(grantId);
    await opts.store.deleteMessages(grantId);
    await opts.store.deleteGrant(grantId, tenantId);
    return c.body(null, 204);
  });

  app.get("/v1/grants/:grantId/messages", async (c) => {
    const grantId = c.req.param("grantId");
    const tenantId = c.get("tenantId");
    const grant = await opts.store.getGrant(grantId);
    if (!grant || grant.tenantId !== tenantId) return c.json({ error: "not_found" }, 404);
    const notOwner = ownerMismatch(c, grant);
    if (notOwner) return notOwner;

    const limit = parseLimit(c.req.query("limit"));
    if (limit === null) return c.json({ error: "invalid_limit" }, 400);
    const cursor = c.req.query("cursor")?.trim() || undefined;
    if (cursor && cursor.length > 512) return c.json({ error: "invalid_cursor" }, 400);

    if (grant.provider === "imap") {
      if (grant.status !== "active") return c.json({ error: inactiveGrantError(grant) }, 409);
      return listImapMessages(c, opts, imap, grant, limit, cursor);
    }

    if (grant.provider === "microsoft") {
      if (grant.status !== "active") return c.json({ error: inactiveGrantError(grant) }, 409);
      if (!opts.microsoft) return c.json({ error: "unsupported_provider" }, 400);
      if (cursor && cursor.length > 2048) return c.json({ error: "invalid_cursor" }, 400);
      return listMicrosoftMessages(c, opts, opts.microsoft, grant, limit, cursor);
    }

    const ready = await readyGmailGrant(opts, grantId, tenantId);
    if (!ready.ok) return c.json({ error: ready.error }, ready.status);

    const sourceRaw = (c.req.query("source") ?? "store").trim().toLowerCase();
    if (sourceRaw !== "store" && sourceRaw !== "live") {
      return c.json({ error: "invalid_source" }, 400);
    }
    const source = sourceRaw as "store" | "live";

    if (source === "store") {
      const offset = parseStoreOffset(cursor);
      if (offset === null) return c.json({ error: "invalid_cursor" }, 400);

      // Newest first, paged in the store (reads at most limit + 1 rows, not the whole cache).
      const page = await opts.store.listMessagesPage(grantId, { offset, limit });
      const nextOffset = offset + page.messages.length;
      const nextCursor = page.hasMore ? String(nextOffset) : undefined;
      const syncCursor = await opts.store.getSyncCursor(grantId);
      return c.json({
        messages: page.messages,
        nextCursor,
        source: "store",
        syncedAt: syncCursor?.updatedAt,
        historyId: syncCursor?.value,
      });
    }

    const parsedFilters = parseMessageListFilters({
      q: c.req.query("q") ?? undefined,
      from: c.req.query("from") ?? undefined,
      to: c.req.query("to") ?? undefined,
      subject: c.req.query("subject") ?? undefined,
      labels: c.req.queries("label") ?? [],
      includeSpamTrash: c.req.query("includeSpamTrash") ?? undefined,
    });
    if (!parsedFilters.ok) return c.json({ error: parsedFilters.error }, 400);

    const access = await openGmailAccess(opts, ready.grant);
    if (!access.ok) return c.json(accessBody(access), access.status);

    try {
      const page = await opts.gmail.listMessages({
        accessToken: access.accessToken,
        grantId,
        maxResults: limit,
        pageToken: cursor,
        q: parsedFilters.filters.q,
        labelIds: parsedFilters.filters.labelIds,
        includeSpamTrash: parsedFilters.filters.includeSpamTrash,
        bulkHeaders: true,
      });
      return c.json({
        messages: page.messages,
        nextCursor: page.nextCursor,
        source: "live",
      });
    } catch (err) {
      return gmailReadError(opts, ready.grant, err);
    }
  });

  app.get("/v1/grants/:grantId/messages/:messageId", async (c) => {
    const grantId = c.req.param("grantId");
    const tenantId = c.get("tenantId");
    const providerMessageId = resolveProviderMessageId(c.req.param("messageId"));
    if (!providerMessageId) return c.json({ error: "invalid_message_id" }, 400);

    const ready = await readyGmailGrant(opts, grantId, tenantId);
    if (!ready.ok) return c.json({ error: ready.error }, ready.status);
    const notOwner = ownerMismatch(c, ready.grant);
    if (notOwner) return notOwner;

    const access = await openGmailAccess(opts, ready.grant);
    if (!access.ok) return c.json(accessBody(access), access.status);

    try {
      const message = await opts.gmail.getMessage({
        accessToken: access.accessToken,
        grantId,
        messageId: providerMessageId,
      });
      if (!message) return c.json({ error: "not_found" }, 404);
      return c.json({ message });
    } catch (err) {
      if (err instanceof GmailApiError && err.status === 404) {
        return c.json({ error: "not_found" }, 404);
      }
      return gmailReadError(opts, ready.grant, err);
    }
  });

  app.post("/v1/grants/:grantId/sync", async (c) => {
    const grantId = c.req.param("grantId");
    const tenantId = c.get("tenantId");
    const grant = await opts.store.getGrant(grantId);
    if (!grant || grant.tenantId !== tenantId) return c.json({ error: "not_found" }, 404);
    const notOwner = ownerMismatch(c, grant);
    if (notOwner) return notOwner;
    if (grant.provider !== "gmail") return c.json({ error: "unsupported_provider" }, 400);
    if (grant.status !== "active") return c.json({ error: inactiveGrantError(grant) }, 409);

    let forceBootstrap = false;
    const contentType = c.req.header("content-type") ?? "";
    if (contentType.includes("application/json")) {
      try {
        const body = (await c.req.json()) as { mode?: string };
        forceBootstrap = body.mode === "full" || body.mode === "bootstrap";
      } catch {
        /* empty body is fine */
      }
    }

    const enqueued = opts.queue
      ? await opts.queue.enqueue({
          grantId,
          tenantId: grant.tenantId,
          kind: forceBootstrap ? "bootstrap" : "incremental",
          forceBootstrap,
        })
      : {
          jobId: (
            await opts.store.enqueueSyncJob({
              grantId,
              tenantId: grant.tenantId,
              kind: forceBootstrap ? "bootstrap" : "incremental",
              forceBootstrap,
            })
          ).id,
        };

    // Drain right away instead of waiting for cron. Serverless runtimes freeze the
    // instance once the response is sent, so a bare `void` promise may never finish.
    const drain = drainSyncJobs({
      store: opts.store,
      vault: opts.vault,
      gmail: opts.gmail,
      webhooks: opts.webhooks,
      limit: 3,
      messageTtlDays: opts.messageTtlDays,
      now: opts.now,
    }).catch((err) => {
      log.warn("sync_drain_deferred_failed", {
        jobId: enqueued.jobId,
        error: err instanceof Error ? err.message : "unknown",
      });
    });
    await runAfterResponse(c, drain);

    return c.json(
      {
        jobId: enqueued.jobId,
        grantId,
        status: "queued",
      },
      202,
    );
  });

  app.get("/v1/grants/:grantId/sync/jobs/:jobId", async (c) => {
    const grantId = c.req.param("grantId");
    const jobId = c.req.param("jobId");
    const tenantId = c.get("tenantId");
    const grant = await opts.store.getGrant(grantId);
    if (!grant || grant.tenantId !== tenantId) return c.json({ error: "not_found" }, 404);
    const notOwner = ownerMismatch(c, grant);
    if (notOwner) return notOwner;
    const job = await opts.store.getSyncJob(jobId);
    if (!job || job.grantId !== grantId || job.tenantId !== tenantId) {
      return c.json({ error: "not_found" }, 404);
    }
    return c.json({
      jobId: job.id,
      grantId: job.grantId,
      status: job.status,
      kind: job.kind,
      forceBootstrap: job.forceBootstrap,
      result: job.result,
      error: job.error,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
    });
  });

  /**
   * Gmail Pub/Sub push endpoint. Verify with `GMAIL_PUSH_SECRET` via
   * `?token=` or `X-InboxLink-Push-Secret` (first-cut shared secret).
   * Returns 204 quickly after accept; history apply runs in-request
   * (keep Pub/Sub ack deadline generous / maxDuration ≥ 60s).
   */
  app.post("/v1/internal/gmail/push", async (c) => {
    const oidcOk = opts.gmailPushOidc
      ? await verifyPubSubOidc(c.req.header("authorization"), opts.gmailPushOidc)
      : false;
    if (
      !oidcOk &&
      !verifyPushSecret(c.req.header("x-inboxlink-push-secret"), c.req.query("token"), opts.gmailPushSecret)
    ) {
      return c.json({ error: "unauthorized" }, 401);
    }
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      return c.json({ error: "invalid_json" }, 400);
    }
    const notification = parsePubSubPushBody(raw);
    if (!notification) {
      // Ack malformed payloads so Pub/Sub does not retry forever.
      log.warn("gmail_push_parse_failed");
      return c.body(null, 204);
    }
    try {
      const applied = await applyGmailPushNotification({
        store: opts.store,
        vault: opts.vault,
        gmail: opts.gmail,
        webhooks: opts.webhooks,
        notification,
        messageTtlDays: opts.messageTtlDays,
        now: opts.now,
      });
      log.info("gmail_push_applied", {
        status: applied.status,
        grantCount: applied.grantIds.length,
      });
    } catch (err) {
      log.warn("gmail_push_apply_failed", {
        error: err instanceof Error ? err.message : "unknown",
      });
      // Still 204 — avoid Pub/Sub retry storms; host can poll POST …/sync.
    }
    return c.body(null, 204);
  });

  /** Daily: renew Gmail users.watch (≤7 day expiry). */
  const renewWatches = async (c: Context<AppEnv>) => {
    if (!verifyCronSecret(c.req.header("authorization"), opts.cronSecret)) {
      return c.json({ error: "unauthorized" }, 401);
    }
    const summary = await renewAllGmailWatches({
      store: opts.store,
      vault: opts.vault,
      gmail: opts.gmail,
      topicName: opts.gmailPubsubTopic,
    });
    return c.json({ ok: true, ...summary });
  };
  app.post("/v1/internal/cron/renew-gmail-watches", renewWatches);
  app.get("/v1/internal/cron/renew-gmail-watches", renewWatches);

  /**
   * Daily cron: delete stored messages past the time limit for every grant
   * (issue #86, no extra cron on Hobby), then drain the durable sync_jobs queue.
   */
  const drainJobs = async (c: Context<AppEnv>) => {
    if (!verifyCronSecret(c.req.header("authorization"), opts.cronSecret)) {
      return c.json({ error: "unauthorized" }, 401);
    }
    const nowMs = (opts.now ?? Date.now)();
    const expiredMessages = await opts.store.deleteExpiredMessages({
      before: messageCutoff(positiveTtlDays(opts.messageTtlDays), nowMs),
    });
    if (expiredMessages) log.info("messages_expired", { count: expiredMessages });
    const summary = await drainSyncJobs({
      store: opts.store,
      vault: opts.vault,
      gmail: opts.gmail,
      webhooks: opts.webhooks,
      limit: 10,
      messageTtlDays: opts.messageTtlDays,
      now: opts.now,
    });
    return c.json({ ok: true, expiredMessages, ...summary });
  };
  app.post("/v1/internal/cron/drain-sync-jobs", drainJobs);
  app.get("/v1/internal/cron/drain-sync-jobs", drainJobs);

  return app;
}

async function listImapMessages(
  c: { json: (body: unknown, status?: number) => Response },
  opts: CreateAppOptions,
  imap: ImapAdapter,
  grant: Grant,
  limit: number,
  cursor: string | undefined,
): Promise<Response> {
  const ciphertext = await opts.vault.getCiphertext(grant.id);
  if (!ciphertext) return c.json({ error: "missing_imap_secret" }, 409);
  let secret: string;
  try {
    secret = await opts.vault.open(ciphertext, { grantId: grant.id, tenantId: grant.tenantId });
  } catch {
    return c.json({ error: "missing_imap_secret" }, 409);
  }

  let credentials;
  try {
    credentials = imap.openSecret(secret);
  } catch {
    await markNeedsReauth(opts.store, grant);
    return c.json({ error: "needs_reauth" }, 409);
  }

  try {
    const page = await imap.listMessages({
      credentials,
      grantId: grant.id,
      maxResults: limit,
      cursor,
    });
    return c.json({ messages: page.messages, nextCursor: page.nextCursor });
  } catch (err) {
    if (err instanceof ImapAuthError) {
      await markNeedsReauth(opts.store, grant);
      return c.json({ error: "needs_reauth" }, 409);
    }
    if (err instanceof ImapUnavailableError && err.message === "invalid_cursor") {
      return c.json({ error: "invalid_cursor" }, 400);
    }
    return c.json({ error: "imap_unavailable" }, 502);
  }
}

/**
 * Keep background work alive after the response where the runtime supports it
 * (`waitUntil`); on Vercel/serverless without it, await so the work is not frozen.
 * Plain Node servers keep running, so fire-and-forget is fine there.
 */
async function runAfterResponse(c: Context<AppEnv>, work: Promise<unknown>): Promise<void> {
  try {
    c.executionCtx.waitUntil(work);
    return;
  } catch {
    /* no execution context (Node) */
  }
  if (process.env.VERCEL) await work;
}

function verifyCronSecret(
  authorization: string | undefined,
  expected: string | undefined,
): boolean {
  if (!expected?.trim()) return false;
  const token = parseBearerToken(authorization);
  return timingSafeStringEqual(token ?? undefined, expected);
}

function verifyPushSecret(
  header: string | undefined,
  queryToken: string | undefined,
  expected: string | undefined,
): boolean {
  if (!expected?.trim()) return false;
  const provided = header?.trim() || queryToken?.trim();
  return timingSafeStringEqual(provided, expected);
}

/** Constant-time string compare; false when either side missing. */
function timingSafeStringEqual(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function oauthErrorCode(err: unknown): string {
  const message = err instanceof Error ? err.message : "";
  const match = message.match(/"error"\s*:\s*"([a-z0-9_]+)"/i);
  return match?.[1] ?? "exchange_failed";
}

function oauthExchangeHint(
  provider: "gmail" | "microsoft",
  code: string,
  redirectUri: string,
): string {
  if (provider === "microsoft") {
    switch (code) {
      case "invalid_client":
        return "Microsoft rejected the OAuth client. Replace MICROSOFT_CLIENT_ID and MICROSOFT_CLIENT_SECRET with the Entra app registration values, redeploy, and start Connect again.";
      case "invalid_grant":
        return "The Microsoft code expired or was already used. Start Connect again.";
      case "unauthorized_client":
      case "invalid_request":
        return `Check the Entra redirect URI matches exactly: ${redirectUri}`;
      default:
        return "Microsoft did not accept the authorization code. Check the app registration, redirect URI, and tenant (MICROSOFT_TENANT), redeploy, and start Connect again.";
    }
  }
  switch (code) {
    case "invalid_client":
      return "Google rejected the OAuth client. Replace GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET with the web client values, redeploy, and start Connect again.";
    case "redirect_uri_mismatch":
      return `Add this exact redirect in the Google OAuth client: ${redirectUri}`;
    case "invalid_grant":
      return "The Google code expired or was already used. Start Connect again.";
    default:
      return "Google did not accept the authorization code. Check the OAuth client and redirect URI, redeploy, and start Connect again.";
  }
}

function oauthRedirectUri(opts: CreateAppOptions): string {
  return (
    opts.oauthRedirectUri ??
    new URL("/v1/oauth/gmail/callback", opts.publicBaseUrl).toString()
  );
}

function microsoftOauthRedirectUri(opts: CreateAppOptions): string {
  return (
    opts.microsoftOauthRedirectUri ??
    new URL("/v1/oauth/microsoft/callback", opts.publicBaseUrl).toString()
  );
}

async function listMicrosoftMessages(
  c: { json: (body: unknown, status?: number) => Response },
  opts: CreateAppOptions,
  microsoft: MicrosoftAdapter,
  grant: Grant,
  limit: number,
  cursor: string | undefined,
): Promise<Response> {
  const ciphertext = await opts.vault.getCiphertext(grant.id);
  if (!ciphertext) return c.json({ error: "missing_refresh_token" }, 409);
  let refreshToken: string;
  try {
    refreshToken = await opts.vault.open(ciphertext, {
      grantId: grant.id,
      tenantId: grant.tenantId,
    });
  } catch {
    return c.json({ error: "missing_refresh_token" }, 409);
  }

  let accessToken: string;
  try {
    accessToken = (await microsoft.refreshAccessToken(refreshToken)).accessToken;
  } catch {
    await markNeedsReauth(opts.store, grant);
    return c.json({ error: "needs_reauth" }, 409);
  }

  try {
    const page = await microsoft.listMessages({
      accessToken,
      grantId: grant.id,
      maxResults: limit,
      pageToken: cursor,
    });
    return c.json({ messages: page.messages, nextCursor: page.nextCursor });
  } catch (err) {
    if (err instanceof MicrosoftApiError && (err.status === 401 || err.status === 403)) {
      await markNeedsReauth(opts.store, grant);
      return c.json({ error: "needs_reauth" }, 409);
    }
    return c.json({ error: "microsoft_unavailable" }, 502);
  }
}

/**
 * Tell the host which of its other users lost a mailbox in this Connect, so it
 * can show "reconnect" without waiting for a read to answer 409 (a grant the
 * connecting user replaced themselves is not announced):
 * `reason: "replaced"` for each retired grant (it is `revoked`), and
 * `reason: "reassigned"` when a reused grant moved to another host user (the
 * grant stays active, for the new owner only; reads naming the previous owner
 * answer 409 `grant_replaced`). `externalUserId` is always the user who lost it.
 */
async function emitRevokedWebhooks(
  webhooks: WebhookBus | null | undefined,
  outcome: ConnectGrantOutcome,
): Promise<void> {
  for (const old of outcome.retired) {
    // The same user replacing their own grant learns the new one from this
    // very Connect (grant.connected and the redirect): nothing to tell.
    if (old.externalUserId === outcome.grant.externalUserId) continue;
    await emitWebhookSafe(webhooks, "grant.revoked", {
      grantId: old.id,
      tenantId: old.tenantId,
      externalUserId: old.externalUserId,
      provider: old.provider,
      reason: "replaced",
    });
  }
  if (outcome.previousExternalUserId !== undefined) {
    await emitWebhookSafe(webhooks, "grant.revoked", {
      grantId: outcome.grant.id,
      tenantId: outcome.grant.tenantId,
      externalUserId: outcome.previousExternalUserId,
      provider: outcome.grant.provider,
      reason: "reassigned",
    });
  }
}

/**
 * Optional `?externalUserId=` on grant reads, syncs and deletes: the host user
 * the host believes owns the grant. When the grant now belongs to another host
 * user (the same mailbox was connected again and the grant reused, `reuse`),
 * answer 409 `grant_replaced`, exactly like a retired grant. A host that never
 * sends it keeps today's behaviour. An invalid value is a 400.
 */
function ownerMismatch(c: Context<AppEnv>, grant: Grant): Response | undefined {
  const raw = c.req.query("externalUserId");
  if (raw === undefined) return undefined;
  const named = validateExternalUserId(raw);
  if (!named) return c.json({ error: "invalid_external_user_id" }, 400);
  if (named !== grant.externalUserId) return c.json({ error: "grant_replaced" }, 409);
  return undefined;
}

const TENANT_LIST_DEFAULT = 50;
const TENANT_LIST_MAX = 200;

function parseTenantListLimit(raw: string | undefined): number | null {
  if (raw === undefined || raw === "") return TENANT_LIST_DEFAULT;
  if (!/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return n >= 1 && n <= TENANT_LIST_MAX ? n : null;
}

/** Opaque keyset cursor: base64url of `createdAt` + NUL + `id`. */
function encodeTenantCursor(grant: Grant): string {
  return Buffer.from(`${grant.createdAt}\0${grant.id}`, "utf8").toString("base64url");
}

/** undefined: no cursor (first page). null: malformed. */
function decodeTenantCursor(raw: string | undefined): { createdAt: string; id: string } | undefined | null {
  if (raw === undefined || raw === "") return undefined;
  if (raw.length > 512) return null;
  const decoded = Buffer.from(raw, "base64url").toString("utf8");
  const sep = decoded.indexOf("\0");
  if (sep <= 0) return null;
  const createdAt = decoded.slice(0, sep);
  const id = decoded.slice(sep + 1);
  // Exactly what encodeTenantCursor writes: an ISO instant and a grant id.
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/.test(createdAt)) return null;
  if (Number.isNaN(Date.parse(createdAt)) || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) return null;
  return { createdAt, id };
}

let lastGrantCreatedMs = 0;

/**
 * `createdAt` for a grant made by Connect: strictly later than the previous one
 * this process made, so two Connects finishing in the same millisecond still
 * order (one live grant per mailbox retires only older grants; across
 * processes, equal timestamps fall back to the id tie-break).
 */
function nextGrantCreatedAt(): string {
  lastGrantCreatedMs = Math.max(Date.now(), lastGrantCreatedMs + 1);
  return new Date(lastGrantCreatedMs).toISOString();
}

async function readyGmailGrant(
  opts: CreateAppOptions,
  grantId: string,
  tenantId: string,
): Promise<{ ok: true; grant: Grant } | { ok: false; error: string; status: 400 | 404 | 409 }> {
  const grant = await opts.store.getGrant(grantId);
  if (!grant || grant.tenantId !== tenantId) return { ok: false, error: "not_found", status: 404 };
  if (grant.provider !== "gmail") return { ok: false, error: "unsupported_provider", status: 400 };
  if (grant.status !== "active") return { ok: false, error: inactiveGrantError(grant), status: 409 };
  return { ok: true, grant };
}

type GmailAccessFailure = {
  ok: false;
  error: string;
  status: 409 | 502;
  guidance?: string;
};

async function openGmailAccess(
  opts: CreateAppOptions,
  grant: Grant,
): Promise<{ ok: true; accessToken: string } | GmailAccessFailure> {
  const access = await openGrantAccessToken({
    store: opts.store,
    vault: opts.vault,
    gmail: opts.gmail,
    grant,
  });
  if (access.ok) return access;
  if (access.error === "needs_reauth") {
    log.warn("grant_needs_reauth", {
      grantId: grant.id,
      tenantId: grant.tenantId,
      reason: "refresh_rejected",
    });
    await emitWebhookSafe(opts.webhooks, "grant.needs_reauth", {
      grantId: grant.id,
      tenantId: grant.tenantId,
      externalUserId: grant.externalUserId,
      provider: grant.provider,
      email: grant.email,
      reason: "refresh_rejected",
    });
    return {
      ok: false,
      error: "needs_reauth",
      status: 409,
      guidance: NEEDS_REAUTH_GUIDANCE,
    };
  }
  if (access.error === "provider_unavailable") {
    // Google could not refresh the token right now: not a reason to reconnect.
    log.warn("gmail_unavailable", { grantId: grant.id, tenantId: grant.tenantId, reason: "refresh_failed" });
    return { ok: false, error: "gmail_unavailable", status: 502 };
  }
  return { ok: false, error: access.error, status: 409 };
}

function accessBody(access: GmailAccessFailure): { error: string; guidance?: string } {
  return access.guidance
    ? { error: access.error, guidance: access.guidance }
    : { error: access.error };
}

async function gmailReadError(
  opts: CreateAppOptions,
  grant: Grant,
  err: unknown,
): Promise<Response> {
  if (gmailRequiresReconnect(err)) {
    getAccessTokenCache().invalidate(grant.id);
    if (!(await markNeedsReauth(opts.store, grant)) && (await reusedSince(opts.store, grant))) {
      // The old token was refused; a reconnect reused the grant meanwhile.
      return Response.json({ error: "gmail_unavailable" }, { status: 502 });
    }
    log.warn("grant_needs_reauth", {
      grantId: grant.id,
      tenantId: grant.tenantId,
      reason: "gmail_unauthorized",
      gmailStatus: err instanceof GmailApiError ? err.status : undefined,
    });
    await emitWebhookSafe(opts.webhooks, "grant.needs_reauth", {
      grantId: grant.id,
      tenantId: grant.tenantId,
      externalUserId: grant.externalUserId,
      provider: grant.provider,
      email: grant.email,
      reason: "gmail_unauthorized",
    });
    return Response.json({ error: "needs_reauth", guidance: NEEDS_REAUTH_GUIDANCE }, { status: 409 });
  }
  log.warn("gmail_unavailable", {
    grantId: grant.id,
    tenantId: grant.tenantId,
    gmailStatus: err instanceof GmailApiError ? err.status : undefined,
  });
  return Response.json({ error: "gmail_unavailable" }, { status: 502 });
}

/** Accept InboxLink `msg_<gmailId>` or the raw Gmail message id. */
function resolveProviderMessageId(messageId: string): string | null {
  const trimmed = messageId.trim();
  if (!trimmed || trimmed.length > 256) return null;
  if (trimmed.startsWith("msg_")) {
    const id = trimmed.slice(4);
    return id || null;
  }
  return trimmed;
}

function parseLimit(value: string | undefined): number | null {
  if (value === undefined || value === "") return 20;
  if (!/^\d+$/.test(value)) return null;
  const limit = Number(value);
  if (limit < 1 || limit > 25) return null;
  return limit;
}

/** Store list cursor is a decimal offset into the synced cache (newest-first). */
function parseStoreOffset(cursor: string | undefined): number | null {
  if (cursor === undefined || cursor === "") return 0;
  if (!/^\d+$/.test(cursor)) return null;
  const offset = Number(cursor);
  if (!Number.isSafeInteger(offset) || offset < 0) return null;
  return offset;
}

function isExpired(iso: string): boolean {
  const at = Date.parse(iso);
  return Number.isNaN(at) || at <= Date.now();
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function clientKey(c: { req: { header: (name: string) => string | undefined } }): string {
  const forwarded = c.req.header("x-forwarded-for")?.split(",")[0]?.trim();
  return forwarded || c.req.header("x-real-ip")?.trim() || "unknown";
}

/** Basic browser hardening for Connect / landing / status / docs HTML. */
const HTML_CSP = [
  "default-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'none'",
  "img-src 'self' data:",
  "style-src 'unsafe-inline' https://fonts.googleapis.com",
  "font-src https://fonts.gstatic.com",
  "connect-src 'self'",
].join("; ");

function applyHtmlSecurityHeaders(headers: Headers): void {
  headers.set("Content-Security-Policy", HTML_CSP);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Referrer-Policy", "no-referrer");
}

/**
 * Cookie that remembers the host `redirectUri` of the last Connect page this browser opened, so a
 * callback whose OAuth `state` no longer matches a session can still offer "Start again". Scoped
 * to the OAuth callback path; holds only the (already validated) host URL, never a token.
 */
const CONNECT_RETURN_COOKIE = "inboxlink_connect_return";
const CONNECT_RETURN_COOKIE_PATH = "/v1/oauth";

/** Query value hosts receive on their `redirectUri` when the user asks to start Connect again. */
export const CONNECT_RESTART_ERROR = "connect_restart";

function rememberConnectReturn(
  c: Context<AppEnv>,
  opts: CreateAppOptions,
  redirectUri: string,
  expiresAt: string,
): void {
  const seconds = Math.floor((Date.parse(expiresAt) - Date.now()) / 1000);
  if (!Number.isFinite(seconds) || seconds <= 0) return;
  setCookie(c, CONNECT_RETURN_COOKIE, redirectUri, {
    path: CONNECT_RETURN_COOKIE_PATH,
    httpOnly: true,
    secure: opts.publicBaseUrl.startsWith("https:"),
    sameSite: "Lax",
    maxAge: seconds,
  });
}

/**
 * Where "Start again" should go after an unknown OAuth state: the host `redirectUri` of the
 * session that owned the state (it may have expired while the user was at Google), else the one
 * remembered by this browser's last Connect page. The host gets `error=connect_restart` and is
 * expected to create a new link session. Read-only: never consumes or changes a session.
 */
async function connectRestartUrl(
  c: Context<AppEnv>,
  opts: CreateAppOptions,
  state: string,
): Promise<string | undefined> {
  const owner = await opts.store.findSessionByOAuthState(state).catch(() => undefined);
  const candidate = owner?.redirectUri ?? getCookie(c, CONNECT_RETURN_COOKIE);
  const allowed = validateRedirectUri(candidate, opts.allowedRedirectOrigins ?? null);
  if (!allowed) return undefined;
  const url = new URL(allowed);
  url.searchParams.delete("public_token");
  url.searchParams.delete("link_token");
  url.searchParams.set("error", CONNECT_RESTART_ERROR);
  return url.toString();
}
