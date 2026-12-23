import {
  annotationSchema,
  createDefaultQuota,
  detectArticleTweetId,
  getTranslatableNodeText,
  isAlreadyInLanguage,
  normalizeArticlePayload,
  normalizeLegacyRenderItems,
  quoteDocumentSchema,
  quoteNodeSchema,
  type TranslationBatchItem,
  translationArtifactSchema,
  type QuoteDocument,
  type QuoteFetchRequest,
  type TranslationArtifact,
  type TranslationProvider,
} from "@tweetquote/domain";
import { apiEnv } from "./env";
import { logger } from "./logger";
import { redactForLog, safeJsonForLog } from "./redact";

const TWITTER_FULL_JSON_LOG_MAX_CHARS = 12000;

function summarizeMediaUrlsForLog(t: Record<string, unknown>): string[] {
  const ext = t.extendedEntities ?? t.extended_entities;
  if (!ext || typeof ext !== "object" || !Array.isArray((ext as Record<string, unknown>).media)) {
    return [];
  }
  return ((ext as Record<string, unknown>).media as unknown[])
    .filter((m): m is Record<string, unknown> => typeof m === "object" && m !== null)
    .map((m) => String(m.media_url_https ?? ""))
    .filter(Boolean);
}

const MAX_CHAIN_DEPTH = 10;
const MAX_ANNOTATIONS = 5;

export class ApiError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
    public readonly detail = "",
  ) {
    super(message);
  }
}

function cleanText(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

export function extractTweetId(value: string) {
  const cleaned = cleanText(value);
  if (!cleaned) return "";
  try {
    const url = new URL(cleaned);
    const parts = url.pathname.split("/").filter(Boolean);
    const statusIndex = parts.findIndex((item) => item === "status");
    if (statusIndex >= 0) {
      const candidate = parts[statusIndex + 1] ?? "";
      return /^\d+$/.test(candidate) ? candidate : "";
    }
  } catch {
    return /^\d+$/.test(cleaned) ? cleaned : "";
  }
  return "";
}

async function fetchJson(url: string, init?: RequestInit) {
  const response = await fetch(url, init);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new ApiError(response.status, `Upstream request failed (${response.status})`, safeJsonForLog(data, 400));
  }
  return data as Record<string, unknown>;
}

// Only the server can opt in. A string supplied by the UI always belongs to TwitterAPI.io.
type TwitterReader = string | { sorsaKey: string };

