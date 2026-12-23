import Fastify, { type FastifyRequest } from "fastify";
import {
  createAnonymousSession,
  exportJobRequestSchema,
  quoteFetchRequestSchema,
  randomUUID,
  saveDocumentInputSchema,
  translateBatchRequestSchema,
  translateTextRequestSchema,
} from "@tweetquote/domain";
import { trackEvent } from "@tweetquote/telemetry";
import { apiEnv } from "./lib/env";
import { logger } from "./lib/logger";
import { ApiError, buildDocumentFromQuoteRequest, extractTweetId, translateBatch, translateText } from "./lib/providers";
import { DocumentStore, ExportJobStore, TrialSessionStore } from "./lib/store";
import { prisma } from "./lib/prisma";

const app = Fastify({ logger: false });
const sessionStore = new TrialSessionStore();
const documentStore = new DocumentStore();
const exportStore = new ExportJobStore();
const ALLOWED_IMAGE_HOSTNAMES = new Set(apiEnv.imageProxyAllowedHosts);
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const IMAGE_FETCH_TIMEOUT_MS = 5000;

function getFirstHeaderValue(value: string | string[] | undefined) {
  if (typeof value === "string") {
    return value.split(",")[0]?.trim();
  }
  return value?.[0]?.trim();
}

function getApiBaseUrl(request: FastifyRequest) {
  if (apiEnv.publicApiBaseUrl) {
    return apiEnv.publicApiBaseUrl.replace(/\/$/, "");
  }
  const proto = getFirstHeaderValue(request.headers["x-forwarded-proto"]) || request.protocol || "http";
  const host = getFirstHeaderValue(request.headers["x-forwarded-host"]) || request.headers.host;
  return host ? `${proto}://${host}` : `http://localhost:${apiEnv.port}`;
}

async function readUpstreamImageBuffer(upstream: Response) {
  if (!upstream.body) {
    return Buffer.from(await upstream.arrayBuffer());
  }

  const reader = upstream.body.getReader();
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    if (!value) {
      continue;
    }
    totalBytes += value.byteLength;
    if (totalBytes > MAX_IMAGE_BYTES) {
      throw new ApiError(413, "Image too large");
    }
    chunks.push(Buffer.from(value));
  }

  return Buffer.concat(chunks, totalBytes);
}

app.addHook("onRequest", async (request) => {
  (request as unknown as Record<string, number>).__startTime = Date.now();
  if (request.method !== "OPTIONS") {
    logger.info("http", `→ ${request.method} ${request.url}`, {
      ip: request.ip,
      contentType: request.headers["content-type"],
    });
  }
});

app.addHook("onSend", async (request, reply, payload) => {
  reply.headers({
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  });
  if (request.method !== "OPTIONS") {
    const startTime = (request as unknown as Record<string, number>).__startTime ?? Date.now();
    const duration = Date.now() - startTime;
    logger.info("http", `← ${request.method} ${request.url} ${reply.statusCode} (${duration}ms)`);
  }
  return payload;
});

app.options("*", async (_request, reply) => {
  reply.code(204).send();
});

app.setErrorHandler((error, request, reply) => {
  const err = error;
  const statusCode = err instanceof ApiError ? err.statusCode : 500;
  const message = err instanceof Error ? err.message : "Internal server error";
  const errForStack = err instanceof Error ? err : undefined;
  logger.error("http", `Error handling ${request.method} ${request.url}: ${message}`, {
    statusCode,
    detail: err instanceof ApiError ? err.detail : "",
    stack: logger.isDev ? errForStack?.stack : undefined,
  });
  trackEvent({ name: "api.error", level: "error", payload: { statusCode, message } });
  reply.code(statusCode).send({
    error: message,
    detail: err instanceof ApiError ? err.detail : "",
  });
});

app.get("/api/v1/health", async () => ({
  ok: true,
  service: "tweetquote-api",
  port: apiEnv.port,
}));

