/**
 * SpecStream adapter for the provider-neutral search contract.
 *
 * One `GET {baseUrl}/v1/web-search` on the fast tier (`speed=fast`: engine
 * results with snippets, no generated answer). The key rides in the
 * `Authorization: Bearer` header, never in the URL or an error message; the
 * query parameters carry only the search itself.
 *
 * Request mapping: `num_results` → `num`; `include_domains` and
 * `exclude_domains` → the repeated parameters of the same names; `recency` →
 * an `after:YYYY-MM-DD` query operator, which SpecStream holds on every result;
 * `user_location.country` → `country`. Path-suffix domain entries stay with the
 * tool's `filterByDomainPolicy`. Results come from `data.sources`, with
 * `snippet` → `content`. A `429` becomes `web_search_rate_limited`, every other
 * transport or HTTP failure `web_search_provider_failed`, so the tool never
 * throws.
 */

import type { SearchProvider, WebSearchOutcome, WebSearchRecency, WebSearchRequest, WebSearchResultItem } from './types.js';

export const SPECSTREAM_DEFAULT_BASE_URL = 'https://api.specstream.ai';
export const SPECSTREAM_TIMEOUT_MS = 30_000;
export const SPECSTREAM_MAX_RESPONSE_BYTES = 1_000_000;

const RECENCY_DAYS: Record<WebSearchRecency, number> = { day: 1, week: 7, month: 31, year: 366 };

export interface SpecStreamProviderOptions {
  apiKey: string;
  /** Defaults to the vendor endpoint; overridable for a relay or tests. */
  baseUrl?: string;
  /** Injectable fetch seam for tests; the override changes nothing else. */
  fetchImpl?: typeof fetch;
  /** Injectable timeout for tests; production callers get the default. */
  timeoutMs?: number;
  /** Injectable clock for the recency mapping in tests. */
  now?: () => Date;
}

export function createSpecStreamProvider(options: SpecStreamProviderOptions): SearchProvider {
  const baseUrl = (options.baseUrl ?? SPECSTREAM_DEFAULT_BASE_URL).replace(/\/+$/, '');
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? SPECSTREAM_TIMEOUT_MS;
  const now = options.now ?? (() => new Date());
  const apiKey = options.apiKey;

  return {
    id: 'specstream',
    endpointUrl: baseUrl,
    async search(request: WebSearchRequest): Promise<WebSearchOutcome> {
      const limit = request.num_results ?? 5;
      let query = request.query;
      if (request.recency) {
        const since = new Date(now().getTime() - RECENCY_DAYS[request.recency] * 86_400_000);
        query = `${query} after:${since.toISOString().slice(0, 10)}`;
      }
      const params = new URLSearchParams({ q: query, num: String(limit), speed: 'fast' });
      for (const domain of request.include_domains ?? []) params.append('include_domains', domain);
      for (const domain of request.exclude_domains ?? []) params.append('exclude_domains', domain);
      if (request.user_location?.country) params.set('country', request.user_location.country);

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let response: Response | undefined;
      try {
        response = await fetchImpl(`${baseUrl}/v1/web-search?${params}`, {
          method: 'GET',
          headers: {
            accept: 'application/json',
            authorization: `Bearer ${apiKey}`,
            'user-agent': 'sandbase-harness-websearch/1.0',
          },
          // The tool admits this endpoint against the Environment policy.
          // Redirects could escape that admission and forward the key.
          redirect: 'error',
          signal: controller.signal,
        });
        if (response.status === 429) {
          return { ok: false, code: 'web_search_rate_limited', message: 'SpecStream rate limit reached' };
        }
        if (!response.ok) {
          return { ok: false, code: 'web_search_provider_failed', message: `SpecStream returned HTTP ${response.status}` };
        }

        const text = await boundedText(response, SPECSTREAM_MAX_RESPONSE_BYTES);
        let payload: unknown;
        try {
          payload = JSON.parse(text);
        } catch {
          return { ok: false, code: 'web_search_provider_failed', message: 'SpecStream returned a non-JSON response' };
        }
        const data = isRecord(payload) ? payload.data : undefined;
        if (!isRecord(data) || !Array.isArray(data.sources)) {
          return { ok: false, code: 'web_search_provider_failed', message: 'SpecStream returned an invalid results response' };
        }
        // A configured vendor secret is not necessarily in the session's
        // vault redactor. Never return it even if a relay echoes it.
        const scrub = (value: string) => apiKey ? value.replaceAll(apiKey, '[REDACTED]') : value;
        const results = data.sources.flatMap((item): WebSearchResultItem[] => {
          if (!isRecord(item) || typeof item.url !== 'string' || !validResultUrl(item.url)) return [];
          return [{
            title: scrub(typeof item.title === 'string' ? item.title : ''),
            url: scrub(item.url),
            content: scrub(typeof item.snippet === 'string' ? item.snippet : ''),
          }];
        }).slice(0, limit);
        return { ok: true, provider: 'specstream', results };
      } catch (error) {
        return {
          ok: false,
          code: 'web_search_provider_failed',
          message: controller.signal.aborted
            ? `SpecStream request timed out after ${timeoutMs}ms`
            : error instanceof ResponseTooLargeError
              ? `SpecStream response exceeds the ${SPECSTREAM_MAX_RESPONSE_BYTES}-byte limit`
              : 'SpecStream request or response failed',
        };
      } finally {
        clearTimeout(timer);
        // Abort unread/error bodies as well as a stalled successful response.
        controller.abort();
        if (response?.body && !response.body.locked) {
          void response.body.cancel().catch(() => {});
        }
      }
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function validResultUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password;
  } catch {
    return false;
  }
}

class ResponseTooLargeError extends Error {}

/** Read a response body with a byte cap; the request deadline remains armed. */
async function boundedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  let complete = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        complete = true;
        break;
      }
      received += value.byteLength;
      if (received > maxBytes) throw new ResponseTooLargeError();
      chunks.push(value);
    }
    return new TextDecoder().decode(Buffer.concat(chunks));
  } finally {
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
