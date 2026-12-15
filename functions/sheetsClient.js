export const DEFAULT_GAS_TIMEOUT_MS = 25_000;

/**
 * Dispatch a single outbox event to Google Apps Script with event_id for idempotency.
 */
export async function dispatchToGoogleSheets(
  event,
  {
    appsScriptUrl,
    appsScriptSecret,
    timeoutMs = DEFAULT_GAS_TIMEOUT_MS,
    fetchImpl = fetch
  } = {}
) {
  if (!appsScriptUrl || !appsScriptSecret) {
    return {
      ok: false,
      retryable: false,
      error: 'APPS_SCRIPT_URL or APPS_SCRIPT_SECRET is not configured.'
    };
  }

  if (!event?.gas_action) {
    return {
      ok: true,
      deduplicated: false,
      skipped: true
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const body = {
      ...(event.payload || {}),
      secret: appsScriptSecret,
      action: event.gas_action,
      event_id: event.event_id,
      aggregate_id: event.aggregate_id
    };

    const response = await fetchImpl(appsScriptUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal
    });

    const text = await response.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }

    if (!response.ok) {
      const retryableHttp = response.status === 408 || response.status === 425 || response.status === 429 || response.status >= 500;
      return {
        ok: false,
        retryable: retryableHttp,
        error: parsed?.error || `Apps Script HTTP ${response.status}`
      };
    }

    if (!parsed || parsed.success !== true) {
      return {
        ok: false,
        retryable: parsed?.retryable !== undefined ? Boolean(parsed.retryable) : true,
        error: parsed?.error || 'Apps Script returned failure without error message.'
      };
    }

    return {
      ok: true,
      deduplicated: Boolean(parsed.deduplicated),
      recovered: Boolean(parsed.recovered),
      data: parsed.data ?? null
    };
  } catch (err) {
    const isAbort = err?.name === 'AbortError';
    return {
      ok: false,
      retryable: true,
      error: isAbort ? `Apps Script request timed out after ${timeoutMs}ms` : (err?.message || String(err))
    };
  } finally {
    clearTimeout(timer);
  }
}