app.get("/api/v1/runtime", async (request) => ({
  featureFlags: {
    v2Api: true,
    v2Editor: true,
    v2Extension: true,
  },
  supportUrl: apiEnv.supportUrl,
  apiBaseUrl: getApiBaseUrl(request),
}));

app.get("/api/v1/assets/image", async (request, reply) => {
  const query = request.query as { url?: string };
  const rawUrl = typeof query.url === "string" ? query.url : "";
  if (!rawUrl) {
    reply.code(400);
    return { error: "Missing image url" };
  }

  let targetUrl: URL;
  try {
    targetUrl = new URL(rawUrl);
  } catch {
    reply.code(400);
    return { error: "Invalid image url" };
  }

  if (!["http:", "https:"].includes(targetUrl.protocol)) {
    reply.code(400);
    return { error: "Unsupported image protocol" };
  }

  if (!ALLOWED_IMAGE_HOSTNAMES.has(targetUrl.hostname.toLowerCase())) {
    reply.code(400);
    return { error: "Image host not allowed" };
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), IMAGE_FETCH_TIMEOUT_MS);
  let upstream: Response;
  try {
    upstream = await fetch(targetUrl, {
      headers: {
        "User-Agent": "TweetQuote/2.0",
      },
      redirect: "error",
      signal: controller.signal,
    });
  } catch {
    reply.code(502);
    return { error: "Failed to fetch image" };
  } finally {
    clearTimeout(timeoutId);
  }

  if (!upstream.ok) {
    reply.code(upstream.status);
    return { error: "Failed to fetch image" };
  }

  const contentLength = Number(upstream.headers.get("content-length"));
  if (!Number.isNaN(contentLength) && contentLength > MAX_IMAGE_BYTES) {
    reply.code(413);
    return { error: "Image too large" };
  }

  const contentType = upstream.headers.get("content-type") || "application/octet-stream";
  if (!contentType.startsWith("image/")) {
    reply.code(415);
    return { error: "Unsupported image content type" };
  }

  let buffer: Buffer;
  try {
    buffer = await readUpstreamImageBuffer(upstream);
  } catch (error) {
    if (error instanceof ApiError && error.statusCode === 413) {
      reply.code(413);
      return { error: error.message };
    }
    reply.code(502);
    return { error: "Failed to fetch image" };
  }

  reply.header("Content-Type", contentType);
  reply.header("Cache-Control", "public, max-age=3600");
  reply.header("Access-Control-Allow-Origin", "*");
  return reply.send(buffer);
});

app.get("/api/v1/openapi.json", async () => ({
  openapi: "3.1.0",
  info: {
    title: "TweetQuote API",
    version: "0.1.0",
  },
  paths: {
    "/api/v1/session/anonymous": { post: { summary: "Create anonymous session" } },
    "/api/v1/quota/{deviceId}": { get: { summary: "Get quota snapshot" } },
    "/api/v1/quote/fetch": { post: { summary: "Fetch quote chain document" } },
    "/api/v1/translation/translate": { post: { summary: "Translate one item" } },
    "/api/v1/translation/batch": { post: { summary: "Translate batch items" } },
    "/api/v1/document/save": { post: { summary: "Save document" } },
    "/api/v1/export/jobs": { post: { summary: "Create export job" } },
    "/api/v1/admin/session/{deviceId}": { get: { summary: "Get session detail (admin)" } },
    "/api/v1/admin/quota/override": { post: { summary: "Override per-device quota (admin)" } },
    "/api/v1/admin/session/{deviceId}/usage": { delete: { summary: "Clear usage events (admin)" } },
  },
}));

app.post("/api/v1/session/anonymous", async (request) => {
  const body = (request.body ?? {}) as Record<string, unknown>;
  const session = await sessionStore.getOrCreate(typeof body.deviceId === "string" ? body.deviceId : "");
  const quota = await sessionStore.getQuotaSnapshot(session.device_id);
  return {
    ...createAnonymousSession(session.device_id),
    quota,
    defaultRenderProvider: apiEnv.aiApiKey ? "ai" : apiEnv.hostedTwitterAvailable ? "google" : "none",
  };
});