async function readSorsa(route: "tweet-info" | "article", tweetId: string, key: string) {
  const response = await fetch(`https://api.sorsa.io/v3/${route}`, {
    method: "POST",
    headers: { ApiKey: key, "Content-Type": "application/json" },
    body: JSON.stringify({ tweet_link: tweetId }),
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new ApiError(response.status, `Sorsa request failed (${response.status})`);
  return (await response.json()) as Record<string, unknown>;
}

function toQuoteItem(tweet: Record<string, unknown>) {
  const user = tweet.user as Record<string, unknown> | undefined;
  const entities = (Array.isArray(tweet.entities) ? tweet.entities : []).filter(
    (entry): entry is Record<string, unknown> => entry !== null && typeof entry === "object",
  );
  return {
    id: tweet.id, text: tweet.full_text, createdAt: tweet.created_at,
    author: { name: user?.display_name, userName: user?.username, profilePicture: user?.profile_image_url },
    quoted_tweet: tweet.quoted_status, inReplyToId: tweet.in_reply_to_tweet_id,
    viewCount: tweet.view_count, likeCount: tweet.likes_count, retweetCount: tweet.retweet_count,
    replyCount: tweet.reply_count, quoteCount: tweet.quote_count, bookmarkCount: tweet.bookmark_count,
    entities: {
      urls: entities.filter((e) => e.type === "url").map((e) => ({ expanded_url: e.link })),
      media: entities.filter((e) => ["photo", "video", "animated_gif"].includes(String(e.type))).map((e) => ({
        type: e.type, media_url_https: e.type === "photo" ? e.link || e.preview : e.preview,
      })),
    },
  };
}

async function fetchTweetById(tweetId: string, apiKey: TwitterReader): Promise<Record<string, unknown>> {
  if (!tweetId) {
    throw new ApiError(400, "Missing tweet_id");
  }
  if (!apiKey) {
    throw new ApiError(400, "Missing Twitter API key");
  }
  if (typeof apiKey !== "string") {
    const tweet = await readSorsa("tweet-info", tweetId, apiKey.sorsaKey);
    if (tweet.id !== tweetId) throw new ApiError(404, "Tweet not found");
    return toQuoteItem(tweet);
  }
  const data = await fetchJson(`https://api.twitterapi.io/twitter/tweets?tweet_ids=${encodeURIComponent(tweetId)}`, {
    headers: {
      "X-API-Key": apiKey,
      "User-Agent": "TweetQuote/2.0",
    },
  });
  const tweet = Array.isArray(data.tweets) ? data.tweets[0] : null;
  if (!tweet || typeof tweet !== "object") {
    throw new ApiError(404, "Tweet not found");
  }
  const t = tweet as Record<string, unknown>;
  const ext = t.extendedEntities ?? t.extended_entities;
  const extMedia =
    ext && typeof ext === "object" && Array.isArray((ext as Record<string, unknown>).media)
      ? ((ext as Record<string, unknown>).media as unknown[]).length
      : 0;
  const legacy = t.legacy as Record<string, unknown> | undefined;
  const legacyExt = legacy?.extended_entities ?? legacy?.extendedEntities;
  const legacyMedia =
    legacyExt && typeof legacyExt === "object" && Array.isArray((legacyExt as Record<string, unknown>).media)
      ? ((legacyExt as Record<string, unknown>).media as unknown[]).length
      : 0;
  logger.debug("twitter", `fetchTweetById ${tweetId}`, {
    topKeys: Object.keys(t),
    extendedMediaCount: extMedia,
    legacyExtendedMediaCount: legacyMedia,
  });
  if (apiEnv.twitterLogFullTweetJson) {
    const redacted = redactForLog(t) as Record<string, unknown>;
    let pretty = JSON.stringify(redacted, null, 2);
    if (pretty.length > TWITTER_FULL_JSON_LOG_MAX_CHARS) {
      pretty = `${pretty.slice(0, TWITTER_FULL_JSON_LOG_MAX_CHARS)}…`;
    }
    const mediaUrls = summarizeMediaUrlsForLog(t);
    logger.debug(
      "twitter",
      `fetchTweetById ${tweetId} full JSON (redacted, max ${TWITTER_FULL_JSON_LOG_MAX_CHARS} chars)\n${pretty}`,
      {
        prettyChars: pretty.length,
        mediaUrlCount: mediaUrls.length,
        mediaUrls,
      },
    );
  }
  return t;
}

export async function resolveQuoteChain(tweetId: string, apiKey: TwitterReader) {
  const root = await fetchTweetById(tweetId, apiKey);
  const chain: Array<Record<string, unknown>> = [{ ...root, _rel: "root" }];
  const visited = new Set([tweetId]);
  let current = root;

  while (chain.length < MAX_CHAIN_DEPTH) {
    const quoted = typeof current.quoted_tweet === "object" && current.quoted_tweet ? (current.quoted_tweet as Record<string, unknown>) : null;
    const quotedId = cleanText(quoted?.id);
    const replyId = cleanText(current.inReplyToId);
    let nextId = "";
    let relation: "quote" | "reply" = "quote";

    if (quotedId && !visited.has(quotedId)) {
      nextId = quotedId;
      relation = "quote";
    } else if (replyId && !visited.has(replyId)) {
      nextId = replyId;
      relation = "reply";
    }

    if (!nextId) {
      break;
    }

    visited.add(nextId);
    // Always fetch by id so we get full payloads (extendedEntities / media). Embedded
    // `quoted_tweet` objects are often truncated and omit media.
    const nextTweet = { ...(await fetchTweetById(nextId, apiKey)), _rel: relation } as Record<string, unknown>;
    chain.push(nextTweet);
    current = nextTweet;
  }

  return chain;
}

async function fetchArticleByTweetId(tweetId: string, apiKey: TwitterReader) {
  if (!tweetId || !apiKey) {
    return null;
  }
  try {
    if (typeof apiKey !== "string") {
      const article = await readSorsa("article", tweetId, apiKey.sorsaKey);
      const text = cleanText(article.full_text);
      return normalizeArticlePayload({
        preview_text: article.preview_text,
        cover_media_img_url: article.cover_image_url,
        contents: text ? [{ type: "unstyled", text }] : [],
      });
    }
    const response = await fetch(`https://api.twitterapi.io/twitter/article?tweet_id=${encodeURIComponent(tweetId)}`, {
      headers: {
        "X-API-Key": apiKey,
        "User-Agent": "TweetQuote/2.0",
      },
    });
    const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok || data.status === "failed") {
      logger.debug("twitter", `fetchArticleByTweetId ${tweetId} skipped`, {
        httpStatus: response.status,
        message: typeof data.message === "string" ? data.message : "",
      });
      return null;
    }
    const article = normalizeArticlePayload(data.article);
    if (article) {
      logger.debug("twitter", `fetchArticleByTweetId ${tweetId}`, {
        blockCount: article.blocks.length,
        hasCover: Boolean(article.coverUrl),
        titlePreview: article.title.slice(0, 80),
      });
    }
    return article;
  } catch (error) {
    logger.debug("twitter", `fetchArticleByTweetId ${tweetId} error`, { error: String(error) });
    return null;
  }
}

export async function enrichChainWithArticles(chain: Array<Record<string, unknown>>, apiKey: TwitterReader) {
  const candidates = chain
    .map((item) => ({ item, tweetId: detectArticleTweetId(item) }))
    .filter((entry): entry is { item: Record<string, unknown>; tweetId: string } => Boolean(entry.tweetId));

  if (candidates.length === 0) {
    return 0;
  }

  const results = await Promise.all(
    candidates.map(async ({ item, tweetId }) => {
      const article = await fetchArticleByTweetId(tweetId, apiKey);
      if (!article) {
        return 0;
      }
      item._article = article;
      return 1;
    }),
  );

  return results.reduce<number>((sum, count) => sum + count, 0);
}

export async function translateWithGoogle(text: string, targetLanguage: string): Promise<TranslationArtifact> {
  logger.debug("google", `Translating text (${text.length} chars) → ${targetLanguage}`);
  const start = Date.now();
  const params = new URLSearchParams({
    client: "gtx",
    sl: "auto",
    tl: targetLanguage,
    dt: "t",
    q: text,
  });
  const raw = await fetch(`https://translate.googleapis.com/translate_a/single?${params.toString()}`, {
    headers: {
      "User-Agent": "Mozilla/5.0 TweetQuote",
    },
  });
  const data = (await raw.json().catch(() => [])) as unknown[];
  if (!raw.ok) {
    logger.error("google", `Translation failed with status ${raw.status}`);
    throw new ApiError(raw.status, "Google translation failed");
  }
  const translated = Array.isArray(data[0]) ? (data[0] as Array<[string]>).map((item) => item[0]).join("") : "";
  logger.debug("google", `Translation done (${Date.now() - start}ms)`, {
    inputLength: text.length,
    outputLength: translated.length,
    preview: translated.slice(0, 80),
  });
  return translationArtifactSchema.parse({
    provider: "google",
    status: "success",
    language: targetLanguage,
    text: translated,
    annotations: [],
    updatedAt: new Date().toISOString(),
    version: 1,
  });
}

function clampAnnotations(raw: unknown, translatedText: string) {
  if (!Array.isArray(raw) || !translatedText) {
    return [];
  }
  const items = raw
    .map((item) => {
      try {
        const parsed = annotationSchema.parse(item);
        return translatedText.includes(parsed.term) ? parsed : null;
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  return items.slice(0, MAX_ANNOTATIONS);
}

export async function translateWithAi(
  text: string,
  targetLanguage: string,
  overrides?: { aiApiKey?: string; aiBaseUrl?: string; aiModel?: string },
): Promise<TranslationArtifact> {
  const aiApiKey = overrides?.aiApiKey || apiEnv.aiApiKey;
  const aiBaseUrl = overrides?.aiBaseUrl || apiEnv.aiBaseUrl;
  const aiModel = overrides?.aiModel || apiEnv.aiModel;

  logger.debug("ai", `AI translate request`, {
    textLength: text.length,
    targetLanguage,
    model: aiModel,
    baseUrlHost: (() => { try { return new URL(aiBaseUrl).hostname; } catch { return aiBaseUrl; } })(),
    keySource: overrides?.aiApiKey ? "client" : "server",
  });

  if (!aiApiKey) {
    logger.error("ai", "Missing AI API key — neither client nor server key provided");
    throw new ApiError(400, "Missing AI API key");
  }

  const langName = targetLanguage.includes("zh") ? "中文" : "English";
  const prompt = [
    "You are a professional translator for Twitter/X posts.",
    `Translate into ${langName}. Keep the wording natural, faithful, and easy to read.`,
    "",
    "Annotation rules (STRICT):",
    `- Maximum ${MAX_ANNOTATIONS} annotations total per item, and 0 annotations is allowed.`,
    "- ONLY annotate niche technical jargon, obscure acronyms, cultural references, or subculture slang that a general reader would likely miss.",
    "- NEVER annotate common tech words, well-known companies, everyday vocabulary, or terms shorter than 2 characters.",
    "- The term field must be the EXACT substring appearing in the translated text.",
    `- explanation must be concise and written in ${langName}.`,
    "",
    `Source text:\n"""${text}"""`,
    "",
    "Respond ONLY in valid JSON:",
    '{"translation":"full translated text","annotations":[{"term":"exact translated substring","original":"source term","type":"academic|slang|idiom|cultural|technical|reference","explanation":"concise explanation"}]}',
  ].join("\n");

  const payload = {
    model: aiModel,
    temperature: 0.2,
    response_format: { type: "json_object" },
    messages: [
      { role: "system", content: "You are a helpful translation assistant." },
      { role: "user", content: prompt },
    ],
  };

  const endpoint = `${aiBaseUrl.replace(/\/$/, "")}/chat/completions`;
  logger.debug("ai", `Calling LLM API`, { endpoint, model: aiModel });
  const start = Date.now();

  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${aiApiKey}`,
    },
    body: JSON.stringify(payload),
  });
  const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  const elapsed = Date.now() - start;

  if (!response.ok) {
    logger.error("ai", `LLM API returned ${response.status} (${elapsed}ms)`, {
      detail: safeJsonForLog(data, 400),
    });
    throw new ApiError(response.status, "AI translation failed", safeJsonForLog(data, 400));
  }

  logger.debug("ai", `LLM API responded (${elapsed}ms)`, {
    model: aiModel,
    usage: data.usage,
  });

  const content = ((data.choices as Array<Record<string, unknown>> | undefined)?.[0]?.message as Record<string, unknown> | undefined)
    ?.content;
  let parsed: Record<string, unknown> = {};
  if (typeof content === "string") {
    try {
      parsed = JSON.parse(content) as Record<string, unknown>;
    } catch {
      logger.error("ai", "LLM returned invalid JSON", { contentPreview: content.slice(0, 200) });
      throw new ApiError(502, "AI translation returned invalid JSON", content.slice(0, 400));
    }
  }
  const translation = cleanText(parsed.translation);
  if (!translation) {
    logger.error("ai", "LLM response missing 'translation' field", { parsedKeys: Object.keys(parsed) });
    throw new ApiError(502, "AI translation missing translation field");
  }

  logger.debug("ai", `AI translate done (${elapsed}ms)`, {
    inputLength: text.length,
    outputLength: translation.length,
    annotationCount: Array.isArray(parsed.annotations) ? parsed.annotations.length : 0,
    preview: translation.slice(0, 80),
  });

  return translationArtifactSchema.parse({
    provider: "ai",
    status: "success",
    language: targetLanguage,
    text: translation,
    annotations: clampAnnotations(parsed.annotations, translation),
    updatedAt: new Date().toISOString(),
    version: 1,
  });
}

export async function translateText(
  provider: TranslationProvider,
  text: string,
  targetLanguage: string,
  overrides?: { aiApiKey?: string; aiBaseUrl?: string; aiModel?: string },
) {
  logger.debug("translate", `translateText called`, { provider, textLength: text.length, targetLanguage });
  if (provider === "ai") {
    return translateWithAi(text, targetLanguage, overrides);
  }
  if (provider === "google") {
    return translateWithGoogle(text, targetLanguage);
  }
  logger.warn("translate", `No-op translation — provider is "${provider}"`);
  return translationArtifactSchema.parse({
    provider: "none",
    status: "idle",
    language: targetLanguage,
    text: "",
    annotations: [],
    version: 0,
  });
}

export async function translateBatch(
  provider: TranslationProvider,
  items: TranslationBatchItem[],
  targetLanguage: string,
  overrides?: { aiApiKey?: string; aiBaseUrl?: string; aiModel?: string },
) {
  logger.info("translate", `translateBatch: ${items.length} items via "${provider}"`, { targetLanguage });
  const start = Date.now();
  const results = await Promise.all(
    items.map(async (item, idx) => {
      logger.debug("translate", `  batch item ${idx + 1}/${items.length} (id=${item.id})`);
      const artifact = await translateText(provider, item.text, targetLanguage, overrides);
      logger.debug("translate", `  batch item ${idx + 1}/${items.length} done`);
      return { id: item.id, artifact };
    }),
  );
  logger.info("translate", `translateBatch done: ${items.length} items in ${Date.now() - start}ms`);
  return results;
}

export async function buildDocumentFromQuoteRequest(request: QuoteFetchRequest, quota = createDefaultQuota()): Promise<{
  document: QuoteDocument;
  quota: ReturnType<typeof createDefaultQuota>;
  articleFetches: number;
  layers: Array<{
    index: number;
    relation: "root" | "quote" | "reply";
    authorName: string;
    authorHandle: string;
    tweetId: string;
  }>;
}> {
  const tweetId = extractTweetId(request.tweetUrl || request.tweetId || "");
  if (!tweetId) {
    throw new ApiError(400, "Missing or invalid tweetUrl/tweetId");
  }

  const apiKey = request.apiKey || (apiEnv.sorsaApiKey ? { sorsaKey: apiEnv.sorsaApiKey } : apiEnv.twitterApiKey);
  const chain = await resolveQuoteChain(tweetId, apiKey);
  const articleFetches = await enrichChainWithArticles(chain, apiKey);
  const document = normalizeLegacyRenderItems(chain, request.source);
  const translatedNodes = await Promise.all(
    document.nodes.map(async (node) => {
      const textToTranslate = getTranslatableNodeText(node);
      if (
        !textToTranslate ||
        request.translationProvider === "none" ||
        isAlreadyInLanguage(textToTranslate, request.targetLanguage)
      ) {
        return node;
      }
      const artifact = await translateText(request.translationProvider, textToTranslate, request.targetLanguage, {
        aiApiKey: request.aiApiKey,
        aiBaseUrl: request.aiBaseUrl,
        aiModel: request.aiModel,
      });
      return quoteNodeSchema.parse({
        ...node,
        translation: request.includeAnnotations ? artifact : { ...artifact, annotations: [] },
      });
    }),
  );

  return {
    document: quoteDocumentSchema.parse({
      ...document,
      renderSpec: {
        ...document.renderSpec,
        language: request.targetLanguage,
        translationProvider: request.translationProvider,
        includeAnnotations: request.includeAnnotations,
      },
      nodes: translatedNodes,
      updatedAt: new Date().toISOString(),
    }),
    quota,
    articleFetches,
    layers: translatedNodes.map((node, index) => ({
      index,
      relation: node.relation,
      authorName: node.author.name,
      authorHandle: node.author.handle,
      tweetId: node.sourceTweetId,
    })),
  };
}
