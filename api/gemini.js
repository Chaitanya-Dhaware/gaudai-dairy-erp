/* global process */
import { authenticateRequest } from './_lib/auth.js';

// Maximum payload size matching Vercel Serverless Function request limit (4.5 MB)
const MAX_BODY_BYTES = Math.floor(4.5 * 1024 * 1024);
const RATE_LIMIT_WINDOW_MS = 60 * 1000; // 1 minute
const MAX_REQUESTS_PER_WINDOW = 30; // 30 requests / min / user

// Permitted Gemini models
export const ALLOWED_GEMINI_MODELS = new Set([
  'gemini-3.8-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.5-flash',
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
  'gemini-2.5-pro',
  'gemini-2.0-flash',
  'gemini-2.0-flash-lite',
  'gemini-1.5-flash',
  'gemini-1.5-pro'
]);

// Default model is resolved via GEMINI_MODEL env var if configured.
// NOTE: Verify current Google AI model names and lifecycle status periodically;
// models retired by Google will be rejected by the API.
export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';

function redactSecret(text, secret) {
  if (!text || typeof text !== 'string') return '';
  return secret ? text.split(secret).join('[REDACTED]') : text;
}

// In-memory sliding rate limiter per user UID (fallback)
const rateLimitMap = new Map();

export function checkRateLimitInMemory(uid) {
  const now = Date.now();
  const record = rateLimitMap.get(uid);

  if (!record || now - record.windowStart > RATE_LIMIT_WINDOW_MS) {
    rateLimitMap.set(uid, { count: 1, windowStart: now });
    return true;
  }

  if (record.count >= MAX_REQUESTS_PER_WINDOW) {
    return false;
  }

  record.count += 1;
  return true;
}

/**
 * Enforce rate limiting per user UID.
 * If UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN are set, uses atomic Redis pipeline.
 * Otherwise falls back to in-memory sliding window (per serverless instance, best-effort).
 */
export async function checkRateLimit(uid, deps = {}) {
  const redisUrl = process.env.UPSTASH_REDIS_REST_URL;
  const redisToken = process.env.UPSTASH_REDIS_REST_TOKEN;

  if (redisUrl && redisToken) {
    try {
      const fetchImpl = deps.fetch || fetch;
      // Fixed 1-minute window bucket ensures TTL is not indefinitely reset on sustained traffic
      const windowBucket = Math.floor(Date.now() / RATE_LIMIT_WINDOW_MS);
      const key = `rl:gemini:${uid}:${windowBucket}`;
      const pipelineRes = await fetchImpl(`${redisUrl}/pipeline`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${redisToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify([
          ['INCR', key],
          ['EXPIRE', key, 70]
        ])
      });
      if (pipelineRes.ok) {
        const results = await pipelineRes.json();
        const count = results[0]?.result;
        if (typeof count === 'number') {
          return count <= MAX_REQUESTS_PER_WINDOW;
        }
      }
    } catch {
      // Best-effort fallback to in-memory limiter during Redis outage (documented weaker multi-instance boundary)
    }
  }

  return checkRateLimitInMemory(uid);
}

export function resetRateLimits() {
  rateLimitMap.clear();
}

/**
 * Serverless Gemini AI Proxy Handler
 */