app.get("/api/v1/quota/:deviceId", async (request) => {
  const { deviceId } = request.params as { deviceId: string };
  return sessionStore.getQuotaSnapshot(deviceId);
});

app.post("/api/v1/quote/fetch", async (request, reply) => {
  const payload = quoteFetchRequestSchema.parse(request.body ?? {});
  const deviceId = payload.deviceId || `tq_${randomUUID().replace(/-/g, "")}`;
  const quota = await sessionStore.getQuotaSnapshot(deviceId);
  const hostedRender = (!payload.apiKey && apiEnv.hostedTwitterAvailable) || (payload.translationProvider === "ai" && (!payload.aiApiKey && apiEnv.aiApiKey));
  if (hostedRender && quota.requiresUpgrade) {
    reply.code(402);
    return { error: "Free trial exhausted", quota };
  }
  const result = await buildDocumentFromQuoteRequest(payload, quota);
  if (hostedRender && !apiEnv.disableHostedQuota) {
    await sessionStore.increment(deviceId);
  }
  return {
    document: result.document,
    quota: await sessionStore.getQuotaSnapshot(deviceId),
    meta: {
      chainLength: result.document.nodes.length,
      layers: result.layers,
      source: payload.source,
      translationProvider: payload.translationProvider,
      targetLanguage: payload.targetLanguage,
      articleFetches: result.articleFetches,
    },
  };
});

app.post("/api/v1/translation/translate", async (request) => {
  const payload = translateTextRequestSchema.parse(request.body ?? {});
  logger.info("translate", `Single translate request`, {
    provider: payload.provider,
    targetLanguage: payload.targetLanguage,
    textLength: payload.text.length,
    hasAiKey: Boolean(payload.aiApiKey),
    aiModel: payload.aiModel ?? "default",
  });
  const start = Date.now();
  const artifact = await translateText(payload.provider, payload.text, payload.targetLanguage, {
    aiApiKey: payload.aiApiKey,
    aiBaseUrl: payload.aiBaseUrl,
    aiModel: payload.aiModel,
  });
  logger.info("translate", `Single translate done`, {
    provider: payload.provider,
    duration: `${Date.now() - start}ms`,
    resultLength: artifact.text.length,
    status: artifact.status,
  });
  return { artifact };
});

app.post("/api/v1/translation/batch", async (request) => {
  const payload = translateBatchRequestSchema.parse(request.body ?? {});
  logger.info("translate", `Batch translate request`, {
    provider: payload.provider,
    targetLanguage: payload.targetLanguage,
    itemCount: payload.items.length,
    hasAiKey: Boolean(payload.aiApiKey),
    aiModel: payload.aiModel ?? "default",
  });
  const start = Date.now();
  const items = await translateBatch(payload.provider, payload.items, payload.targetLanguage, {
    aiApiKey: payload.aiApiKey,
    aiBaseUrl: payload.aiBaseUrl,
    aiModel: payload.aiModel,
  });
  logger.info("translate", `Batch translate done`, {
    provider: payload.provider,
    duration: `${Date.now() - start}ms`,
    itemCount: items.length,
  });
  return { items };
});

app.post("/api/v1/document/save", async (request) => {
  const payload = saveDocumentInputSchema.parse(request.body ?? {});
  return documentStore.save(payload.document);
});

app.get("/api/v1/document/:id", async (request, reply) => {
  const { id } = request.params as { id: string };
  const document = await documentStore.get(id);
  if (!document) {
    reply.code(404);
    return { error: "Document not found" };
  }
  return document;
});

app.post("/api/v1/export/jobs", async (request) => {
  exportJobRequestSchema.parse(request.body ?? {});
  return exportStore.create();
});

// ── Admin API ─────────────────────────────────────────────

