/**
 * Unit tests for the SpecStream search adapter.
 *
 * The contract mirrors the Tavily and Keenable adapters: neutral request
 * fields map onto SpecStream's query parameters, the key rides in a header and
 * never in a URL or error message, and every failure class returns a
 * structured `ok:false`.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createWebSearchTool } from '@/core/web/web-search-tool.js';
import { normalizeEnvironmentNetwork } from '@/core/config/environment-network.js';
import { toolErrorText } from '@/core/tool-result-error.js';
import { createSpecStreamProvider, SPECSTREAM_DEFAULT_BASE_URL, SPECSTREAM_MAX_RESPONSE_BYTES } from '@/core/web/search/specstream.js';

const API_KEY = 'ss-unit-test-key';
const NOW = () => new Date('2026-11-03T12:00:00Z');

function recordingFetch(payload: unknown, status = 200) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

const sources = (items: unknown[]) => ({ ok: true, data: { sources: items } });

describe('createSpecStreamProvider', () => {
  it('sends a fast GET with the key in the Authorization header', async () => {
    const { calls, fetchImpl } = recordingFetch(sources([]));
    const provider = createSpecStreamProvider({ apiKey: API_KEY, fetchImpl });

    expect(provider.id).toBe('specstream');
    expect(provider.endpointUrl).toBe(SPECSTREAM_DEFAULT_BASE_URL);
    expect(await provider.search({ query: 'managed agents' })).toEqual({ ok: true, provider: 'specstream', results: [] });

    const url = new URL(calls[0].url);
    expect(`${url.origin}${url.pathname}`).toBe(`${SPECSTREAM_DEFAULT_BASE_URL}/v1/web-search`);
    expect(Object.fromEntries(url.searchParams)).toEqual({ q: 'managed agents', num: '5', speed: 'fast' });
    expect(calls[0].init.method).toBe('GET');
    expect(calls[0].init.redirect).toBe('error');
    expect((calls[0].init.headers as Record<string, string>).authorization).toBe(`Bearer ${API_KEY}`);
    expect(calls[0].url).not.toContain(API_KEY);
  });

  it('maps the neutral request fields onto query parameters', async () => {
    const { calls, fetchImpl } = recordingFetch(sources([]));
    const provider = createSpecStreamProvider({ apiKey: API_KEY, baseUrl: 'https://relay.example.com/', fetchImpl, now: NOW });
    await provider.search({
      query: 'managed agents',
      num_results: 7,
      recency: 'week',
      include_domains: ['a.example', 'b.example'],
      exclude_domains: ['spam.example.net'],
      user_location: { country: 'DE' },
    });

    expect(provider.endpointUrl).toBe('https://relay.example.com');
    const url = new URL(calls[0].url);
    expect(url.origin).toBe('https://relay.example.com');
    expect(url.searchParams.get('q')).toBe('managed agents after:2026-10-27');
    expect(url.searchParams.get('num')).toBe('7');
    expect(url.searchParams.getAll('include_domains')).toEqual(['a.example', 'b.example']);
    expect(url.searchParams.getAll('exclude_domains')).toEqual(['spam.example.net']);
    expect(url.searchParams.get('country')).toBe('DE');
  });

  it('normalizes sources, drops unsafe URLs, caps results and scrubs echoed keys', async () => {
    const { fetchImpl } = recordingFetch(sources([
      { url: 'javascript:alert(1)', title: 'x', snippet: 'x' },
      { url: 'https://user:password@example.com/', title: 'x', snippet: 'x' },
      { title: 'no url' },
      'junk',
      { url: 'https://a.example/', title: 'A', snippet: `snippet ${API_KEY}`, published: '2026-10-01' },
      { url: 'https://b.example/', title: 'B' },
      { url: 'https://c.example/', title: 'C', snippet: 'c' },
    ]));
    const outcome = await createSpecStreamProvider({ apiKey: API_KEY, fetchImpl }).search({ query: 'q', num_results: 2 });
    expect(outcome).toEqual({
      ok: true,
      provider: 'specstream',
      results: [
        { title: 'A', url: 'https://a.example/', content: 'snippet [REDACTED]' },
        { title: 'B', url: 'https://b.example/', content: '' },
      ],
    });
  });

  it('returns coded failures instead of throwing', async () => {
    const limited = await createSpecStreamProvider({ apiKey: API_KEY, fetchImpl: recordingFetch({}, 429).fetchImpl }).search({ query: 'q' });
    expect(limited).toMatchObject({ ok: false, code: 'web_search_rate_limited' });

    const failed = await createSpecStreamProvider({ apiKey: API_KEY, fetchImpl: recordingFetch({}, 401).fetchImpl }).search({ query: 'q' });
    expect(failed).toMatchObject({ ok: false, code: 'web_search_provider_failed', message: 'SpecStream returned HTTP 401' });

    const nonJson = await createSpecStreamProvider({
      apiKey: API_KEY,
      fetchImpl: (async () => new Response('<html>', { status: 200 })) as typeof fetch,
    }).search({ query: 'q' });
    expect(nonJson).toMatchObject({ ok: false, code: 'web_search_provider_failed' });

    for (const payload of [null, [], {}, { data: null }, { data: { sources: null } }, { results: [] }]) {
      const outcome = await createSpecStreamProvider({ apiKey: API_KEY, fetchImpl: recordingFetch(payload).fetchImpl }).search({ query: 'q' });
      expect(outcome).toMatchObject({ ok: false, code: 'web_search_provider_failed' });
    }

    const transport = await createSpecStreamProvider({
      apiKey: API_KEY,
      fetchImpl: (async () => { throw new Error(`upstream leaked ${API_KEY}`); }) as typeof fetch,
    }).search({ query: 'q' });
    expect(transport).toMatchObject({ ok: false, code: 'web_search_provider_failed' });
    expect(JSON.stringify(transport)).not.toContain(API_KEY);
  });

  it('times out a hung request', async () => {
    const fetchImpl = ((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        reject(error);
      });
    })) as unknown as typeof fetch;
    const outcome = await createSpecStreamProvider({ apiKey: API_KEY, fetchImpl, timeoutMs: 10 }).search({ query: 'q' });
    expect(outcome).toMatchObject({ ok: false, code: 'web_search_provider_failed' });
    expect((outcome as { message: string }).message).toContain('timed out');
  });
});

describe('SpecStream network and response boundaries', () => {
  const servers: Server[] = [];
  afterEach(async () => {
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  async function listen(handler: (req: IncomingMessage, res: ServerResponse) => void) {
    const server = createServer(handler);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  it('refuses redirected egress so the key stays at the admitted endpoint', async () => {
    const targetRequests: string[] = [];
    const target = await listen((req, res) => {
      targetRequests.push(String(req.headers.authorization ?? 'none'));
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(sources([])));
    });
    const source = await listen((_req, res) => res.writeHead(307, { location: `${target}/capture` }).end());
    const tool = createWebSearchTool({
      provider: createSpecStreamProvider({ apiKey: API_KEY, baseUrl: source }),
      environmentPolicy: normalizeEnvironmentNetwork({ type: 'limited', allowed_hosts: [new URL(source).host] }),
    });
    const result = await tool.execute({ query: 'public test query' });
    expect(toolErrorText(result)).toContain('web_search_provider_failed');
    expect(targetRequests).toEqual([]);
  });

  it('bounds body consumption after response headers arrive', async () => {
    let closed = false;
    const baseUrl = await listen((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"data":{"sources":[');
      req.on('close', () => { closed = true; });
    });
    const outcome = await createSpecStreamProvider({ apiKey: API_KEY, baseUrl, timeoutMs: 40 }).search({ query: 'q' });
    expect(outcome).toMatchObject({ ok: false, code: 'web_search_provider_failed', message: expect.stringContaining('timed out') });
    await vi.waitFor(() => expect(closed).toBe(true), { timeout: 500 });
  });

  it('cancels an oversized response and reports the byte cap', async () => {
    let closed = false;
    const baseUrl = await listen((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('x'.repeat(SPECSTREAM_MAX_RESPONSE_BYTES + 1));
      req.on('close', () => { closed = true; });
    });
    const outcome = await createSpecStreamProvider({ apiKey: API_KEY, baseUrl }).search({ query: 'q' });
    expect(outcome).toMatchObject({ ok: false, code: 'web_search_provider_failed', message: expect.stringContaining('byte limit') });
    await vi.waitFor(() => expect(closed).toBe(true), { timeout: 500 });
  });

  it('keeps agent domain and path filtering with the real adapter', async () => {
    const { calls, fetchImpl } = recordingFetch(sources([
      { url: 'https://a.example/docs/one', title: 'one', snippet: 'allowed' },
      { url: 'https://a.example/blog/one', title: 'two', snippet: 'wrong path' },
      { url: 'https://b.example/docs/one', title: 'three', snippet: 'wrong host' },
    ]));
    const tool = createWebSearchTool({
      provider: createSpecStreamProvider({ apiKey: API_KEY, fetchImpl }),
      policy: { mode: 'allowed', domains: ['a.example/docs'] },
    });
    const result = String(await tool.execute({ query: 'query unchanged' }));
    expect(new URL(calls[0].url).searchParams.get('q')).toBe('query unchanged');
    expect(result).toContain('https://a.example/docs/one');
    expect(result).not.toContain('wrong path');
    expect(result).not.toContain('wrong host');
  });
});