export default async function handler(req, res, deps = {}) {
  if (req.method === 'GET') {
    const geminiApiKey = process.env.GEMINI_API_KEY?.trim();
    const configuredModel = process.env.GEMINI_MODEL?.trim() || DEFAULT_GEMINI_MODEL;
    const isAllowedModel = ALLOWED_GEMINI_MODELS.has(configuredModel);

    if (!geminiApiKey) {
      return res.status(200).json({
        status: 'misconfigured',
        hasApiKey: false,
        configuredModel,
        isAllowedModel,
        error: 'GEMINI_API_KEY is missing from server environment.'
      });
    }

    const fetchImpl = deps.fetch || fetch;
    const probeResult = {
      status: 'ok',
      hasApiKey: true,
      configuredModel,
      isAllowedModel,
      keyValid: false,
      modelFound: false,
      availableFlashModels: [],
      upstreamStatus: null,
      upstreamError: null
    };

    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 10000);
      const listRes = await fetchImpl(
        `https://generativelanguage.googleapis.com/v1beta/models?key=${geminiApiKey}&pageSize=50`,
        { method: 'GET', signal: controller.signal }
      );
      clearTimeout(timeout);

      probeResult.upstreamStatus = listRes.status;
      if (!listRes.ok) {
        const errBody = await listRes.json().catch(() => ({}));
        probeResult.status = 'error';
        probeResult.upstreamError = redactSecret(
          errBody?.error?.message || listRes.statusText || `HTTP ${listRes.status}`,
          geminiApiKey
        );
        return res.status(200).json(probeResult);
      }

      const listData = await listRes.json();
      const modelNames = (listData.models || []).map(m => (m.name || '').replace(/^models\//, ''));
      probeResult.keyValid = true;
      probeResult.availableFlashModels = modelNames.filter(n => n.includes('flash')).slice(0, 15);
      probeResult.modelFound = modelNames.includes(configuredModel);

      if (!probeResult.modelFound) {
        probeResult.status = 'model_not_found';
      }

      // Optional live generateContent probe when ?probe=1 (optionally ?model=...)
      if (req.query?.probe === '1') {
        const probeModel = (req.query?.model && ALLOWED_GEMINI_MODELS.has(req.query.model))
          ? req.query.model
          : configuredModel;
        probeResult.probeModel = probeModel;
        const startMs = Date.now();
        const genCtrl = new AbortController();
        const genTimeout = setTimeout(() => genCtrl.abort(), 20000);
        const genRes = await fetchImpl(
          `https://generativelanguage.googleapis.com/v1beta/models/${probeModel}:generateContent?key=${geminiApiKey}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [{ parts: [{ text: 'Say OK' }] }],
              generationConfig: { maxOutputTokens: 16 }
            }),
            signal: genCtrl.signal
          }
        );
        clearTimeout(genTimeout);
        probeResult.generateMs = Date.now() - startMs;
        probeResult.generateStatus = genRes.status;
        if (!genRes.ok) {
          const genErr = await genRes.json().catch(() => ({}));
          probeResult.generateError = redactSecret(
            genErr?.error?.message || genRes.statusText || `HTTP ${genRes.status}`,
            geminiApiKey
          );
          probeResult.status = 'generate_failed';
        } else {
          probeResult.generateOk = true;
        }
      }
    } catch (err) {
      probeResult.status = 'network_error';
      probeResult.upstreamError = redactSecret(err?.message || 'Request failed', geminiApiKey);
    }

    return res.status(200).json(probeResult);
  }

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST, GET');
    return res.status(405).json({ success: false, error: 'Method Not Allowed' });
  }

  // 1. Authenticate caller (any authenticated, active user)
  const authResult = await authenticateRequest(req, {}, deps);
  if (authResult.error) {
    return res.status(authResult.error.status).json({ success: false, error: authResult.error.message });
  }

  const user = authResult.user;

  // 2. Enforce per-user rate limiting (Upstash Redis or in-memory fallback)
  const isAllowed = await checkRateLimit(user.uid, deps);
  if (!isAllowed) {
    return res.status(429).json({
      success: false,
      error: 'Too many requests. Please wait a minute before sending more AI prompts.'
    });
  }

  // 3. Validate payload size against Vercel's 4.5MB ceiling
  const contentLength = parseInt(req.headers['content-length'] || '0', 10);
  if (contentLength > MAX_BODY_BYTES) {
    return res.status(413).json({
      success: false,
      error: 'Payload Too Large. Maximum allowed size is 4.5MB.'
    });
  }

  const body = req.body;
  if (!body || typeof body !== 'object') {
    return res.status(400).json({ success: false, error: 'Invalid request payload. Expected JSON body.' });
  }

  const { contents, system_instruction, generationConfig, model: requestedModel } = body;
  if (!contents || !Array.isArray(contents) || contents.length === 0) {
    return res.status(400).json({ success: false, error: 'Missing or empty "contents" array in payload.' });
  }

  // 4. Server-side credentials and model resolution
  const geminiApiKey = process.env.GEMINI_API_KEY?.trim();
  if (!geminiApiKey) {
    console.error('Server Configuration Error: GEMINI_API_KEY is missing from environment.');
    return res.status(503).json({
      success: false,
      error: 'AI service is not configured: GEMINI_API_KEY is missing on the server. Please add a valid Gemini API key in Vercel Environment Variables.'
    });
  }

  // Determine model: client requested model or env configuration or default
  const configuredModel = process.env.GEMINI_MODEL?.trim() || DEFAULT_GEMINI_MODEL;
  const targetModel = requestedModel || configuredModel;

  if (!ALLOWED_GEMINI_MODELS.has(targetModel)) {
    return res.status(400).json({
      success: false,
      error: `Invalid or unsupported AI model: "${targetModel}". Allowed models: ${Array.from(ALLOWED_GEMINI_MODELS).join(', ')}.`
    });
  }

  const payload = {
    contents,
    ...(system_instruction ? { system_instruction } : {}),
    ...(generationConfig ? { generationConfig } : {})
  };

  const fetchImpl = deps.fetch || fetch;
  const modelsToTry = [targetModel];
  if (!requestedModel) {
    for (const fallback of ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-2.0-flash']) {
      if (!modelsToTry.includes(fallback)) {
        modelsToTry.push(fallback);
      }
    }
  }

  let lastUpstreamRes = null;
  let lastErrJson = null;
  let lastNetworkErr = null;

  try {
    for (let i = 0; i < modelsToTry.length; i++) {
      const modelId = modelsToTry[i];
      const hasFallback = i < modelsToTry.length - 1;
      const attemptTimeoutMs = hasFallback ? 15000 : 35000;
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelId}:generateContent?key=${geminiApiKey}`;
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), attemptTimeoutMs);

      let upstreamRes;
      try {
        upstreamRes = await fetchImpl(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json'
          },
          body: JSON.stringify(payload),
          signal: controller.signal
        });
      } catch (fetchErr) {
        clearTimeout(timeoutId);
        lastNetworkErr = fetchErr;
        if (fetchErr?.name === 'AbortError' && hasFallback) {
          console.warn(`Gemini model "${modelId}" timed out after ${attemptTimeoutMs}ms; trying fallback model.`);
          continue;
        }
        throw fetchErr;
      } finally {
        clearTimeout(timeoutId);
      }

      if (upstreamRes.ok) {
        const data = await upstreamRes.json();
        return res.status(200).json({ success: true, data });
      }

      lastUpstreamRes = upstreamRes;
      lastErrJson = await upstreamRes.json().catch(() => null);

      // Retry with fallback models if the model itself was not found (404)
      if (upstreamRes.status !== 404) {
        break;
      }
      console.warn(`Gemini model "${modelId}" returned 404; trying next fallback model if available.`);
    }

    if (!lastUpstreamRes && lastNetworkErr) {
      throw lastNetworkErr;
    }

    const upstreamStatus = lastUpstreamRes?.status || 502;
    const errMessage = lastErrJson?.error?.message || '';
    const errStatus = lastErrJson?.error?.status || '';
    const errReason = lastErrJson?.error?.details?.[0]?.reason || '';

    const isInvalidKey =
      errReason === 'API_KEY_INVALID' ||
      /api key not valid|api_key_invalid|api key expired|permission denied|unregistered callers/i.test(errMessage) ||
      upstreamStatus === 401 ||
      upstreamStatus === 403;

    if (isInvalidKey) {
      console.error('Gemini API key error:', upstreamStatus, errStatus || errReason);
      return res.status(503).json({
        success: false,
        error: 'Gemini API key is invalid, expired, or unauthorized. Please update GEMINI_API_KEY in Vercel Environment Variables.'
      });
    }

    let safeMsg = 'AI generation service returned an error.';
    if (lastErrJson?.error?.code === 429 || upstreamStatus === 429) {
      safeMsg = 'AI rate limit or quota exceeded. Please wait a moment and try again.';
    } else if (upstreamStatus === 404) {
      safeMsg = `Configured AI model "${targetModel}" is unavailable. Please check GEMINI_MODEL configuration.`;
    } else if (errStatus === 'INVALID_ARGUMENT') {
      safeMsg = 'Invalid request arguments provided to AI service.';
    }

    return res.status(upstreamStatus >= 500 ? 502 : upstreamStatus).json({
      success: false,
      error: safeMsg
    });
  } catch (err) {
    const isTimeout = err?.name === 'AbortError';
    console.error('Gemini upstream network error:', err?.message);
    return res.status(isTimeout ? 504 : 502).json({
      success: false,
      error: isTimeout
        ? 'AI service timed out. Please try again.'
        : 'Failed to communicate with AI service.'
    });
  }
}