function requireAdmin(request: FastifyRequest) {
  const token =
    (request.headers["x-admin-token"] as string) ||
    (request.headers.authorization || "").replace(/^Bearer\s+/i, "");
  if (!apiEnv.adminToken || token !== apiEnv.adminToken) {
    throw new ApiError(403, "Forbidden: invalid or missing admin token");
  }
}

app.get("/api/v1/admin/session/:deviceId", async (request) => {
  requireAdmin(request);
  const { deviceId } = request.params as { deviceId: string };
  const detail = await sessionStore.getSessionDetail(deviceId);
  if (!detail) {
    throw new ApiError(404, "Session not found");
  }
  const quota = await sessionStore.getQuotaSnapshot(deviceId);
  return { session: detail, quota };
});

app.post("/api/v1/admin/quota/override", async (request, reply) => {
  requireAdmin(request);
  const body = (request.body ?? {}) as Record<string, unknown>;
  const deviceId = typeof body.deviceId === "string" ? body.deviceId.trim() : "";
  if (!deviceId) {
    throw new ApiError(400, "deviceId is required");
  }

  function parseNonNegInt(value: unknown, field: string): number {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0 || !Number.isInteger(n)) {
      throw new ApiError(400, `${field} must be a non-negative integer`);
    }
    return n;
  }

  const override: Parameters<typeof sessionStore.updateQuotaOverride>[1] = {};
  if (body.dailyLimit !== undefined) {
    override.dailyLimit = body.dailyLimit === null ? null : parseNonNegInt(body.dailyLimit, "dailyLimit");
  }
  if (body.weeklyLimit !== undefined) {
    override.weeklyLimit = body.weeklyLimit === null ? null : parseNonNegInt(body.weeklyLimit, "weeklyLimit");
  }
  if (body.bonusCredits !== undefined) {
    override.bonusCredits = parseNonNegInt(body.bonusCredits, "bonusCredits");
  }
  if (typeof body.note === "string") override.note = body.note;
  await sessionStore.updateQuotaOverride(deviceId, override);
  const quota = await sessionStore.getQuotaSnapshot(deviceId);
  const detail = await sessionStore.getSessionDetail(deviceId);
  return { ok: true, session: detail, quota };
});

app.delete("/api/v1/admin/session/:deviceId/usage", async (request) => {
  requireAdmin(request);
  const { deviceId } = request.params as { deviceId: string };
  const deleted = await prisma.usageEvent.deleteMany({ where: { deviceId } });
  const quota = await sessionStore.getQuotaSnapshot(deviceId);
  return { ok: true, deletedEvents: deleted.count, quota };
});

app.get("/api/twitter-config", async () => ({
  configured: apiEnv.hostedTwitterAvailable,
  hosted_mode_available: apiEnv.hostedTwitterAvailable,
  trial_limit: apiEnv.weeklyTrialLimit,
  daily_limit: apiEnv.dailyTrialLimit,
  weekly_limit: apiEnv.weeklyTrialLimit,
}));

app.get("/api/ai-config", async () => ({
  configured: Boolean(apiEnv.aiApiKey),
  provider: apiEnv.aiProvider,
  model: apiEnv.aiModel,
  base_url_host: (() => {
    try {
      return new URL(apiEnv.aiBaseUrl).hostname;
    } catch {
      return apiEnv.aiBaseUrl;
    }
  })(),
  hosted_mode_available: Boolean(apiEnv.aiApiKey),
}));

app.get("/api/session", async (request) => {
  const query = request.query as { device_id?: string };
  const session = await sessionStore.getOrCreate(query.device_id);
  const quota = await sessionStore.getQuotaSnapshot(session.device_id);
  return {
    device_id: session.device_id,
    trial_total: apiEnv.weeklyTrialLimit,
    trial_used: apiEnv.weeklyTrialLimit - quota.weeklyRemaining,
    trial_remaining: Math.min(quota.dailyRemaining, quota.weeklyRemaining),
    daily_total: apiEnv.dailyTrialLimit,
    daily_used: apiEnv.dailyTrialLimit - quota.dailyRemaining,
    daily_remaining: quota.dailyRemaining,
    weekly_total: apiEnv.weeklyTrialLimit,
    weekly_used: apiEnv.weeklyTrialLimit - quota.weeklyRemaining,
    weekly_remaining: quota.weeklyRemaining,
    requires_upgrade: quota.requiresUpgrade,
    hosted_twitter_available: quota.hostedTwitterAvailable,
    hosted_ai_available: quota.hostedAiAvailable,
    support_contact_url: apiEnv.supportUrl,
    extension_install_url: "/extension/",
    web_editor_url: "/",
    default_render_provider: apiEnv.aiApiKey ? "ai" : apiEnv.hostedTwitterAvailable ? "google" : "none",
  };
});

app.post("/api/quote-chain/render", async (request, reply) => {
  const body = (request.body ?? {}) as Record<string, unknown>;
  const payload = quoteFetchRequestSchema.parse({
    tweetUrl: typeof body.tweet_url === "string" ? body.tweet_url : undefined,
    tweetId: typeof body.tweet_id === "string" ? body.tweet_id : undefined,
    targetLanguage: typeof body.target_lang === "string" ? body.target_lang : "zh-CN",
    translationProvider:
      body.translation_provider === "ai" || body.translation_provider === "google" ? body.translation_provider : "none",
    includeAnnotations: Boolean(body.include_annotations),
    apiKey: typeof body.api_key === "string" ? body.api_key : undefined,
    aiApiKey: typeof body.ai_api_key === "string" ? body.ai_api_key : undefined,
    aiBaseUrl: typeof body.ai_base_url === "string" ? body.ai_base_url : undefined,
    aiModel: typeof body.ai_model === "string" ? body.ai_model : undefined,
    source: body.source === "extension" ? "extension" : "web",
    deviceId: typeof body.device_id === "string" ? body.device_id : undefined,
  });

  const deviceId = payload.deviceId || `tq_${randomUUID().replace(/-/g, "")}`;
  const quota = await sessionStore.getQuotaSnapshot(deviceId);
  const hostedRender = (!payload.apiKey && apiEnv.hostedTwitterAvailable) || (payload.translationProvider === "ai" && (!payload.aiApiKey && apiEnv.aiApiKey));
  if (hostedRender && quota.requiresUpgrade) {
    reply.code(402);
    return { error: "Free trial exhausted", session: { ...quota, requires_upgrade: true } };
  }

  const result = await buildDocumentFromQuoteRequest(payload, quota);
  if (hostedRender && !apiEnv.disableHostedQuota) {
    await sessionStore.increment(deviceId);
  }
  return {
    tweet_id: extractTweetId(payload.tweetUrl || payload.tweetId || ""),
    items: result.document.nodes.map((node) => ({
      id: node.sourceTweetId || node.id,
      _rel: node.relation === "root" ? "main" : node.relation,
      author: {
        name: node.author.name,
        userName: node.author.handle,
        profilePicture: node.author.avatarUrl,
      },
      createdAt: node.createdAt,
      viewCount: node.viewCount,
      text: node.content,
      translatedContent: node.translation.text,
      annotations: node.translation.annotations,
      media: node.media,
      article: node.article,
    })),
    meta: {
      translation_provider: payload.translationProvider,
      target_lang: payload.targetLanguage,
      chain_length: result.document.nodes.length,
      source: payload.source,
      hosted_render: hostedRender,
      article_fetches: result.articleFetches,
    },
    session: {
      device_id: deviceId,
      trial_total: apiEnv.weeklyTrialLimit,
      trial_remaining: Math.min(quota.dailyRemaining, quota.weeklyRemaining),
      daily_total: apiEnv.dailyTrialLimit,
      daily_remaining: quota.dailyRemaining,
      weekly_total: apiEnv.weeklyTrialLimit,
      weekly_remaining: quota.weeklyRemaining,
      requires_upgrade: quota.requiresUpgrade,
      hosted_twitter_available: quota.hostedTwitterAvailable,
      hosted_ai_available: quota.hostedAiAvailable,
    },
  };
});

app.post("/api/translate", async (request) => {
  const body = request.body as { text?: string; to?: string };
  logger.info("translate", "[legacy] Google translate request", { textLength: (body.text || "").length, to: body.to });
  const artifact = await translateText("google", body.text || "", body.to || "zh-CN");
  return {
    translated: artifact.text,
    detectedLang: "auto",
  };
});

app.post("/api/translate-batch", async (request) => {
  const body = request.body as { items?: Array<{ id?: string; text?: string }>; to?: string };
  const itemCount = (body.items || []).length;
  logger.info("translate", "[legacy] Google batch translate request", { itemCount, to: body.to });
  const start = Date.now();
  const items = await translateBatch(
    "google",
    (body.items || []).map((item, index) => ({
      id: String(item.id || index),
      text: item.text || "",
      contextRole: "quote",
    })),
    body.to || "zh-CN",
  );
  logger.info("translate", "[legacy] Google batch translate done", { itemCount, duration: `${Date.now() - start}ms` });
  return {
    items: items.map((item) => ({
      id: item.id,
      status: "success",
      translation: item.artifact.text,
      detectedLang: "auto",
      usageHint: "batched_by_server",
    })),
  };
});

app.post("/api/ai-translate", async (request) => {
  const body = request.body as { text?: string; to?: string; ai_api_key?: string; ai_base_url?: string; ai_model?: string };
  logger.info("translate", "[legacy] AI translate request", {
    textLength: (body.text || "").length,
    to: body.to,
    hasKey: Boolean(body.ai_api_key),
  });
  const artifact = await translateText("ai", body.text || "", body.to || "zh-CN", {
    aiApiKey: body.ai_api_key,
    aiBaseUrl: body.ai_base_url,
    aiModel: body.ai_model,
  });
  return {
    translation: artifact.text,
    annotations: artifact.annotations,
  };
});

app.post("/api/ai-translate-batch", async (request) => {
  const body = request.body as {
    items?: Array<{ id?: string; text?: string; contextRole?: "root" | "quote" | "reply" }>;
    to?: string;
    ai_api_key?: string;
    ai_base_url?: string;
    ai_model?: string;
  };
  const itemCount = (body.items || []).length;
  logger.info("translate", "[legacy] AI batch translate request", {
    itemCount,
    to: body.to,
    hasKey: Boolean(body.ai_api_key),
  });
  const start = Date.now();
  const items = await translateBatch(
    "ai",
    (body.items || []).map((item, index) => ({
      id: String(item.id || index),
      text: item.text || "",
      contextRole: item.contextRole || "quote",
    })),
    body.to || "zh-CN",
    {
      aiApiKey: body.ai_api_key,
      aiBaseUrl: body.ai_base_url,
      aiModel: body.ai_model,
    },
  );
  logger.info("translate", "[legacy] AI batch translate done", { itemCount, duration: `${Date.now() - start}ms` });
  return {
    items: items.map((item) => ({
      id: item.id,
      status: "success",
      translation: item.artifact.text,
      annotations: item.artifact.annotations,
      usageHint: "batched_by_server",
    })),
  };
});

const start = async () => {
  try {
    await app.listen({ port: apiEnv.port, host: "0.0.0.0" });
    logger.info("server", `TweetQuote API listening on http://localhost:${apiEnv.port}`, {
      env: process.env.NODE_ENV ?? "development",
      aiProvider: apiEnv.aiProvider || "(not set)",
      aiModel: apiEnv.aiModel,
      aiBaseUrlHost: (() => { try { return new URL(apiEnv.aiBaseUrl).hostname; } catch { return apiEnv.aiBaseUrl; } })(),
      hasAiKey: Boolean(apiEnv.aiApiKey),
      hasTwitterKey: apiEnv.hostedTwitterAvailable,
    });
  } catch (error) {
    logger.error("server", "Failed to start server", { error: String(error) });
    process.exit(1);
  }
};

start();
