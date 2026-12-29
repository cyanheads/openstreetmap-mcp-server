/**
 * @fileoverview Tests for the openstreetmap-query-raw tool.
 * @module tests/tools/openstreetmap-query-raw.tool.test
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import {
  createFetchMock,
  createInMemoryStorage,
  createMockContext,
  getEnrichment,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openstreetmapQueryRaw } from '@/mcp-server/tools/definitions/openstreetmap-query-raw.tool.js';
import {
  CACHE_MAX_BYTES,
  CACHE_MAX_ELEMENTS,
  OverpassService,
} from '@/services/overpass/overpass-service.js';
import type { OverpassElement, OverpassResponse } from '@/services/overpass/types.js';
import { contentText as textOf } from '../helpers/content.js';
import {
  type ContractError,
  captureThrown,
  pacerShed,
  wireError,
} from '../helpers/handler-error.js';
import { markdownText } from '../helpers/markdown.js';

// --- service mock --------------------------------------------------------

const mockQuery = vi.fn<(ql: string, ctx: unknown) => Promise<OverpassResponse>>();

// Only the service accessor is stubbed; the module's real constants stay intact,
// so a test can assert the tool's prose against the value it actually describes.
vi.mock('@/services/overpass/overpass-service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/overpass/overpass-service.js')>();
  return { ...actual, getOverpassService: () => ({ query: mockQuery }) };
});

// --- fixtures ------------------------------------------------------------

const peakElement: OverpassElement = {
  type: 'node',
  id: 987654321,
  lat: 47.62,
  lon: -122.35,
  tags: { natural: 'peak', name: 'Mt Rainier', ele: '4392' },
};

const responseWithTimestamp: OverpassResponse = {
  version: 0.6,
  osm3s: { timestamp_osm_base: '2025-03-01T12:00:00Z' },
  elements: [peakElement],
};

const responseWithoutTimestamp: OverpassResponse = {
  version: 0.6,
  elements: [peakElement],
};

/**
 * The public endpoint's verbatim HTTP 400 document for a malformed query: 977
 * bytes whose `<strong>Error</strong>` lines name each syntax fault and its line
 * number. The service captures it in full (#45), so this is the body the handler
 * now receives rather than a 500-byte prefix that stopped short of the first
 * `Error` at byte 502.
 */
const OVERPASS_400_XHTML_BODY = `${[
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Strict//EN"',
  '    "http://www.w3.org/TR/xhtml1/DTD/xhtml1-strict.dtd">',
  '<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="en" lang="en">',
  '<head>',
  '  <meta http-equiv="content-type" content="text/html; charset=utf-8" lang="en"/>',
  '  <title>OSM3S Response</title>',
  '</head>',
  '<body>',
  '',
  '<p>The data included in this document is from www.openstreetmap.org. The data is made available under ODbL.</p>',
  '<p><strong style="color:#FF0000">Error</strong>: line 1: parse error: Left ( not closed. </p>',
  `<p><strong style="color:#FF0000">Error</strong>: line 1: parse error: ')' expected - ';' found. </p>`,
  '<p><strong style="color:#FF0000">Error</strong>: line 1: parse error: Unexpected end of input. </p>',
  '<p><strong style="color:#FF0000">Error</strong>: line 1: parse error: Unknown query clause </p>',
  '<p><strong style="color:#FF0000">Error</strong>: line 1: parse error: Unexpected end of input. </p>',
  '',
  '</body>',
  '</html>',
].join('\n')}\n`;

/**
 * A 400 from something that is not Overpass — a reverse proxy or a misconfigured
 * mirror. There is no error line to extract at any body limit, so the handler has
 * to keep the bare status message rather than appending page boilerplate.
 */
const NON_OVERPASS_400_BODY =
  '<html><head><title>400 Bad Request</title></head><body><center><h1>400 Bad Request</h1></center><hr><center>nginx</center></body></html>';

/** Overpass states the cause of a 5xx in the same `Error:` shape as a 400. */
const OVERPASS_504_BODY = [
  '<p>The data included in this document is from www.openstreetmap.org.</p>',
  '<p><strong style="color:#FF0000">Error</strong>: runtime error: Dispatcher_Client::request_read_and_idx::timeout. Probably the server is overloaded. </p>',
].join('\n');

const VALID_QUERY =
  '[out:json][timeout:15];node["natural"="peak"](47.5,-122.5,47.7,-122.2);out body;';
const QUERY_WITHOUT_TIMEOUT =
  '[out:json];node["natural"="peak"](47.5,-122.5,47.7,-122.2);out body;';

// -------------------------------------------------------------------------

describe('openstreetmapQueryRaw', () => {
  beforeEach(() => {
    mockQuery.mockReset().mockResolvedValue(responseWithTimestamp);
  });

  it('settles a successful upstream return after caller cancellation as RequestCancelled', async () => {
    const controller = new AbortController();
    mockQuery.mockImplementationOnce(async () => {
      controller.abort('caller withdrew [query]*');
      return responseWithTimestamp;
    });
    const result = await runToolContract(
      openstreetmapQueryRaw,
      { query: VALID_QUERY },
      {
        context: { signal: controller.signal },
      },
    );
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.RequestCancelled, message: 'caller withdrew [query]*' },
    });
    expect(markdownText(textOf(result.content))).toContain('caller withdrew [query]*');
    expect(result.structuredContent).not.toHaveProperty('elements');
  });

  describe('happy path', () => {
    it('returns raw elements from a valid query', async () => {
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryRaw.errors });
      const input = openstreetmapQueryRaw.input.parse({ query: VALID_QUERY });
      const result = await openstreetmapQueryRaw.handler(input, ctx);

      expect(result.total_elements).toBe(1);
      expect(result.elements).toHaveLength(1);
      expect(result.elements[0]).toMatchObject({ type: 'node', id: 987654321 });
      expect(result.data_timestamp).toBe('2025-03-01T12:00:00Z');
      expect(result.attribution).toContain('OpenStreetMap');

      const enrichment = getEnrichment(ctx);
      expect(enrichment.effectiveQuery).toContain('[out:json]');
      expect(enrichment.notice).toBeUndefined();
    });

    it('injects [timeout:N] when query lacks a timeout directive', async () => {
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryRaw.errors });
      const input = openstreetmapQueryRaw.input.parse({
        query: QUERY_WITHOUT_TIMEOUT,
        timeout_seconds: 45,
      });
      await openstreetmapQueryRaw.handler(input, ctx);

      const calledQuery = mockQuery.mock.calls[0]?.[0] as string;
      expect(calledQuery).toContain('[timeout:45]');
    });

    it('does not inject timeout when query already includes [timeout:]', async () => {
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryRaw.errors });
      const input = openstreetmapQueryRaw.input.parse({ query: VALID_QUERY });
      await openstreetmapQueryRaw.handler(input, ctx);

      const calledQuery = mockQuery.mock.calls[0]?.[0] as string;
      // Should preserve the original timeout, not add a second one
      expect(calledQuery.match(/\[timeout:/g)).toHaveLength(1);
    });

    it('handles multiple elements', async () => {
      const elements: OverpassElement[] = Array.from({ length: 5 }, (_, i) => ({
        type: 'node' as const,
        id: i + 1,
        lat: 47.6 + i * 0.01,
        lon: -122.3,
        tags: { natural: 'peak' },
      }));
      mockQuery.mockResolvedValue({ ...responseWithTimestamp, elements });
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryRaw.errors });
      const input = openstreetmapQueryRaw.input.parse({ query: VALID_QUERY });
      const result = await openstreetmapQueryRaw.handler(input, ctx);
      expect(result.total_elements).toBe(5);
      expect(result.elements).toHaveLength(5);
    });
  });

  describe('enrichment', () => {
    it('echoes the effective query (with injected timeout)', async () => {
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryRaw.errors });
      const input = openstreetmapQueryRaw.input.parse({
        query: QUERY_WITHOUT_TIMEOUT,
        timeout_seconds: 45,
      });
      await openstreetmapQueryRaw.handler(input, ctx);
      const enrichment = getEnrichment(ctx);
      expect(enrichment.effectiveQuery).toContain('[timeout:45]');
    });

    it('sets notice when no elements are returned', async () => {
      mockQuery.mockResolvedValue({ ...responseWithTimestamp, elements: [] });
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryRaw.errors });
      const input = openstreetmapQueryRaw.input.parse({ query: VALID_QUERY });
      await openstreetmapQueryRaw.handler(input, ctx);
      const enrichment = getEnrichment(ctx);
      expect(enrichment.notice).toBeDefined();
      expect(enrichment.notice).toContain('No elements returned');
    });
  });

  describe('missing timestamp', () => {
    it('omits data_timestamp when osm3s is absent', async () => {
      mockQuery.mockResolvedValue(responseWithoutTimestamp);
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryRaw.errors });
      const input = openstreetmapQueryRaw.input.parse({ query: VALID_QUERY });
      const result = await openstreetmapQueryRaw.handler(input, ctx);
      expect(result.data_timestamp).toBeUndefined();
    });
  });

  describe('error paths', () => {
    it('preflight: missing [out:json] carries the query_error recovery hint (#16)', async () => {
      // No [out:json] — hits the LOCAL preflight branch, not the service catch handler
      // (mockQuery is never reached).
      const err = await wireError(
        openstreetmapQueryRaw,
        { query: 'node["amenity"="cafe"](around:100,47.6205,-122.3493);out body;' },
        { tenantId: 'test' },
      );
      expect(err.data.reason).toBe('query_error');
      // The declared hint reaches both surfaces: structuredContent's data.recovery.hint, and
      // the "Recovery:" line in content[] for format()-only clients.
      const contractHint = openstreetmapQueryRaw.errors?.find(
        (entry) => entry.reason === 'query_error',
      )?.recovery;
      expect(contractHint).toBeDefined();
      expect(err.data.recovery?.hint).toBe(contractHint);
      expect(err.text).toContain(`Recovery: ${contractHint}`);
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it.each(['1600 Pennsylvania Ave NW, Washington DC', 'Space Needle, Seattle'])(
      'preflight: sends plain place name or address %j to openstreetmap_search_places (#159)',
      async (query) => {
        const err = await wireError(openstreetmapQueryRaw, { query }, { tenantId: 'test' });
        expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
        expect(err.data.reason).toBe('query_error');
        expect(err.message).toContain('openstreetmap_search_places');
        expect(err.message).not.toContain('Query is missing [out:json]');
        expect(err.data.recovery?.hint).toContain('openstreetmap_search_places');
        expect(err.data.recovery?.hint).toContain('query');
        expect(err.text).toContain('openstreetmap_search_places');
        expect(mockQuery).not.toHaveBeenCalled();
      },
    );

    it.each([
      { label: 'empty string', query: '' },
      { label: 'whitespace only', query: '   ' },
      { label: 'QL with parens and semicolon missing [out:json]', query: 'node(1);out;' },
      { label: 'QL with bracket missing [out:json]', query: 'node["amenity"="cafe"]' },
      { label: 'text containing semicolon', query: 'foo;bar' },
      { label: 'text containing parenthesis', query: 'Seattle (WA)' },
    ])(
      'preflight: keeps the [out:json] error and declared recovery hint for $label (#159)',
      async ({ query }) => {
        const err = await wireError(openstreetmapQueryRaw, { query }, { tenantId: 'test' });
        expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
        expect(err.data.reason).toBe('query_error');
        expect(err.message).toContain('Query is missing [out:json]');
        const contractHint = openstreetmapQueryRaw.errors?.find(
          (entry) => entry.reason === 'query_error',
        )?.recovery;
        expect(err.data.recovery?.hint).toBe(contractHint);
        expect(err.data.recovery?.hint).not.toContain('openstreetmap_search_places');
        expect(mockQuery).not.toHaveBeenCalled();
      },
    );

    it('propagates plain service errors without remapping', async () => {
      mockQuery.mockRejectedValue(new Error('Overpass query timed out'));
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryRaw.errors });
      const input = openstreetmapQueryRaw.input.parse({ query: VALID_QUERY });
      await expect(openstreetmapQueryRaw.handler(input, ctx)).rejects.toThrow(
        'Overpass query timed out',
      );
    });

    it('remaps query_error McpError to ctx.fail with ValidationError code and recovery.hint', async () => {
      mockQuery.mockRejectedValue(
        new McpError(
          JsonRpcErrorCode.ServiceUnavailable,
          'Overpass API returned HTTP 400 — malformed query syntax.',
          { reason: 'query_error' },
        ),
      );
      const err = await wireError(
        openstreetmapQueryRaw,
        { query: VALID_QUERY },
        { tenantId: 'test' },
      );
      // After remapping via ctx.fail, code should match the contract (ValidationError)
      expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(err.data.reason).toBe('query_error');
      expect(err.data.recovery?.hint).toBeDefined();
    });

    it('surfaces the Overpass parse error from an HTTP 400 response body (#33)', async () => {
      mockQuery.mockRejectedValue(
        new McpError(
          JsonRpcErrorCode.ValidationError,
          'Fetch failed for https://overpass-api.de/api/interpreter. Status: 400',
          { status: 400, statusText: 'Bad Request', body: OVERPASS_400_XHTML_BODY },
        ),
      );
      const err = await wireError(
        openstreetmapQueryRaw,
        { query: VALID_QUERY },
        { tenantId: 'test' },
      );
      expect(err.data.reason).toBe('query_error');
      expect(err.message).toContain("line 1: parse error: ')' expected - ';' found.");
      expect(err.message).toContain('Unexpected end of input.');
      // Markup never reaches the agent-facing message.
      expect(err.message).not.toContain('<');
      expect(err.data.recovery?.hint).toBeDefined();
    });

    it('surfaces a plain-text Overpass error body (#33)', async () => {
      mockQuery.mockRejectedValue(
        new McpError(
          JsonRpcErrorCode.ValidationError,
          'Fetch failed for https://overpass.example.com/api/interpreter. Status: 400',
          { status: 400, body: "Error: line 3: parse error: ')' expected - ';' found." },
        ),
      );
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryRaw.errors });
      const input = openstreetmapQueryRaw.input.parse({ query: VALID_QUERY });
      const err = (await captureThrown(openstreetmapQueryRaw.handler(input, ctx))) as ContractError;
      expect(err.message).toContain("line 3: parse error: ')' expected - ';' found.");
    });

    it('caps the extracted upstream detail (#33)', async () => {
      const longDetail = `Error: ${'x'.repeat(1000)}`;
      mockQuery.mockRejectedValue(
        new McpError(JsonRpcErrorCode.ValidationError, 'Status: 400', {
          status: 400,
          body: longDetail,
        }),
      );
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryRaw.errors });
      const input = openstreetmapQueryRaw.input.parse({ query: VALID_QUERY });
      const err = (await captureThrown(openstreetmapQueryRaw.handler(input, ctx))) as ContractError;
      expect(err.message).toContain('…');
      expect(err.message.length).toBeLessThan(500);
    });

    it('keeps the bare status message when the 400 body carries no error text (#33)', async () => {
      // A non-Overpass 400 (proxy, misconfigured mirror) has no error line to
      // extract, so the message must not degrade into page boilerplate.
      mockQuery.mockRejectedValue(
        new McpError(JsonRpcErrorCode.ValidationError, 'Overpass returned HTTP 400 Bad Request.', {
          status: 400,
          body: NON_OVERPASS_400_BODY,
        }),
      );
      const err = await wireError(
        openstreetmapQueryRaw,
        { query: VALID_QUERY },
        { tenantId: 'test' },
      );
      expect(err.data.reason).toBe('query_error');
      expect(err.message).toBe('Overpass returned HTTP 400 Bad Request.');
      expect(err.data.recovery?.hint).toBeDefined();
    });

    it('remaps query_timeout McpError to ctx.fail with recovery.hint populated', async () => {
      mockQuery.mockRejectedValue(
        new McpError(JsonRpcErrorCode.Timeout, 'Overpass query timed out: runtime error', {
          reason: 'query_timeout',
        }),
      );
      const err = await wireError(
        openstreetmapQueryRaw,
        { query: VALID_QUERY },
        { tenantId: 'test' },
      );
      expect(err.data.reason).toBe('query_timeout');
      expect(err.data.recovery?.hint).toBeDefined();
    });

    it('remaps result_too_large McpError to ctx.fail with recovery.hint populated', async () => {
      mockQuery.mockRejectedValue(
        new McpError(
          JsonRpcErrorCode.ServiceUnavailable,
          'Overpass ran out of memory: runtime error',
          { reason: 'result_too_large' },
        ),
      );
      const err = await wireError(
        openstreetmapQueryRaw,
        { query: VALID_QUERY },
        { tenantId: 'test' },
      );
      expect(err.data.reason).toBe('result_too_large');
      expect(err.data.recovery?.hint).toBeDefined();
    });

    it('remaps rate_limited McpError to ctx.fail with recovery.hint populated', async () => {
      mockQuery.mockRejectedValue(
        new McpError(
          JsonRpcErrorCode.ServiceUnavailable,
          'Overpass API returned HTTP 429 — all query slots occupied.',
          { reason: 'rate_limited' },
        ),
      );
      const err = await wireError(
        openstreetmapQueryRaw,
        { query: VALID_QUERY },
        { tenantId: 'test' },
      );
      expect(err.data.reason).toBe('rate_limited');
      expect(err.data.recovery?.hint).toBeDefined();
    });

    /**
     * #67: a call every endpoint refused used to reach the client as a bare
     * ServiceUnavailable or Timeout — no reason, no hint, outside the tool's
     * declared contract — because the service had nothing to attach and this
     * chain fell through to `throw err`.
     */
    it('remaps endpoints_unavailable to ctx.fail with the declared code and recovery.hint', async () => {
      mockQuery.mockRejectedValue(
        new McpError(
          JsonRpcErrorCode.ServiceUnavailable,
          'No Overpass endpoint could serve this query — https://overpass-api.de: HTTP 429; https://overpass.mirror.example: connection refused.',
          { reason: 'endpoints_unavailable', errorSource: 'OverpassEndpointsUnavailable' },
        ),
      );
      const err = await wireError(
        openstreetmapQueryRaw,
        { query: VALID_QUERY },
        { tenantId: 'test' },
      );

      expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(err.data.reason).toBe('endpoints_unavailable');
      // The per-endpoint summary survives the remap — it is the only place the
      // caller learns which host did what.
      expect(err.message).toContain('connection refused');
      expect(err.data.recovery?.hint).toBe(
        openstreetmapQueryRaw.errors?.find((e) => e.reason === 'endpoints_unavailable')?.recovery,
      );
    });

    /**
     * #87: a call every endpoint refused by HTTP status used to reach the caller as
     * the bare last status — no reason, no hint, and a `client`-category code for an
     * endpoint misconfiguration. The service now composes it; the tool declares it.
     */
    it('passes endpoints_rejected through with its declared hint, not retryable, no body', async () => {
      // A body on the service error, so the no-body assertions below can fail: the
      // framework fills the declared hint on a raw rethrow too, and forwards its data.
      mockQuery.mockRejectedValue(
        new McpError(
          JsonRpcErrorCode.ServiceUnavailable,
          'Every configured Overpass endpoint refused this query — https://overpass-api.de: HTTP 404; https://overpass.mirror.example: HTTP 403.',
          {
            reason: 'endpoints_rejected',
            retryable: false,
            errorSource: 'OverpassEndpointsRejected',
            body: '<html>403 Forbidden</html>',
            responseBody: '<html>403 Forbidden</html>',
          },
        ),
      );
      const declared = openstreetmapQueryRaw.errors?.find(
        (e) => e.reason === 'endpoints_rejected',
      )?.recovery;
      expect(declared).toBeDefined();
      const err = await wireError(
        openstreetmapQueryRaw,
        { query: VALID_QUERY },
        { tenantId: 'test' },
      );

      expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(err.data).toMatchObject({ reason: 'endpoints_rejected', retryable: false });
      expect(err.data.recovery?.hint).toBe(declared);
      expect(err.message).toContain('https://overpass-api.de: HTTP 404');
      expect(err.message).toContain('https://overpass.mirror.example: HTTP 403');
      expect(err.text).toContain(`Recovery: ${declared}`);
      expect(err.text).toContain('(reason endpoints_rejected · not retryable');
      expect(err.data).not.toHaveProperty('body');
      expect(err.data).not.toHaveProperty('responseBody');
      // The catch arm restates the error through ctx.fail, which keeps only the reason and
      // the contract's retryable; a raw rethrow would carry the service's errorSource.
      expect(err.data).not.toHaveProperty('errorSource');
    });

    /**
     * #123: every configured endpoint answered that it holds no attic data or no metadata
     * for what the query reads. The service composes the call into `query_unsupported`; the
     * tool declares it, not retryable, with a hint that names both ways out.
     */
    describe('endpoints without the data a query reads (#123)', () => {
      const HISTORY_QUERY =
        '[out:json][date:"2015-01-01T00:00:00Z"];node["amenity"="cafe"](47.6,-122.34,47.61,-122.33);out count;';
      const run = () =>
        wireError(openstreetmapQueryRaw, { query: HISTORY_QUERY }, { tenantId: 'test' });

      it('passes query_unsupported through with its declared hint, not retryable', async () => {
        mockQuery.mockRejectedValue(
          new McpError(
            JsonRpcErrorCode.ServiceUnavailable,
            'No configured Overpass endpoint holds the data this query reads — https://overpass.openstreetmap.fr: no attic data; https://overpass.private.example: no meta data.',
            {
              reason: 'query_unsupported',
              retryable: false,
              errorSource: 'OverpassEndpointsUnsupported',
            },
          ),
        );
        const declared = openstreetmapQueryRaw.errors?.find(
          (e) => e.reason === 'query_unsupported',
        )?.recovery;
        expect(declared).toBeDefined();
        const err = await run();

        expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
        expect(err.data).toMatchObject({ reason: 'query_unsupported', retryable: false });
        expect(err.data.recovery?.hint).toBe(declared);
        expect(err.message).toContain('https://overpass.openstreetmap.fr: no attic data');
        expect(err.message).toContain('https://overpass.private.example: no meta data');
        expect(err.text).toContain(`Recovery: ${declared}`);
        expect(err.text).toContain('(reason query_unsupported · not retryable');
        expect(err.data).not.toHaveProperty('errorSource');
        for (const exit of ['[date:]', '[diff:]', '[adiff:]', 'out statement', 'overpass-api.de']) {
          expect(declared).toContain(exit);
        }
      });

      /** Any other failed call keeps its reason; the sentence the service adds rides the message. */
      it('keeps the no-attic endpoints the service names on a status-remapped 5xx', async () => {
        const message =
          'Overpass returned HTTP 502 Bad Gateway. (failed after 4 attempts) Endpoints without the data this query reads — https://overpass.openstreetmap.fr: no attic data.';
        mockQuery.mockRejectedValue(
          new McpError(JsonRpcErrorCode.ServiceUnavailable, message, {
            status: 502,
            statusText: 'Bad Gateway',
            retryAttempts: 4,
          }),
        );
        const err = await run();

        expect(err.data).toMatchObject({ reason: 'overpass_unavailable', retryable: true });
        expect(err.message).toBe(message);
        expect(err.text).toContain('https://overpass.openstreetmap.fr: no attic data.');
      });
    });

    /**
     * #90: a call whose wait for an Overpass slot ran out never left this server. The
     * framework's shed passes through untouched — `RateLimited` with `shedKind` and
     * `retryAfter` intact — and the declared hint reaches both surfaces.
     */
    it('passes a pacer_shed through as RateLimited with retryAfter and its declared hint', async () => {
      const shed = await pacerShed();
      mockQuery.mockRejectedValue(shed);
      const declared = openstreetmapQueryRaw.errors?.find(
        (e) => e.reason === 'pacer_shed',
      )?.recovery;
      expect(declared).toBeDefined();
      const err = await wireError(
        openstreetmapQueryRaw,
        { query: VALID_QUERY },
        { tenantId: 'test' },
      );

      expect(err.code).toBe(JsonRpcErrorCode.RateLimited);
      expect(err.data).toMatchObject({
        reason: 'pacer_shed',
        shedKind: 'wait_elapsed',
        retryAfter: shed.data?.retryAfter,
      });
      expect(err.data.recovery?.hint).toBe(declared);
      expect(err.text).toContain(`Recovery: ${declared}`);
      expect(err.text).toContain('(reason pacer_shed');
    });

    it('remaps upstream_error McpError to ctx.fail with recovery.hint populated', async () => {
      mockQuery.mockRejectedValue(
        new McpError(
          JsonRpcErrorCode.ServiceUnavailable,
          'Overpass reported an error: runtime error: Dispatcher_Client::request_read_and_idx::timeout',
          { reason: 'upstream_error' },
        ),
      );
      const err = await wireError(
        openstreetmapQueryRaw,
        { query: VALID_QUERY },
        { tenantId: 'test' },
      );
      expect(err.data.reason).toBe('upstream_error');
      expect(err.data.recovery?.hint).toBeDefined();
    });
  });

  /**
   * Regression for #38: a 5xx arrives with a bare status and no reason, so it fell
   * through the catch block untouched — the agent got a fetch-failure string with
   * no declared reason and no recovery hint. 504 is the endpoint's common failure.
   */
  describe('Overpass 5xx contract (#38)', () => {
    // `httpErrorFromResponse` writes the captured body under both the canonical
    // `body` key and the legacy `responseBody` alias, so both have to be seeded.
    const statusError = (status: number, code: JsonRpcErrorCode, body?: string) =>
      new McpError(code, `Overpass returned HTTP ${status}.`, {
        status,
        statusText: 'Gateway Timeout',
        ...(body === undefined ? {} : { body, responseBody: body }),
      });

    const run = () =>
      wireError(openstreetmapQueryRaw, { query: VALID_QUERY }, { tenantId: 'test' });

    it('maps 504 to overpass_gateway_timeout, keeping the Timeout code', async () => {
      mockQuery.mockRejectedValue(statusError(504, JsonRpcErrorCode.Timeout));
      const err = await run();
      expect(err.data.reason).toBe('overpass_gateway_timeout');
      expect(err.code).toBe(JsonRpcErrorCode.Timeout);
      const hint = err.data.recovery?.hint;
      expect(hint).toContain('[timeout:N]');
      expect(hint).toContain('narrow the bbox');
    });

    it('appends the runtime-error cause Overpass states in the 5xx body', async () => {
      mockQuery.mockRejectedValue(statusError(504, JsonRpcErrorCode.Timeout, OVERPASS_504_BODY));
      const err = await run();
      expect(err.message).toContain('Probably the server is overloaded.');
      expect(err.message).toContain('Dispatcher_Client');
      expect(err.message).not.toContain('<');
    });

    // #46: the captured body is a working buffer for extraction. Forwarding it put
    // the same document on the wire twice, under `body` and the `responseBody` alias.
    it('drops the captured body from the error data once the cause is in the message', async () => {
      mockQuery.mockRejectedValue(statusError(504, JsonRpcErrorCode.Timeout, OVERPASS_504_BODY));
      const err = await run();
      const data = err.data as Record<string, unknown>;
      expect(data.body).toBeUndefined();
      expect(data.responseBody).toBeUndefined();
      expect(data.status).toBe(504);
      expect(data.statusText).toBe('Gateway Timeout');
    });

    it('maps 502 to overpass_unavailable, keeping the ServiceUnavailable code', async () => {
      mockQuery.mockRejectedValue(statusError(502, JsonRpcErrorCode.ServiceUnavailable));
      const err = await run();
      expect(err.data.reason).toBe('overpass_unavailable');
      expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      const hint = err.data.recovery?.hint;
      expect(hint).toContain('OSM_OVERPASS_BASE_URL');
      expect(hint).toContain('retry unchanged');
    });

    it('maps 503 to overpass_unavailable', async () => {
      mockQuery.mockRejectedValue(statusError(503, JsonRpcErrorCode.ServiceUnavailable));
      expect((await run()).data?.reason).toBe('overpass_unavailable');
    });

    it('maps 500 to overpass_unavailable, keeping the ServiceUnavailable code', async () => {
      mockQuery.mockRejectedValue(statusError(500, JsonRpcErrorCode.ServiceUnavailable));
      const err = await run();
      expect(err.data?.reason).toBe('overpass_unavailable');
      expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    });

    /**
     * #95: a 408 is the endpoint's own clock running out, as a 504 is; a 425 the endpoint
     * not taking the query yet, as a 503 is. Each ends on its counterpart's reason, hint,
     * and code, with the captured body stripped.
     */
    it.each([
      [408, JsonRpcErrorCode.Timeout, 'overpass_gateway_timeout'],
      [425, JsonRpcErrorCode.ServiceUnavailable, 'overpass_unavailable'],
    ] as const)(
      'maps HTTP %i (code %i) to %s on both surfaces, dropping the captured body',
      async (status, code, reason) => {
        mockQuery.mockRejectedValue(statusError(status, code, 'upstream says later'));
        const declared = openstreetmapQueryRaw.errors?.find((e) => e.reason === reason)?.recovery;
        expect(declared).toBeDefined();
        const err = await run();

        expect(err.code).toBe(code);
        expect(err.data).toMatchObject({ reason, retryable: true, status });
        expect(err.data.recovery?.hint).toBe(declared);
        expect(err.text).toContain(`Recovery: ${declared}`);
        expect(err.text).toContain(`(reason ${reason} · retryable`);
        expect(err.data).not.toHaveProperty('body');
        expect(err.data).not.toHaveProperty('responseBody');
      },
    );

    // The service composes a call every endpoint refused by status into
    // endpoints_rejected (#87). A reason-less status below 500 other than 400/429
    // reaching the tool any other way is not an availability problem, and is not
    // relabelled as one.
    it('leaves a non-5xx status the contract does not cover untouched', async () => {
      mockQuery.mockRejectedValue(statusError(403, JsonRpcErrorCode.Forbidden));
      const err = await run();
      expect(err.data?.reason).toBeUndefined();
      expect(err.code).toBe(JsonRpcErrorCode.Forbidden);
    });
  });

  /**
   * Regression for #50: the tool applied no cap, returning every element Overpass
   * produced and rendering each one again in `content[]` — one call turned a
   * 109-byte input into a 213 MB response reported as a success, with no input
   * that could have bounded it and nothing in the response flagging the size.
   * The shape mirrors `query_nearby` / `query_bbox`, which have paged all along.
   */
  describe('result paging (#50)', () => {
    /** Distinguishable elements, so a page is identified by which ones it holds. */
    function elements(count: number, from = 1): OverpassElement[] {
      return Array.from({ length: count }, (_, i) => ({
        type: 'node' as const,
        id: from + i,
        lat: 47.6,
        lon: -122.3,
      }));
    }

    function idsOf(result: { elements: Record<string, unknown>[] }): unknown[] {
      return result.elements.map((el) => el.id);
    }

    async function run(input: Record<string, unknown>) {
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryRaw.errors });
      const parsed = openstreetmapQueryRaw.input.parse({ query: VALID_QUERY, ...input });
      const result = await openstreetmapQueryRaw.handler(parsed, ctx);
      return { result, enrichment: getEnrichment(ctx) };
    }

    /**
     * The defect itself. Asserting which elements came back — not just how many —
     * is what separates a real slice from a count that happens to match.
     */
    it('caps the returned elements at the limit and discloses the full match count', async () => {
      mockQuery.mockResolvedValue({ ...responseWithTimestamp, elements: elements(25) });
      const { result, enrichment } = await run({});

      expect(idsOf(result)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
      expect(result.total_elements).toBe(20);
      expect(enrichment.totalFound).toBe(25);
      expect(enrichment.truncated).toBe(true);
      expect(enrichment.nextOffset).toBe(20);
    });

    /** The disclosure must stay silent when nothing was cut, or it means nothing. */
    it('reports no truncation and no nextOffset when the whole match set fits', async () => {
      mockQuery.mockResolvedValue({ ...responseWithTimestamp, elements: elements(5) });
      const { result, enrichment } = await run({});

      expect(result.total_elements).toBe(5);
      expect(enrichment.totalFound).toBe(5);
      expect(enrichment.truncated).toBe(false);
      expect(enrichment.nextOffset).toBeUndefined();
    });

    /**
     * Paging is only useful if consecutive pages are contiguous and disjoint, so
     * this walks two of them and compares element identity rather than counts.
     */
    it('walks contiguous pages, following nextOffset from one to the next', async () => {
      mockQuery.mockResolvedValue({ ...responseWithTimestamp, elements: elements(25) });

      const first = await run({ limit: 10 });
      expect(idsOf(first.result)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
      expect(first.enrichment.nextOffset).toBe(10);

      const second = await run({ limit: 10, offset: first.enrichment.nextOffset });
      expect(idsOf(second.result)).toEqual([11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
      expect(second.enrichment.nextOffset).toBe(20);

      const last = await run({ limit: 10, offset: second.enrichment.nextOffset });
      expect(idsOf(last.result)).toEqual([21, 22, 23, 24, 25]);
      expect(last.enrichment.truncated).toBe(false);
      expect(last.enrichment.nextOffset).toBeUndefined();
    });

    /**
     * An empty page with matches upstream is a paging mistake, not a bad query —
     * sending the caller to check their syntax would point them at a query that
     * already worked.
     */
    it('tells a caller past the end of the result set to page back, not to fix the query', async () => {
      mockQuery.mockResolvedValue({ ...responseWithTimestamp, elements: elements(25) });
      const { result, enrichment } = await run({ limit: 10, offset: 90 });

      expect(result.elements).toHaveLength(0);
      expect(enrichment.totalFound).toBe(25);
      expect(enrichment.notice).toContain('past the end');
      expect(enrichment.notice).toContain('25 elements');
      expect(enrichment.notice).not.toContain('No elements returned');
    });

    /**
     * An empty match is a complete answer, and for an id lookup the expected one: the query
     * parsed, so there is no syntax to verify, and it may carry no bbox or around filter at
     * all. The notice says so before it names what to check.
     */
    it('reports a genuine empty match as an answer, naming no syntax fault', async () => {
      mockQuery.mockResolvedValue({ ...responseWithTimestamp, elements: [] });
      const { enrichment } = await run({ offset: 40 });

      expect(enrichment.notice).toBe(
        "No elements returned: nothing in the endpoint's data matches the query, which is the full answer for an id lookup. If matches were expected, check the tag filters and any bbox or around bounds, or test the query at overpass-turbo.eu.",
      );
      expect(enrichment.totalFound).toBe(0);
    });

    /**
     * #70: the last-page offset is `total - limit`, which floors to 0 once the
     * whole match set fits in one page — so the notice offered "offset 0 for the
     * last page, or offset 0 for the first" as if they were alternatives. The
     * boundary `total === limit` degenerates the same way, one element short of
     * the two-offset regime.
     */
    it.each([
      {
        label: 'total below the limit',
        total: 14,
        limit: 20,
        offset: 500,
        expected:
          'Offset 500 is past the end of the result set: the query matched 14 elements, which fit in one page of 20. Retry with offset 0.',
      },
      {
        label: 'total equal to the limit',
        total: 20,
        limit: 20,
        offset: 50,
        expected:
          'Offset 50 is past the end of the result set: the query matched 20 elements, which fit in one page of 20. Retry with offset 0.',
      },
    ])(
      'names one retry offset when the match set fits in one page ($label)',
      async ({ total, limit, offset, expected }) => {
        mockQuery.mockResolvedValue({ ...responseWithTimestamp, elements: elements(total) });
        const { result, enrichment } = await run({ limit, offset });

        expect(result.elements).toHaveLength(0);
        expect(enrichment.totalFound).toBe(total);
        expect(enrichment.notice).toBe(expected);
        // The exhausted-offset branch stays distinguished from a genuine empty
        // match (#27) — it still reports the real count, not a syntax complaint.
        expect(enrichment.notice).not.toContain('No elements returned');
        expect(enrichment.notice).not.toContain('for the last page');
      },
    );

    it('carries the one-page notice onto content[] as well as structuredContent', async () => {
      mockQuery.mockResolvedValue({ ...responseWithTimestamp, elements: elements(14) });
      const result = await runToolContract(openstreetmapQueryRaw, {
        query: VALID_QUERY,
        limit: 20,
        offset: 500,
      });

      const expected =
        'Offset 500 is past the end of the result set: the query matched 14 elements, which fit in one page of 20. Retry with offset 0.';
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({ notice: expected, totalFound: 14 });
      const text = (result.content as { type: string; text: string }[])
        .flatMap((block) => (block.type === 'text' ? [block.text] : []))
        .join('\n');
      expect(text).toContain(expected);
    });

    it('renders only the returned page in content[], not the full match set', async () => {
      mockQuery.mockResolvedValue({ ...responseWithTimestamp, elements: elements(25) });
      const { result } = await run({ limit: 3 });
      const text = (openstreetmapQueryRaw.format!(result)[0] as { text: string }).text;

      expect(text).toContain('3 elements returned');
      expect(text).toContain('**node** 3');
      expect(text).not.toContain('**node** 4');
    });

    /**
     * #105: a limit above 500 was rejected whole, and `"600"` as the wrong type. It is
     * clamped to 500 now, every limit-derived value uses the applied 500, and the clamp
     * gets its own limitNotice beside the paging notice rather than replacing it.
     */
    describe('limit clamp (#105)', () => {
      const CLAMP = "Requested limit 600 exceeds this tool's maximum of 500, so 500 was applied.";

      it('serves 500 of 700, then the remaining 200 at the nextOffset it returned', async () => {
        mockQuery.mockResolvedValue({ ...responseWithTimestamp, elements: elements(700) });
        const first = await runToolContract(openstreetmapQueryRaw, {
          query: VALID_QUERY,
          limit: 600,
        });
        const page1 = first.structuredContent as {
          elements: { id: number }[];
          total_elements: number;
          nextOffset?: number;
        };
        expect(page1.elements.map((el) => el.id)).toEqual(
          Array.from({ length: 500 }, (_, i) => i + 1),
        );
        expect(first.structuredContent).toMatchObject({
          total_elements: 500,
          totalFound: 700,
          truncated: true,
          nextOffset: 500,
          limitNotice: CLAMP,
        });
        expect(markdownText(textOf(first.content))).toContain(`Limit Clamped: ${CLAMP}`);

        const second = await runToolContract(openstreetmapQueryRaw, {
          query: VALID_QUERY,
          limit: 600,
          offset: page1.nextOffset,
        });
        expect((second.structuredContent as { elements: { id: number }[] }).elements).toEqual(
          elements(200, 501),
        );
        expect(second.structuredContent).toMatchObject({ truncated: false, limitNotice: CLAMP });
        expect(second.structuredContent).not.toHaveProperty('nextOffset');
      });

      it('computes the past-end retry offset from the applied limit, each notice once', async () => {
        mockQuery.mockResolvedValue({ ...responseWithTimestamp, elements: elements(700) });
        const result = await runToolContract(openstreetmapQueryRaw, {
          query: VALID_QUERY,
          limit: 600,
          offset: 900,
        });
        const notice =
          'Offset 900 is past the end of the result set: the query matched 700 elements. Retry with offset 200 for the last page, or offset 0 for the first.';
        expect(result.structuredContent).toMatchObject({ notice, limitNotice: CLAMP });
        const text = textOf(result.content);
        expect(text.split(notice)).toHaveLength(2);
        expect(text.split(CLAMP)).toHaveLength(2);
      });

      /** The schema sets no ceiling above the clamp; tool-surface.test.ts pins its maximum. */
      it('accepts the numeric string "600" and writes nothing at 500', async () => {
        mockQuery.mockResolvedValue({ ...responseWithTimestamp, elements: elements(700) });
        const stringLimit = await runToolContract(openstreetmapQueryRaw, {
          query: VALID_QUERY,
          limit: '600',
        } as never);
        expect(stringLimit.structuredContent).toMatchObject({
          limitNotice: CLAMP,
          nextOffset: 500,
        });

        const atCap = await run({ limit: 500 });
        expect(atCap.enrichment.limitNotice).toBeUndefined();
        expect(atCap.result.total_elements).toBe(500);
      });
    });
  });

  /**
   * Regression for #60: `limit`/`offset` (#50) bound how many top-level elements
   * come back, but one relation's `members` or one way's `geometry` could still
   * scale a single element past a client context window on both surfaces. A
   * per-element byte budget withholds those keys whole and discloses the gap.
   */
  describe('per-element response bound (#60)', () => {
    /** A relation whose `members` array dominates its serialized size. */
    function heavyRelation(memberCount: number, id = 148838): Record<string, unknown> {
      return {
        type: 'relation',
        id,
        members: Array.from({ length: memberCount }, (_, i) => ({
          type: 'way',
          ref: 1000 + i,
          role: i % 2 === 0 ? 'outer' : 'inner',
        })),
        tags: { name: 'United States', boundary: 'administrative' },
      };
    }

    /** A way carrying both heavy keys `out geom;` produces. */
    function heavyWay(vertexCount: number, id = 12903132): Record<string, unknown> {
      return {
        type: 'way',
        id,
        nodes: Array.from({ length: vertexCount }, (_, i) => 825308606 + i),
        geometry: Array.from({ length: vertexCount }, (_, i) => ({
          lat: 47.6 + i * 0.0001,
          lon: -122.3,
        })),
        tags: { name: 'Space Needle', building: 'tower' },
      };
    }

    async function run(input: Record<string, unknown>) {
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryRaw.errors });
      const parsed = openstreetmapQueryRaw.input.parse({ query: VALID_QUERY, ...input });
      const result = await openstreetmapQueryRaw.handler(parsed, ctx);
      return { result, enrichment: getEnrichment(ctx) };
    }

    /** Two small elements carrying every heavy key, all of them well under budget. */
    const UNDER_BUDGET_ELEMENTS: Record<string, unknown>[] = [
      {
        type: 'relation',
        id: 148838,
        members: [
          { type: 'way', ref: 1, role: 'outer' },
          { type: 'way', ref: 2, role: '' },
        ],
        tags: { name: 'United States', boundary: 'administrative' },
      },
      {
        type: 'way',
        id: 12903132,
        nodes: [1, 2, 3],
        geometry: [{ lat: 47.6, lon: -122.3 }],
        tags: { name: 'Space Needle' },
      },
    ];

    /**
     * Captured from the formatter before the bound existed. Pinned as a literal
     * rather than recomputed, so a bound that quietly reshapes an under-budget
     * page — a stray disclosure line, a reordered key — fails here.
     */
    const UNDER_BUDGET_TEXT = [
      '**2 elements returned**',
      '**Data as of:** 2025-03-01T12:00:00Z',
      '',
      '**relation** 148838 — United States',
      '  Tags: name=United States, boundary=administrative',
      '  members: [{"type":"way","ref":1,"role":"outer"},{"type":"way","ref":2,"role":""}]',
      '**way** 12903132 — Space Needle',
      '  Tags: name=Space Needle',
      '  nodes: [1,2,3]',
      '  geometry: [{"lat":47.6,"lon":-122.3}]',
      '',
      '*Data © OpenStreetMap contributors, ODbL 1.0*',
    ].join('\n');

    it('renders every all-under-budget field as the same visible text', async () => {
      mockQuery.mockResolvedValue({
        ...responseWithTimestamp,
        elements: UNDER_BUDGET_ELEMENTS as unknown as OverpassElement[],
      });
      const { result, enrichment } = await run({});

      // structuredContent: the elements pass through untouched, no disclosure key.
      expect(result.elements).toEqual(UNDER_BUDGET_ELEMENTS);
      expect(enrichment.withheldElements).toBeUndefined();
      expect(enrichment.withheldNotice).toBeUndefined();

      // Escaping may change the source Markdown; the visible data stays identical.
      const text = (openstreetmapQueryRaw.format!(result)[0] as { text: string }).text;
      expect(markdownText(text)).toBe(markdownText(UNDER_BUDGET_TEXT));
    });

    it('withholds a relation members array whole, never truncated to a prefix', async () => {
      const relation = heavyRelation(500);
      mockQuery.mockResolvedValue({
        ...responseWithTimestamp,
        elements: [relation] as unknown as OverpassElement[],
      });
      const { result, enrichment } = await run({ max_element_bytes: 2_000 });

      const el = result.elements[0]!;
      expect(el.members).toBeUndefined();
      // Everything else survives — withholding is per key, not per element.
      expect(el.type).toBe('relation');
      expect(el.id).toBe(148838);
      expect(el.tags).toEqual({ name: 'United States', boundary: 'administrative' });
      expect(el.withheld_keys).toEqual([
        {
          key: 'members',
          item_count: 500,
          serialized_bytes: JSON.stringify(relation.members).length,
        },
      ]);

      expect(enrichment.withheldElements).toEqual([
        {
          type: 'relation',
          id: 148838,
          keys: ['members'],
          offset: 0,
          maxElementBytes: JSON.stringify(relation).length,
        },
      ]);
      expect(enrichment.withheldNotice).toContain('relation 148838: offset 0');
    });

    it('withholds only the heavy keys it takes to fit, largest first', async () => {
      // `out geom;` gives a way both `nodes` and `geometry`; `geometry` is the
      // larger of the two, so dropping it alone must be enough here.
      const way = heavyWay(400);
      mockQuery.mockResolvedValue({
        ...responseWithTimestamp,
        elements: [way] as unknown as OverpassElement[],
      });
      const { result } = await run({ max_element_bytes: JSON.stringify(way.nodes).length + 500 });

      const el = result.elements[0]!;
      expect(el.geometry).toBeUndefined();
      expect(el.nodes).toEqual(way.nodes);
      expect((el.withheld_keys as { key: string }[]).map((w) => w.key)).toEqual(['geometry']);
    });

    it('withholds every heavy key when dropping the largest is not enough', async () => {
      const way = heavyWay(400);
      mockQuery.mockResolvedValue({
        ...responseWithTimestamp,
        elements: [way] as unknown as OverpassElement[],
      });
      const { result } = await run({ max_element_bytes: 1_000 });

      const el = result.elements[0]!;
      expect(el.geometry).toBeUndefined();
      expect(el.nodes).toBeUndefined();
      expect((el.withheld_keys as { key: string }[]).map((w) => w.key)).toEqual([
        'geometry',
        'nodes',
      ]);
      expect(el.tags).toEqual({ name: 'Space Needle', building: 'tower' });
    });

    it('returns an element serialized exactly at the budget whole', async () => {
      const relation = heavyRelation(50);
      const exact = JSON.stringify(relation).length;
      mockQuery.mockResolvedValue({
        ...responseWithTimestamp,
        elements: [relation] as unknown as OverpassElement[],
      });
      const { result, enrichment } = await run({ max_element_bytes: exact });

      expect(result.elements[0]).toEqual(relation);
      expect(result.elements[0]!.withheld_keys).toBeUndefined();
      expect(enrichment.withheldElements).toBeUndefined();
    });

    it('withholds an element one byte over the budget', async () => {
      const relation = heavyRelation(50);
      const exact = JSON.stringify(relation).length;
      mockQuery.mockResolvedValue({
        ...responseWithTimestamp,
        elements: [relation] as unknown as OverpassElement[],
      });
      const { result, enrichment } = await run({ max_element_bytes: exact - 1 });

      expect(result.elements[0]!.members).toBeUndefined();
      expect(enrichment.withheldElements).toHaveLength(1);
    });

    it('bounds only the over-budget elements on a mixed page, keeping absolute offsets', async () => {
      const small = { type: 'node', id: 7, lat: 47.6, lon: -122.3, tags: { amenity: 'cafe' } };
      const page = [small, heavyRelation(500), small, heavyWay(400, 999)];
      mockQuery.mockResolvedValue({
        ...responseWithTimestamp,
        elements: page as unknown as OverpassElement[],
      });
      // Page 2 of a 4-element match set, so the disclosed offsets must be absolute.
      const { result, enrichment } = await run({ limit: 3, offset: 1, max_element_bytes: 2_000 });

      expect(result.elements).toHaveLength(3);
      expect(result.elements[0]!.members).toBeUndefined();
      expect(result.elements[1]).toEqual(small);
      expect(result.elements[1]!.withheld_keys).toBeUndefined();
      expect(result.elements[2]!.geometry).toBeUndefined();

      expect(
        (enrichment.withheldElements as { id: number; offset: number }[]).map((w) => [
          w.id,
          w.offset,
        ]),
      ).toEqual([
        [148838, 1],
        [999, 3],
      ]);
      // #50 paging is unaffected by the bound.
      expect(enrichment.totalFound).toBe(4);
      expect(enrichment.truncated).toBe(false);
    });

    it('retrieves a withheld element whole by executing its own emitted guidance', async () => {
      const small = { type: 'node', id: 7, lat: 47.6, lon: -122.3 };
      const relation = heavyRelation(500);
      mockQuery.mockResolvedValue({
        ...responseWithTimestamp,
        elements: [small, relation, small] as unknown as OverpassElement[],
      });

      const first = await run({ limit: 3, max_element_bytes: 2_000 });
      const notice = first.enrichment.withheldNotice as string;
      // Parse the tool's own guidance rather than hand-building the follow-up.
      const recipe = /(\w+) (\d+): offset (\d+), max_element_bytes (\d+)/.exec(notice);
      expect(recipe).not.toBeNull();
      const [, type, id, offset, budget] = recipe as RegExpExecArray;
      expect(type).toBe('relation');
      expect(Number(id)).toBe(148838);
      expect(notice).toContain('limit: 1');

      const second = await run({
        limit: 1,
        offset: Number(offset),
        max_element_bytes: Number(budget),
      });
      expect(second.result.elements).toHaveLength(1);
      expect(second.result.elements[0]).toEqual(relation);
      expect(second.result.elements[0]!.withheld_keys).toBeUndefined();
      expect(second.enrichment.withheldNotice).toBeUndefined();
    });

    it('renders the withheld disclosure in content[] alongside the surviving keys', async () => {
      const relation = heavyRelation(500);
      mockQuery.mockResolvedValue({
        ...responseWithTimestamp,
        elements: [relation] as unknown as OverpassElement[],
      });
      const { result } = await run({ max_element_bytes: 2_000 });
      const text = (openstreetmapQueryRaw.format!(result)[0] as { text: string }).text;

      expect(text).toContain(
        `  Withheld over max_element_bytes: members (500 items, ${JSON.stringify(relation.members).length} bytes)`,
      );
      expect(text).toContain('Tags: name=United States');
      // The withheld array itself must not reach content[] through the generic
      // remaining-key fallback, and the disclosure must not render as a JSON blob.
      expect(text).not.toContain('"ref":1000');
      expect(text).not.toContain('withheld_keys:');
    });

    /**
     * Parity per #20, one level deeper: the withheld state has to reach a
     * `content[]`-only client with the same facts `structuredContent` carries. The
     * element line comes from `format()`, the index and recipe from the enrichment
     * trailer, so this drives the real rendering path rather than either half.
     */
    it('mirrors the withheld disclosure onto both surfaces through the tool contract', async () => {
      const relation = heavyRelation(500);
      mockQuery.mockResolvedValue({
        ...responseWithTimestamp,
        elements: [relation] as unknown as OverpassElement[],
      });
      const result = await runToolContract(openstreetmapQueryRaw, {
        query: VALID_QUERY,
        max_element_bytes: 2_000,
      });

      const bytes = JSON.stringify(relation).length;
      const text = (result.content as { text: string }[]).map((block) => block.text).join('\n');
      expect(text).toContain('Withheld over max_element_bytes: members (500 items,');
      expect(text).toContain(
        `**Withheld Elements:** relation 148838 (members) — offset 0, max_element_bytes ${bytes}`,
      );
      expect(text).toContain('limit: 1');
      expect(text).not.toContain('"ref":1000');
      // The notice reaches content[] under a human label, not its schema key.
      expect(markdownText(text)).toContain(
        `Retrieving Withheld Data: Re-call with max_element_bytes ${bytes} to return this page whole. 1 element on this page exceeded`,
      );
      // #131: as a code span, so the whole-page call reads back with no escapes to carry.
      expect(text).toContain(
        `**Retrieving Withheld Data:** \`Re-call with max_element_bytes ${bytes} to return this page whole. 1 element`,
      );
      expect(text).not.toContain('**withheldNotice:**');

      /**
       * #63: `effectiveQuery` was the one trailer entry on this tool with no label, so
       * it rendered under its raw key while every sibling showed a heading. The rest of
       * the block is unchanged by that fix — asserted here as the regression check.
       */
      expect(text).toContain('**Effective Query:**');
      expect(text).not.toContain('**effectiveQuery:**');
      expect(text).toContain('**Total Found:**');
      expect(text).toContain('**Results Truncated:**');

      const structured = result.structuredContent as Record<string, unknown>;
      const elements = structured.elements as Record<string, unknown>[];
      expect(elements[0]!.members).toBeUndefined();
      expect(elements[0]!.withheld_keys).toHaveLength(1);
      expect(structured.withheldElements).toHaveLength(1);
      expect(structured.withheldNotice).toContain(`max_element_bytes ${bytes}`);
    });

    /**
     * The budget is a byte budget, so a multi-byte value must be measured as the
     * bytes it costs on the wire. Every figure here is pinned against
     * `TextEncoder`, and the fixture is sized so a code-unit count would leave the
     * element under budget and return it whole.
     */
    it('measures the budget in UTF-8 bytes, not UTF-16 code units', async () => {
      const relation = {
        type: 'relation',
        id: 4242,
        members: Array.from({ length: 100 }, (_, i) => ({
          type: 'way',
          ref: 1000 + i,
          role: '東京都千代田区',
        })),
        tags: { name: 'Москва', boundary: 'administrative' },
      };
      const codeUnits = JSON.stringify(relation).length;
      const bytes = new TextEncoder().encode(JSON.stringify(relation)).byteLength;
      expect(bytes).toBeGreaterThan(codeUnits);

      mockQuery.mockResolvedValue({
        ...responseWithTimestamp,
        elements: [relation] as unknown as OverpassElement[],
      });
      // Exactly the code-unit count: whole under a `.length` measurement, over
      // budget under a byte measurement.
      const { result, enrichment } = await run({ max_element_bytes: codeUnits });

      const el = result.elements[0]!;
      expect(el.members).toBeUndefined();
      expect(el.withheld_keys).toEqual([
        {
          key: 'members',
          item_count: 100,
          serialized_bytes: new TextEncoder().encode(JSON.stringify(relation.members)).byteLength,
        },
      ]);
      expect(
        (el.withheld_keys as { serialized_bytes: number }[])[0]!.serialized_bytes,
      ).toBeGreaterThan(JSON.stringify(relation.members).length);
      expect(enrichment.withheldElements).toEqual([
        { type: 'relation', id: 4242, keys: ['members'], offset: 0, maxElementBytes: bytes },
      ]);

      // content[] carries the same byte figure the structured surface does.
      const text = (openstreetmapQueryRaw.format!(result)[0] as { text: string }).text;
      expect(text).toContain(
        `Withheld over max_element_bytes: members (100 items, ${new TextEncoder().encode(JSON.stringify(relation.members)).byteLength} bytes)`,
      );
    });

    it('counts characters outside the BMP as their four UTF-8 bytes', async () => {
      const relation = {
        type: 'relation',
        id: 4243,
        members: Array.from({ length: 60 }, (_, i) => ({
          type: 'way',
          ref: 2000 + i,
          role: '😀𝐀 東京 Москва é',
        })),
        tags: { name: '𝔘𝔫𝔦𝔠𝔬𝔡𝔢' },
      };
      const utf8 = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
      mockQuery.mockResolvedValue({
        ...responseWithTimestamp,
        elements: [relation] as unknown as OverpassElement[],
      });
      const { result, enrichment } = await run({ max_element_bytes: 1_000 });

      expect(result.elements[0]!.withheld_keys).toEqual([
        { key: 'members', item_count: 60, serialized_bytes: utf8(relation.members) },
      ]);
      expect(enrichment.withheldElements).toEqual([
        {
          type: 'relation',
          id: 4243,
          keys: ['members'],
          offset: 0,
          maxElementBytes: utf8(relation),
        },
      ]);
    });

    /**
     * #105: max_element_bytes had a 10,000,000 ceiling, so an element larger than that
     * got no recipe — the notice named the ceiling and sent the caller to a narrower
     * query instead. The budget is an output byte budget with no ceiling now, so that
     * element gets the same executable recipe as any other, and following it returns
     * the element whole.
     */
    it('gives an element over 10,000,000 bytes an executable retrieval recipe', async () => {
      const huge = {
        type: 'relation',
        id: 777,
        members: [{ type: 'way', ref: 1, role: 'x'.repeat(10_000_100) }],
        tags: { name: 'Oversized' },
      };
      const bytes = new TextEncoder().encode(JSON.stringify(huge)).byteLength;
      expect(bytes).toBeGreaterThan(10_000_000);

      mockQuery.mockResolvedValue({
        ...responseWithTimestamp,
        elements: [huge] as unknown as OverpassElement[],
      });
      const { result, enrichment } = await run({ max_element_bytes: 10_000_000 });

      expect(result.elements[0]!.members).toBeUndefined();
      expect(enrichment.withheldElements).toEqual([
        { type: 'relation', id: 777, keys: ['members'], offset: 0, maxElementBytes: bytes },
      ]);
      const notice = enrichment.withheldNotice as string;
      expect(notice).toContain(`relation 777: offset 0, max_element_bytes ${bytes}`);
      expect(notice).not.toContain('No budget returns');
      expect(notice).not.toContain('ceiling');

      const retrieved = await run({ limit: 1, offset: 0, max_element_bytes: bytes });
      expect(retrieved.result.elements[0]).toEqual(huge);
      expect(retrieved.enrichment.withheldNotice).toBeUndefined();
    });

    it('accepts max_element_bytes 20,000,000 and returns an element at or under it whole', async () => {
      const relation = heavyRelation(500);
      mockQuery.mockResolvedValue({
        ...responseWithTimestamp,
        elements: [relation] as unknown as OverpassElement[],
      });
      const result = await runToolContract(openstreetmapQueryRaw, {
        query: VALID_QUERY,
        max_element_bytes: 20_000_000,
      });
      expect(result.isError).not.toBe(true);
      const structured = result.structuredContent as { elements: unknown[] };
      expect(structured.elements[0]).toEqual(relation);
      expect(result.structuredContent).not.toHaveProperty('withheldNotice');
    });

    it('speaks of a single withheld element in the singular', async () => {
      const relation = heavyRelation(500);
      mockQuery.mockResolvedValue({
        ...responseWithTimestamp,
        elements: [relation] as unknown as OverpassElement[],
      });
      const { enrichment } = await run({ max_element_bytes: 2_000 });

      const notice = enrichment.withheldNotice as string;
      expect(notice).toContain('1 element on this page exceeded');
      expect(notice).toContain('Its members, nodes and geometry were withheld whole');
      expect(notice).not.toContain('Their');
    });

    /**
     * The notice in full: plural wording, three recipes named, the fourth left to
     * withheldElements. The whole-page budget ahead of them (#131) is that fourth element's
     * size, the largest on the page though no recipe names it. Pinned as a literal so the
     * recipe text stays byte-identical to what it was before the whole-page call.
     */
    it('names three per-element recipes and leaves the rest to withheldElements', async () => {
      const small = { type: 'node', id: 7, lat: 47.6, lon: -122.3 };
      const relations = [heavyRelation(500, 1), heavyRelation(400, 2), heavyRelation(300, 3)];
      const largest = heavyRelation(600, 4);
      mockQuery.mockResolvedValue({
        ...responseWithTimestamp,
        elements: [small, ...relations, largest] as unknown as OverpassElement[],
      });
      const { enrichment } = await run({ limit: 5, max_element_bytes: 2_000 });

      const [s1, s2, s3] = relations.map((r) => JSON.stringify(r).length);
      const recipes = `Re-call with max_element_bytes ${JSON.stringify(largest).length} to return this page whole. 4 elements on this page exceeded max_element_bytes (2000). Their members, nodes and geometry were withheld whole — never truncated to a prefix — and are unchanged upstream. Retrieve one whole by re-calling this tool with the same query plus limit: 1 and that element’s offset and max_element_bytes: relation 1: offset 1, max_element_bytes ${s1}; relation 2: offset 2, max_element_bytes ${s2}; relation 3: offset 3, max_element_bytes ${s3}, and 1 more under withheldElements.`;
      expect(enrichment.withheldNotice).toBe(recipes);
    });

    /**
     * The bound addresses the heavy keys only (`members`, `nodes`, `geometry`). An over-budget
     * element carrying none of them has nothing that can be withheld without losing data the
     * caller asked for by name, so it comes back untouched and discloses nothing.
     */
    it('returns an over-budget element carrying no heavy key untouched', async () => {
      const fat = {
        type: 'node',
        id: 31,
        lat: 47.6,
        lon: -122.3,
        tags: { description: 'y'.repeat(2_000) },
      };
      mockQuery.mockResolvedValue({
        ...responseWithTimestamp,
        elements: [fat] as unknown as OverpassElement[],
      });
      const { result, enrichment } = await run({ max_element_bytes: 1_000 });

      expect(result.elements[0]).toEqual(fat);
      expect(result.elements[0]!.withheld_keys).toBeUndefined();
      expect(enrichment.withheldElements).toBeUndefined();
      expect(enrichment.withheldNotice).toBeUndefined();

      const text = (openstreetmapQueryRaw.format!(result)[0] as { text: string }).text;
      expect(text).not.toContain('Withheld over max_element_bytes');
    });

    // #131: the bound is opt-in. 20,000 is the default it used to apply.
    it('returns every element whole when max_element_bytes is omitted', async () => {
      const relation = heavyRelation(4_000);
      expect(JSON.stringify(relation).length).toBeGreaterThan(20_000);
      mockQuery.mockResolvedValue({
        ...responseWithTimestamp,
        elements: [relation] as unknown as OverpassElement[],
      });
      const { result, enrichment } = await run({});
      expect(result.elements[0]).toEqual(relation);
      expect(result.elements[0]!.withheld_keys).toBeUndefined();
      expect(enrichment.withheldElements).toBeUndefined();
      expect(enrichment.withheldNotice).toBeUndefined();
    });

    /**
     * #131 Steps to reproduce, step 1: `rel(6818762);out geom;` prints each way member
     * with its own `geometry`, so the relation runs ~60 kB on 11 members. The node member
     * carries lat/lon instead, so the nested records vary in shape.
     */
    function riverRelation(): Record<string, unknown> {
      const members: Record<string, unknown>[] = Array.from({ length: 10 }, (_, m) => ({
        type: 'way',
        ref: 25926124 + m,
        role: 'main_stream',
        geometry: Array.from({ length: 150 }, (_, i) => ({
          lat: 47.3 + m * 0.01 + i * 0.00001,
          lon: -122.2 + i * 0.00001,
        })),
      }));
      members.push({ type: 'node', ref: 4242, role: 'spring', lat: 47.5, lon: -121.9 });
      return {
        type: 'relation',
        id: 6818762,
        members,
        tags: { name: 'Cedar River', type: 'waterway', waterway: 'river' },
      };
    }
    const RIVER_QUERY = '[out:json][timeout:25];rel(6818762);out geom;';

    it('returns an out geom relation whole, member geometry included, on both surfaces', async () => {
      const relation = riverRelation();
      expect(JSON.stringify(relation).length).toBeGreaterThan(20_000);
      mockQuery.mockResolvedValue({
        ...responseWithTimestamp,
        elements: [relation] as unknown as OverpassElement[],
      });
      const result = await runToolContract(openstreetmapQueryRaw, { query: RIVER_QUERY, limit: 1 });

      const structured = result.structuredContent as Record<string, unknown>;
      const elements = structured.elements as Record<string, unknown>[];
      expect(elements).toEqual([relation]);
      expect(elements[0]!.members).toHaveLength(11);
      expect(structured).not.toHaveProperty('withheldElements');
      expect(structured).not.toHaveProperty('withheldNotice');

      const text = textOf(result.content);
      expect(markdownText(text)).toContain(`members: ${JSON.stringify(relation.members)}`);
      expect(text).not.toContain('Withheld');
    });

    it('still withholds that relation’s members under max_element_bytes 20000', async () => {
      const relation = riverRelation();
      mockQuery.mockResolvedValue({
        ...responseWithTimestamp,
        elements: [relation] as unknown as OverpassElement[],
      });
      const { result, enrichment } = await run({
        query: RIVER_QUERY,
        limit: 1,
        max_element_bytes: 20_000,
      });

      expect(result.elements[0]!.members).toBeUndefined();
      expect(result.elements[0]!.withheld_keys).toEqual([
        {
          key: 'members',
          item_count: 11,
          serialized_bytes: JSON.stringify(relation.members).length,
        },
      ]);
      expect(enrichment.withheldElements).toEqual([
        {
          type: 'relation',
          id: 6818762,
          keys: ['members'],
          offset: 0,
          maxElementBytes: JSON.stringify(relation).length,
        },
      ]);
    });

    /**
     * #131: with a bound set, the notice first offers the one call that returns the whole
     * page: the same arguments with max_element_bytes raised to the largest withheld
     * element. The largest sits last here, past the first withheld entry, and the page
     * starts at offset 1, so the call has to keep the offset and read every entry.
     */
    it('opens withheldNotice with a whole-page budget, and that call withholds nothing', async () => {
      const small = { type: 'node', id: 7, lat: 47.6, lon: -122.3, tags: { amenity: 'cafe' } };
      const source = [small, heavyRelation(300), small, heavyWay(400, 999), heavyRelation(600, 31)];
      const page = source.slice(1);
      // The mock hands both calls the same objects, so a first call that withheld in place
      // would leave the second comparing against what it changed.
      const pageAsSent = structuredClone(page);
      mockQuery.mockResolvedValue({
        ...responseWithTimestamp,
        elements: source as unknown as OverpassElement[],
      });
      const largest = Math.max(...page.map((el) => JSON.stringify(el).length));
      expect(largest).toBe(JSON.stringify(source[4]).length);

      const first = await run({ limit: 4, offset: 1, max_element_bytes: 2_000 });
      expect(first.enrichment.withheldElements).toHaveLength(3);
      const notice = first.enrichment.withheldNotice as string;
      const call =
        /^Re-call with max_element_bytes (\d+) to return this page whole\. 3 elements/.exec(notice);
      expect(call).not.toBeNull();
      const budget = Number((call as RegExpExecArray)[1]);
      expect(budget).toBe(largest);

      const second = await run({ limit: 4, offset: 1, max_element_bytes: budget });
      expect(second.result.elements).toEqual(pageAsSent);
      expect(second.enrichment.withheldElements).toBeUndefined();
      expect(second.enrichment.withheldNotice).toBeUndefined();
    });

    /**
     * #142: `convert` and `make` with `geom()` print an element's `geometry` as one GeoJSON
     * object, not an array. It is withheld whole like the arrays, and its item count is the
     * coordinate positions it holds, so a feature reads the same count in either form.
     */
    describe('a derived element’s geometry object (#142)', () => {
      const DERIVED_QUERY =
        '[out:json][timeout:25];way(25926124);convert item ::id=id(),::geom=geom();out geom;';
      const utf8 = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
      const position = (i: number) => [-121.9693608 - i * 0.0001, 47.3739868 + i * 0.0001];
      const positions = (count: number) => Array.from({ length: count }, (_, i) => position(i));
      const lineString = (count: number) => ({ type: 'LineString', coordinates: positions(count) });
      const polygon = (...rings: number[]) => ({
        type: 'Polygon',
        coordinates: rings.map((count) => positions(count)),
      });
      const point = () => ({ type: 'Point', coordinates: position(0) });
      const derivedItem = (geometry: object, extra: Record<string, unknown> = {}) => ({
        type: 'item',
        id: 25926124,
        geometry,
        ...extra,
      });

      function serve(elements: object[]): void {
        mockQuery.mockResolvedValue({
          ...responseWithTimestamp,
          elements: elements as unknown as OverpassElement[],
        });
      }

      it('withholds a LineString whole, counting its positions, with the budget that returns it', async () => {
        const item = derivedItem(lineString(678));
        serve([item]);
        const { result, enrichment } = await run({
          query: DERIVED_QUERY,
          max_element_bytes: 1_000,
        });

        expect(result.elements).toEqual([
          {
            type: 'item',
            id: 25926124,
            withheld_keys: [
              { key: 'geometry', item_count: 678, serialized_bytes: utf8(item.geometry) },
            ],
          },
        ]);
        expect(enrichment.withheldElements).toEqual([
          {
            type: 'item',
            id: 25926124,
            keys: ['geometry'],
            offset: 0,
            maxElementBytes: utf8(item),
          },
        ]);
        const opening = `Re-call with max_element_bytes ${utf8(item)} to return this page whole. `;
        expect((enrichment.withheldNotice as string).slice(0, opening.length)).toBe(opening);
      });

      it('returns it whole when re-called with the budget the notice names', async () => {
        const item = derivedItem(lineString(678));
        const asSent = structuredClone(item);
        serve([item]);
        const first = await run({ query: DERIVED_QUERY, max_element_bytes: 1_000 });
        const named = /^Re-call with max_element_bytes (\d+)/.exec(
          first.enrichment.withheldNotice as string,
        );
        expect(named).not.toBeNull();

        const second = await run({
          query: DERIVED_QUERY,
          max_element_bytes: Number((named as RegExpExecArray)[1]),
        });
        expect(second.result.elements).toEqual([asSent]);
        expect(second.enrichment.withheldElements).toBeUndefined();
        expect(second.enrichment.withheldNotice).toBeUndefined();
      });

      it('counts an out geom way’s geometry array and a derived LineString of its vertices alike', async () => {
        const way = heavyWay(678);
        const item = derivedItem(lineString(678));
        serve([way, item]);
        const result = await runToolContract(openstreetmapQueryRaw, {
          query: DERIVED_QUERY,
          max_element_bytes: 1_000,
        });

        const elements = (result.structuredContent as { elements: Record<string, unknown>[] })
          .elements;
        expect(elements.map((el) => el.withheld_keys)).toEqual([
          [
            { key: 'geometry', item_count: 678, serialized_bytes: utf8(way.geometry) },
            { key: 'nodes', item_count: 678, serialized_bytes: utf8(way.nodes) },
          ],
          [{ key: 'geometry', item_count: 678, serialized_bytes: utf8(item.geometry) }],
        ]);
        const text = textOf(result.content);
        expect(text).toContain(
          `  Withheld over max_element_bytes: geometry (678 items, ${utf8(way.geometry)} bytes), nodes (678 items, ${utf8(way.nodes)} bytes)\n`,
        );
        expect(text).toContain(
          `  Withheld over max_element_bytes: geometry (678 items, ${utf8(item.geometry)} bytes)\n`,
        );
      });

      /**
       * Overpass prints a derived geometry as a Point, LineString, Polygon, or GeometryCollection
       * of those, and under `out bb` as a Polygon holding the box's five corners with no ring
       * level. The count walks `coordinates` and `geometries` at any depth, so it is pinned for
       * the GeoJSON multi-part types too.
       */
      it.each([
        { shape: 'a Point', geometry: point(), count: 1 },
        { shape: 'a LineString', geometry: lineString(40), count: 40 },
        { shape: 'a Polygon, over every ring', geometry: polygon(30, 12, 5), count: 47 },
        {
          shape: 'the box out bb prints, five corners with no ring level',
          geometry: {
            type: 'Polygon',
            coordinates: [
              [-122.459696, 47.4810022],
              [-122.224433, 47.4810022],
              [-122.224433, 47.7341503],
              [-122.459696, 47.7341503],
              [-122.459696, 47.4810022],
            ],
          },
          count: 5,
        },
        {
          shape: 'a GeometryCollection, over every member and nested collection',
          geometry: {
            type: 'GeometryCollection',
            geometries: [
              point(),
              lineString(20),
              polygon(10, 4),
              { type: 'GeometryCollection', geometries: [point(), lineString(3)] },
            ],
          },
          count: 1 + 20 + 14 + 1 + 3,
        },
        {
          shape: 'a MultiPoint',
          geometry: { type: 'MultiPoint', coordinates: positions(6) },
          count: 6,
        },
        {
          shape: 'a MultiLineString, over every line',
          geometry: { type: 'MultiLineString', coordinates: [positions(8), positions(3)] },
          count: 11,
        },
        {
          shape: 'a MultiPolygon, over every polygon and ring',
          geometry: {
            type: 'MultiPolygon',
            coordinates: [[positions(30), positions(12)], [positions(9)]],
          },
          count: 51,
        },
        {
          shape: 'a GeometryCollection holding every multi-part type',
          geometry: {
            type: 'GeometryCollection',
            geometries: [
              point(),
              { type: 'MultiPolygon', coordinates: [[positions(10), positions(4)]] },
              { type: 'MultiLineString', coordinates: [positions(2), positions(5)] },
              { type: 'MultiPoint', coordinates: positions(3) },
            ],
          },
          count: 1 + 14 + 7 + 3,
        },
      ])('counts $shape as its coordinate positions', async ({ geometry, count }) => {
        // The tags alone put the element over the bound, so even a Point is withheld.
        const tags = { note: 'x'.repeat(1_200) };
        serve([derivedItem(geometry, { tags })]);
        const { result } = await run({ query: DERIVED_QUERY, max_element_bytes: 1_000 });

        expect(result.elements).toEqual([
          {
            type: 'item',
            id: 25926124,
            tags,
            withheld_keys: [
              { key: 'geometry', item_count: count, serialized_bytes: utf8(geometry) },
            ],
          },
        ]);
      });

      it('returns a derived element at the bound whole and withholds it one byte over', async () => {
        const item = derivedItem(polygon(60, 20));
        const asSent = structuredClone(item);
        serve([item]);

        const at = await run({ query: DERIVED_QUERY, max_element_bytes: utf8(item) });
        expect(at.result.elements).toEqual([asSent]);
        expect(at.enrichment.withheldElements).toBeUndefined();
        expect(at.enrichment.withheldNotice).toBeUndefined();

        const over = await run({ query: DERIVED_QUERY, max_element_bytes: utf8(item) - 1 });
        expect(over.result.elements[0]).not.toHaveProperty('geometry');
        expect(over.enrichment.withheldElements).toEqual([
          {
            type: 'item',
            id: 25926124,
            keys: ['geometry'],
            offset: 0,
            maxElementBytes: utf8(item),
          },
        ]);
      });

      it('returns a derived element whole on both surfaces when max_element_bytes is omitted', async () => {
        const item = derivedItem(lineString(678));
        serve([item]);
        const result = await runToolContract(openstreetmapQueryRaw, { query: DERIVED_QUERY });

        const structured = result.structuredContent as Record<string, unknown>;
        expect(structured.elements).toEqual([item]);
        expect(structured).not.toHaveProperty('withheldElements');
        expect(structured).not.toHaveProperty('withheldNotice');
        const text = textOf(result.content);
        expect(markdownText(text)).toContain(`geometry: ${JSON.stringify(item.geometry)}`);
        // #141: escaped string by string, the line is the bytes escaping the whole JSON gives.
        expect(text).toContain(
          `\n  geometry: ${escapeMarkdownInline(JSON.stringify(item.geometry))}\n`,
        );
        expect(text).not.toContain('Withheld');
      });

      it('discloses the withheld geometry identically on both surfaces', async () => {
        const item = derivedItem(lineString(678));
        serve([item]);
        const result = await runToolContract(openstreetmapQueryRaw, {
          query: DERIVED_QUERY,
          max_element_bytes: 1_000,
        });

        const structured = result.structuredContent as Record<string, unknown>;
        expect(structured.elements).toEqual([
          {
            type: 'item',
            id: 25926124,
            withheld_keys: [
              { key: 'geometry', item_count: 678, serialized_bytes: utf8(item.geometry) },
            ],
          },
        ]);
        expect(structured.withheldElements).toEqual([
          {
            type: 'item',
            id: 25926124,
            keys: ['geometry'],
            offset: 0,
            maxElementBytes: utf8(item),
          },
        ]);

        const text = textOf(result.content);
        expect(text).toContain(
          `  Withheld over max_element_bytes: geometry (678 items, ${utf8(item.geometry)} bytes)`,
        );
        expect(text).toContain(
          `**Withheld Elements:** item 25926124 (geometry) — offset 0, max_element_bytes ${utf8(item)}`,
        );
        expect(markdownText(text)).toContain(
          `Retrieving Withheld Data: ${structured.withheldNotice as string}`,
        );
        expect(text).not.toContain('LineString');
        expect(text).not.toContain('-121.9693608');
      });

      it('names the withheld keys without calling them arrays', async () => {
        serve([derivedItem(lineString(678))]);
        const { enrichment } = await run({ query: DERIVED_QUERY, max_element_bytes: 1_000 });
        const surfaces = {
          withheldNotice: enrichment.withheldNotice as string,
          description: openstreetmapQueryRaw.description,
          max_element_bytes: openstreetmapQueryRaw.input.shape.max_element_bytes.description,
          elements: openstreetmapQueryRaw.output.shape.elements.description,
        };
        for (const [surface, text] of Object.entries(surfaces)) {
          expect(text, surface).toContain('geometry');
          expect(text, surface).not.toMatch(/\barrays?\b/);
        }
      });
    });
  });

  /**
   * Regression for #51: a `[timeout:N]` written into the query string bypasses
   * the `timeout_seconds` field entirely — the handler only injects one when the
   * query lacks it — so the schema cannot reach it and it must survive to the
   * service, which is what derives the client deadline from it.
   */
  describe('in-QL timeout directive (#51)', () => {
    it('passes a hand-written [timeout:180] through untouched', async () => {
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryRaw.errors });
      const input = openstreetmapQueryRaw.input.parse({
        query: '[out:json][timeout:180];node["natural"="peak"](47.5,-122.5,47.7,-122.2);out body;',
        timeout_seconds: 30,
      });
      await openstreetmapQueryRaw.handler(input, ctx);

      const submitted = mockQuery.mock.calls[0]?.[0] as string;
      expect(submitted).toContain('[timeout:180]');
      expect(submitted).not.toContain('[timeout:30]');
      expect(getEnrichment(ctx).effectiveQuery).toContain('[timeout:180]');
    });

    it('accepts timeout_seconds at the advertised 180s ceiling', () => {
      expect(() =>
        openstreetmapQueryRaw.input.parse({ query: VALID_QUERY, timeout_seconds: 180 }),
      ).not.toThrow();
    });
  });

  /**
   * Regression for #68: the preflight, the injection anchor, and the
   * timeout-presence check each matched one exact spelling of a directive
   * Overpass parses with whitespace tolerance, so a valid `[out: json]` query was
   * refused outright — and a preflight-only fix would have left the other two
   * silently wrong. Overpass forgives whitespace inside the brackets but not
   * casing, confirmed against the public endpoint.
   */
  describe('settings-directive spacing (#68)', () => {
    /** Every spelling of the output directive the endpoint answers with JSON. */
    const SPACED_OUT_JSON = ['[out:json]', '[out: json]', '[ out:json ]', '[out :json]'] as const;

    it.each(SPACED_OUT_JSON)(
      'accepts %s at the preflight and submits the query',
      async (directive) => {
        const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryRaw.errors });
        const input = openstreetmapQueryRaw.input.parse({
          query: `${directive}[timeout:15];node["natural"="peak"](47.5,-122.5,47.7,-122.2);out body;`,
        });
        await openstreetmapQueryRaw.handler(input, ctx);

        expect(mockQuery).toHaveBeenCalledTimes(1);
        expect(mockQuery.mock.calls[0]?.[0]).toContain(directive);
      },
    );

    // Casing is the one thing Overpass does not forgive: `[OUT:JSON]` answers
    // HTTP 400 `Unknown attribute "OUT"`. Rejecting it locally is the honest
    // preflight; accepting it would spend an endpoint slot on a certain 400.
    it.each([
      { label: 'no directive at all', query: 'node(1);out;' },
      { label: 'a non-json output format', query: '[out:xml];node(1);out;' },
      { label: 'an uppercase spelling', query: '[OUT:JSON];node(1);out;' },
      { label: 'a mixed-case spelling', query: '[Out:Json];node(1);out;' },
    ])('rejects $label with query_error and never reaches the service', async ({ query }) => {
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryRaw.errors });
      const input = openstreetmapQueryRaw.input.parse({ query });

      const err = (await captureThrown(openstreetmapQueryRaw.handler(input, ctx))) as ContractError;
      expect(err).toBeInstanceOf(McpError);
      expect(err.data.reason).toBe('query_error');
      expect(err.message).toContain('[out:json]');
      expect(mockQuery).not.toHaveBeenCalled();
    });

    /**
     * The injection anchor is the half a preflight-only fix breaks: the literal
     * `.replace('[out:json]', …)` finds nothing in a spaced query, so no timeout
     * is injected, `timeout_seconds` is silently ignored, and `effectiveQuery`
     * echoes the query unmodified. Asserting the submitted string carries the
     * directive — not merely that the call succeeded — is what pins that.
     */
    it('injects the timeout after a spaced [out: json] directive', async () => {
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryRaw.errors });
      const input = openstreetmapQueryRaw.input.parse({
        query: '[out: json];node["natural"="peak"](47.5,-122.5,47.7,-122.2);out body;',
        timeout_seconds: 45,
      });
      await openstreetmapQueryRaw.handler(input, ctx);

      const submitted = mockQuery.mock.calls[0]?.[0] as string;
      // Landed inside the settings block, immediately after the matched
      // directive, with that directive's own spacing left as the caller wrote it.
      expect(submitted).toContain('[out: json][timeout:45]');
      expect(submitted.match(/\[\s*timeout\s*:/g)).toHaveLength(1);
      expect(getEnrichment(ctx).effectiveQuery).toContain('[timeout:45]');
    });

    /**
     * The presence check is the other half. A caller-supplied timeout spelled
     * with spaces used to go unrecognized, so a second directive was injected
     * alongside it and which one Overpass honored was left to parse order —
     * breaking the precedence `timeout_seconds` promises.
     */
    it.each(['[timeout : 15]', '[timeout: 15]', '[ timeout:15 ]', '[timeout:123456]'])(
      'recognizes a caller-supplied %s and injects no second timeout',
      async (directive) => {
        const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryRaw.errors });
        const input = openstreetmapQueryRaw.input.parse({
          query: `[out:json]${directive};node(1);out;`,
          timeout_seconds: 30,
        });
        await openstreetmapQueryRaw.handler(input, ctx);

        const submitted = mockQuery.mock.calls[0]?.[0] as string;
        expect(submitted.match(/\[\s*timeout\s*:/g)).toHaveLength(1);
        expect(submitted).toContain(directive);
        expect(submitted).not.toContain('[timeout:30]');
      },
    );
  });

  /**
   * #106: a query with no `[maxsize:N]` claims Overpass's 536870912-byte default, and the
   * dispatcher admits a query only while its declared size fits in half the space no other
   * query has claimed — so under load a small query was refused for memory it never used.
   * The tool declares 256 MiB unless the caller wrote a maxsize, at the head of the query:
   * Overpass applies the last value it reads, so a caller's directive always comes later and wins.
   */
  describe('declared memory budget (#106)', () => {
    const PEAKS = 'node["natural"="peak"](47.5,-122.5,47.7,-122.2);out body;';

    async function submit(query: string, timeout_seconds?: number): Promise<string> {
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryRaw.errors });
      const input = openstreetmapQueryRaw.input.parse({ query, timeout_seconds });
      await openstreetmapQueryRaw.handler(input, ctx);
      return mockQuery.mock.calls[0]?.[0] as string;
    }

    it.each([
      ['an injected timeout', `[out:json];${PEAKS}`, 45, `[out:json][timeout:45];${PEAKS}`],
      [
        'a caller-supplied timeout, leaving it as written',
        `[out: json][ timeout:15 ];${PEAKS}`,
        undefined,
        `[out: json][ timeout:15 ];${PEAKS}`,
      ],
    ])('prepends [maxsize:268435456] ahead of %s', async (_case, query, timeout, rest) => {
      expect(await submit(query, timeout)).toBe(`[maxsize:268435456]${rest}`);
    });

    it('shows the injected directive in effectiveQuery on both surfaces', async () => {
      const result = await runToolContract(openstreetmapQueryRaw, {
        query: `[out:json];${PEAKS}`,
        timeout_seconds: 45,
      });
      const effective = `[maxsize:268435456][out:json][timeout:45];${PEAKS}`;
      expect(result.structuredContent).toMatchObject({ effectiveQuery: effective });
      expect(markdownText(textOf(result.content))).toContain(
        '[maxsize:268435456][out:json][timeout:45];',
      );
    });

    /** Every spelling below parses in Overpass; each is submitted as written, alone. */
    it.each([
      '[maxsize:1073741824]',
      '[maxsize:512Mi]',
      '[ maxsize : 1Gi ]',
      '[maxsize:2 Gi]',
      '[maxsize:64ki]',
      '[maxsize:300M]',
      '[maxsize:1G]',
      '[maxsize:500000k]',
      '[maxsize:0x20000000]',
      '[maxsize:\n536870912]',
    ])('submits a caller-supplied %j as written, with no second maxsize', async (directive) => {
      for (const query of [`[out:json]${directive};${PEAKS}`, `${directive}[out:json];${PEAKS}`]) {
        mockQuery.mockClear();
        const submitted = await submit(query, 30);
        expect(submitted.match(/\[\s*maxsize\s*:/g)).toHaveLength(1);
        expect(submitted).toContain(directive);
        expect(submitted).not.toContain('268435456');
        expect(submitted).toContain('[timeout:30]');
      }
    });

    /**
     * Overpass reads comments inside a settings group as whitespace, so these parse as a
     * caller maxsize the presence check does not see; the default must land ahead of them.
     */
    it.each([
      '[/* c */maxsize:1073741824]',
      '[maxsize/* c */:1073741824]',
      '[// c\nmaxsize:1073741824]',
    ])(
      'keeps a caller %j the presence check misses after the injected default',
      async (directive) => {
        for (const query of [
          `[out:json]${directive};${PEAKS}`,
          `${directive}[out:json];${PEAKS}`,
        ]) {
          mockQuery.mockClear();
          const submitted = await submit(query, 30);
          expect(submitted.startsWith('[maxsize:268435456]')).toBe(true);
          expect(submitted.indexOf(directive)).toBeGreaterThan(
            submitted.indexOf('[maxsize:268435456]'),
          );
        }
      },
    );

    it('states the injected default in the query description', () => {
      expect(openstreetmapQueryRaw.input.shape.query.description).toContain('[maxsize:268435456]');
    });

    /**
     * #107 widened this hint: a body past the read ceiling is answered by printing less, and
     * raising [maxsize:N] helps only the out-of-memory remark, so the hint says which applies.
     */
    it('recovers from result_too_large by narrowing, printing less, or raising maxsize up to the default', async () => {
      const declared =
        "Narrow the query scope: reduce the bbox or around radius, add more tag filters, or limit element types. Past the read ceiling, also print less per element (out tags or out center rather than out geom or out body). Only when Overpass ran out of memory, raise [maxsize:N] in the query instead, up to 536870912 (Overpass's own default); a busy endpoint is slower to admit a larger value and may refuse it as busy.";
      mockQuery.mockRejectedValue(
        new McpError(
          JsonRpcErrorCode.ServiceUnavailable,
          'Overpass ran out of memory: runtime error: Query ran out of memory in "query" at line 1. It would need at least 274 MB of RAM to continue.',
          { reason: 'result_too_large' },
        ),
      );
      const err = await wireError(
        openstreetmapQueryRaw,
        { query: `[out:json];${PEAKS}` },
        { tenantId: 'test' },
      );

      expect(err.data.reason).toBe('result_too_large');
      expect(err.data.recovery?.hint).toBe(declared);
      expect(err.text).toContain(`Recovery: ${declared}`);
    });
  });

  /**
   * The `offset` description tells callers the element count and response size past which
   * paging re-queries instead of reading cache. Those are the service's cache ceilings, so
   * the two drift apart silently unless something holds them together.
   */
  it('quotes both service cache ceilings verbatim in the offset description', () => {
    const offsetField = openstreetmapQueryRaw.input.shape.offset;
    expect(offsetField.description).toContain(`${CACHE_MAX_ELEMENTS} elements`);
    expect(offsetField.description).toContain(`${CACHE_MAX_BYTES / (1024 * 1024)} MiB`);
  });

  describe('format', () => {
    it('renders elements with type, id, and tags', () => {
      const output = {
        elements: [
          {
            type: 'node',
            id: 987654321,
            lat: 47.62,
            lon: -122.35,
            tags: { natural: 'peak', name: 'Mt Rainier' },
          },
        ],
        total_elements: 1,
        data_timestamp: '2025-03-01T12:00:00Z',
        attribution: 'Data © OpenStreetMap contributors, ODbL 1.0',
      };
      const blocks = openstreetmapQueryRaw.format!(output);
      expect(blocks[0]!.type).toBe('text');
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('1 element returned');
      expect(text).toContain('node');
      expect(text).toContain('987654321');
      expect(text).toContain('Mt Rainier');
      expect(text).toContain('natural=peak');
      expect(text).toContain('Coordinates: 47.62, -122.35');
      expect(text).toContain('2025-03-01');
      expect(text).toContain('OpenStreetMap');
    });

    it('renders "elements returned" in singular for one element', () => {
      const output = {
        elements: [{ type: 'node', id: 1 }],
        total_elements: 1,
        attribution: 'Data © OpenStreetMap contributors, ODbL 1.0',
      };
      const blocks = openstreetmapQueryRaw.format!(output);
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('1 element returned');
    });

    it('renders all elements without truncating at 50 (#20)', () => {
      const elements = Array.from({ length: 75 }, (_, i) => ({
        type: 'node',
        id: i + 1,
        lat: 47.6,
        lon: -122.3,
      }));
      const output = {
        elements,
        total_elements: 75,
        attribution: 'Data © OpenStreetMap contributors, ODbL 1.0',
      };
      const blocks = openstreetmapQueryRaw.format!(output);
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('**node** 75');
      expect(text).not.toContain('more elements');
    });

    it('omits the coordinates line for elements without lat/lon (#20)', () => {
      const output = {
        elements: [{ type: 'way', id: 5, tags: { highway: 'residential' } }],
        total_elements: 1,
        attribution: 'Data © OpenStreetMap contributors, ODbL 1.0',
      };
      const blocks = openstreetmapQueryRaw.format!(output);
      const text = (blocks[0] as { text: string }).text;
      expect(text).not.toContain('Coordinates:');
      expect(text).toContain('highway=residential');
    });

    it('omits data_timestamp line when absent', () => {
      const output = {
        elements: [{ type: 'node', id: 1 }],
        total_elements: 1,
        attribution: 'Data © OpenStreetMap contributors, ODbL 1.0',
      };
      const blocks = openstreetmapQueryRaw.format!(output);
      const text = (blocks[0] as { text: string }).text;
      expect(text).not.toContain('Data as of:');
    });

    it('renders a way element nodes array in content[] (#20)', () => {
      const output = {
        elements: [
          {
            type: 'way',
            id: 12903132,
            nodes: [825308606, 118329594, 825308607],
            tags: { name: 'Space Needle', building: 'tower' },
          },
        ],
        total_elements: 1,
        attribution: 'Data © OpenStreetMap contributors, ODbL 1.0',
      };
      const blocks = openstreetmapQueryRaw.format!(output);
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('Space Needle');
      // The full nodes array must reach content[], not just structuredContent.
      expect(text).toContain('nodes:');
      expect(text).toContain('825308606');
      expect(text).toContain('118329594');
      expect(text).toContain('825308607');
    });

    it('renders out-meta fields (timestamp/version/changeset/user/uid) in content[] (#20)', () => {
      const output = {
        elements: [
          {
            type: 'node',
            id: 663911505,
            lat: 47.599091,
            lon: -122.331856,
            timestamp: '2024-01-15T12:00:00Z',
            version: 7,
            changeset: 145678901,
            user: 'osm_mapper',
            uid: 42,
            tags: { amenity: 'cafe' },
          },
        ],
        total_elements: 1,
        attribution: 'Data © OpenStreetMap contributors, ODbL 1.0',
      };
      const blocks = openstreetmapQueryRaw.format!(output);
      const text = (blocks[0] as { text: string }).text;
      // Existing readable lines still render.
      expect(text).toContain('Coordinates: 47.599091, -122.331856');
      expect(text).toContain('amenity=cafe');
      // Every out-meta field also reaches content[].
      expect(text).toContain('timestamp: 2024-01-15T12:00:00Z');
      expect(text).toContain('version: 7');
      expect(text).toContain('changeset: 145678901');
      expect(text).toContain('user: osm_mapper');
      expect(text).toContain('uid: 42');
    });

    it('renders Snapshot as of and Database as of when snapshot_date is present (#149)', () => {
      const withBoth = textOf(
        openstreetmapQueryRaw.format!({
          elements: [{ type: 'node', id: 1 }],
          total_elements: 1,
          snapshot_date: '2020-01-01T00:00:00Z',
          data_timestamp: '2026-12-24T01:39:02Z',
          attribution: 'Data © OpenStreetMap contributors, ODbL 1.0',
        }),
      );
      expect(withBoth).toContain('**Snapshot as of:** 2020-01-01T00:00:00Z');
      expect(withBoth).toContain('**Database as of:** 2026-12-24T01:39:02Z');
      expect(withBoth).not.toContain('**Data as of:**');

      const snapshotOnly = textOf(
        openstreetmapQueryRaw.format!({
          elements: [{ type: 'node', id: 1 }],
          total_elements: 1,
          snapshot_date: '2020-01-01T00:00:00Z',
          attribution: 'Data © OpenStreetMap contributors, ODbL 1.0',
        }),
      );
      expect(snapshotOnly).toContain('**Snapshot as of:** 2020-01-01T00:00:00Z');
      expect(snapshotOnly).not.toContain('Database as of');
      expect(snapshotOnly).not.toContain('Data as of');
    });
  });

  describe('non-snapshot and non-area characterization (pre-#149/#151 baseline)', () => {
    it('renders Data as of and omits snapshot_date and areasTimestamp on a plain query', async () => {
      const result = await runToolContract(openstreetmapQueryRaw, { query: VALID_QUERY });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        data_timestamp: '2025-03-01T12:00:00Z',
        total_elements: 1,
      });
      expect(result.structuredContent).not.toHaveProperty('snapshot_date');
      expect(result.structuredContent).not.toHaveProperty('areasTimestamp');
      const text = textOf(result.content);
      expect(text).toContain('**Data as of:** 2025-03-01T12:00:00Z');
      expect(text).not.toContain('Snapshot as of');
      expect(text).not.toContain('Database as of');
      expect(text).not.toContain('Areas Data As Of');
    });

    it('omits all freshness headers when osm3s is absent on a plain query', async () => {
      mockQuery.mockResolvedValue(responseWithoutTimestamp);
      const result = await runToolContract(openstreetmapQueryRaw, { query: VALID_QUERY });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).not.toHaveProperty('data_timestamp');
      expect(result.structuredContent).not.toHaveProperty('snapshot_date');
      expect(result.structuredContent).not.toHaveProperty('areasTimestamp');
      const text = textOf(result.content);
      expect(text).not.toContain('Data as of');
      expect(text).not.toContain('Snapshot as of');
      expect(text).not.toContain('Database as of');
      expect(text).not.toContain('Areas Data As Of');
    });
  });

  describe('[date:] snapshot disclosure (#149)', () => {
    /** Captured from overpass-api.de on a `[date:"2020-01-01T00:00:00Z"]` query. */
    const historicalResponse: OverpassResponse = {
      version: 0.6,
      osm3s: {
        timestamp_osm_base: '2026-12-24T01:39:02Z',
        copyright:
          'The data included in this document is from www.openstreetmap.org. The data is made available under ODbL.',
      },
      elements: [
        {
          type: 'node',
          id: 323588303,
          lat: 45.5228714,
          lon: -122.6787628,
          tags: { amenity: 'toilets', fee: 'no', wheelchair: 'yes' },
        },
        {
          type: 'node',
          id: 580219227,
          lat: 45.526708,
          lon: -122.6759815,
          tags: { amenity: 'toilets', name: 'The Portland Loo', website: 'http://theloo.biz/' },
        },
      ],
    };

    const DATE_QUERY =
      '[out:json][timeout:60][date:"2020-01-01T00:00:00Z"];node[amenity=toilets](45.51,-122.69,45.53,-122.66);out meta;';

    it('returns snapshot_date, keeps data_timestamp, and renders Snapshot as of + Database as of', async () => {
      mockQuery.mockResolvedValue(historicalResponse);
      const result = await runToolContract(openstreetmapQueryRaw, {
        query: DATE_QUERY,
        limit: 2,
      });

      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        snapshot_date: '2020-01-01T00:00:00Z',
        data_timestamp: '2026-12-24T01:39:02Z',
        total_elements: 2,
      });
      const text = textOf(result.content);
      expect(text).toContain('**Snapshot as of:** 2020-01-01T00:00:00Z');
      expect(text).toContain('**Database as of:** 2026-12-24T01:39:02Z');
      expect(text).not.toContain('**Data as of:**');
    });

    it('renders Snapshot as of without Database as of when endpoint omits osm3s', async () => {
      mockQuery.mockResolvedValue(responseWithoutTimestamp);
      const result = await runToolContract(openstreetmapQueryRaw, { query: DATE_QUERY });

      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        snapshot_date: '2020-01-01T00:00:00Z',
      });
      expect(result.structuredContent).not.toHaveProperty('data_timestamp');
      const text = textOf(result.content);
      expect(text).toContain('**Snapshot as of:** 2020-01-01T00:00:00Z');
      expect(text).not.toContain('Database as of');
      expect(text).not.toContain('Data as of');
    });

    it('preserves snapshot_date on empty match, offset past end, and limit-clamped responses', async () => {
      // Empty match
      mockQuery.mockResolvedValue({ ...historicalResponse, elements: [] });
      const empty = await runToolContract(openstreetmapQueryRaw, { query: DATE_QUERY });
      expect(empty.isError).not.toBe(true);
      expect(empty.structuredContent).toMatchObject({
        snapshot_date: '2020-01-01T00:00:00Z',
        total_elements: 0,
      });
      expect(textOf(empty.content)).toContain('**Snapshot as of:** 2020-01-01T00:00:00Z');

      // Offset past end
      mockQuery.mockResolvedValue(historicalResponse);
      const pastEnd = await runToolContract(openstreetmapQueryRaw, {
        query: DATE_QUERY,
        offset: 50,
      });
      expect(pastEnd.isError).not.toBe(true);
      expect(pastEnd.structuredContent).toMatchObject({
        snapshot_date: '2020-01-01T00:00:00Z',
        total_elements: 0,
      });
      expect(textOf(pastEnd.content)).toContain('**Snapshot as of:** 2020-01-01T00:00:00Z');
      expect(textOf(pastEnd.content)).toContain('Offset 50 is past the end');

      // Cap reached (limit > 500 clamped)
      const clamped = await runToolContract(openstreetmapQueryRaw, {
        query: DATE_QUERY,
        limit: 600,
      });
      expect(clamped.isError).not.toBe(true);
      expect(clamped.structuredContent).toMatchObject({
        snapshot_date: '2020-01-01T00:00:00Z',
        limitNotice: expect.any(String),
      });
      expect(textOf(clamped.content)).toContain('**Snapshot as of:** 2020-01-01T00:00:00Z');
    });

    it('omits snapshot_date when cleared by [date:""] or only present in comments/body', async () => {
      mockQuery.mockResolvedValue(historicalResponse);
      for (const query of [
        '[out:json][date:"2020-01-01T00:00:00Z"][date:""];node(1);out;',
        "[out:json][date:''];node(1);out;",
        '/* [date:"2012-01-01T00:00:00Z"] */[out:json];node(1);out;',
        '[out:json];node["note"="[date:\\"2020-01-01T00:00:00Z\\"]"];out;',
      ]) {
        const result = await runToolContract(openstreetmapQueryRaw, { query });
        expect(result.isError).not.toBe(true);
        expect(result.structuredContent).not.toHaveProperty('snapshot_date');
        expect(textOf(result.content)).toContain('**Data as of:** 2026-12-24T01:39:02Z');
        expect(textOf(result.content)).not.toContain('Snapshot as of');
      }
    });

    it('escapes markdown characters in snapshot_date on content[] while keeping structuredContent raw', async () => {
      mockQuery.mockResolvedValue(historicalResponse);
      const rawDate = '2020*01*_01_[x](y)';
      const result = await runToolContract(openstreetmapQueryRaw, {
        query: `[out:json][date:"${rawDate}"];node(1);out;`,
      });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({ snapshot_date: rawDate });
      const text = textOf(result.content);
      expect(text).toContain(`**Snapshot as of:** ${escapeMarkdownInline(rawDate)}`);
      expect(markdownText(text)).toContain(`Snapshot as of: ${rawDate}`);
    });

    it('still surfaces query_unsupported recovery hint when endpoint lacks attic data', async () => {
      mockQuery.mockRejectedValue(
        new McpError(
          JsonRpcErrorCode.ServiceUnavailable,
          'No configured Overpass endpoint holds the data this query reads: https://overpass.example (no attic data).',
          { reason: 'query_unsupported' },
        ),
      );
      const err = await wireError(
        openstreetmapQueryRaw,
        { query: DATE_QUERY },
        { tenantId: 'test' },
      );
      expect(err.data.reason).toBe('query_unsupported');
      expect(err.data.recovery?.hint).toContain('drop the [date:], [diff:], or [adiff:]');
      expect(err.text).toContain('drop the [date:], [diff:], or [adiff:]');
    });

    it('rejects a [date:] query missing [out:json] at preflight with query_error', async () => {
      const err = await wireError(
        openstreetmapQueryRaw,
        { query: '[date:"2020-01-01T00:00:00Z"];node(1);out;' },
        { tenantId: 'test' },
      );
      expect(err.data.reason).toBe('query_error');
      expect(mockQuery).not.toHaveBeenCalled();
    });
  });

  describe('areasTimestamp enrichment (#151)', () => {
    /** Captured from overpass-api.de on a `map_to_area` query. */
    const areaResponse: OverpassResponse = {
      version: 0.6,
      osm3s: {
        timestamp_osm_base: '2026-12-24T01:39:02Z',
        timestamp_areas_base: '2026-12-23T21:48:51Z',
        copyright:
          'The data included in this document is from www.openstreetmap.org. The data is made available under ODbL.',
      },
      elements: [
        {
          type: 'node',
          id: 419519151,
          lat: 47.685326,
          lon: -122.336602,
          tags: { amenity: 'drinking_water', fountain: 'bubbler' },
        },
        {
          type: 'node',
          id: 581066552,
          lat: 47.599047,
          lon: -122.328199,
          tags: { amenity: 'drinking_water', note: 'Inside Union Station' },
        },
        {
          type: 'node',
          id: 763004590,
          lat: 47.6276524,
          lon: -122.3671992,
          tags: { amenity: 'drinking_water', check_date: '2026-02-02' },
        },
      ],
    };

    const AREA_QUERY =
      '[out:json][timeout:25];rel(237385);map_to_area->.a;node[amenity=drinking_water](area.a);out 3;';

    it('reports areasTimestamp on structuredContent and content[] when timestamp_areas_base is present', async () => {
      mockQuery.mockResolvedValue(areaResponse);
      const result = await runToolContract(openstreetmapQueryRaw, {
        query: AREA_QUERY,
        limit: 3,
      });

      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        data_timestamp: '2026-12-24T01:39:02Z',
        areasTimestamp: '2026-12-23T21:48:51Z',
        total_elements: 3,
      });
      const text = textOf(result.content);
      expect(text).toContain('**Data as of:** 2026-12-24T01:39:02Z');
      expect(markdownText(text)).toContain('Areas Data As Of: 2026-12-23T21:48:51Z');
    });

    it('omits areasTimestamp when absent, empty string, or osm3s is missing', async () => {
      for (const response of [
        responseWithTimestamp,
        {
          ...responseWithTimestamp,
          osm3s: { timestamp_osm_base: '2026-12-24T01:39:02Z', timestamp_areas_base: '' },
        },
        responseWithoutTimestamp,
      ]) {
        mockQuery.mockResolvedValue(response);
        const result = await runToolContract(openstreetmapQueryRaw, { query: VALID_QUERY });
        expect(result.isError).not.toBe(true);
        expect(result.structuredContent).not.toHaveProperty('areasTimestamp');
        expect(textOf(result.content)).not.toContain('Areas Data As Of');
      }
    });

    it('composes areasTimestamp alongside snapshot_date on [date:] + map_to_area queries (#149 + #151)', async () => {
      mockQuery.mockResolvedValue(areaResponse);
      const query =
        '[out:json][timeout:25][date:"2020-01-01T00:00:00Z"];rel(237385);map_to_area->.a;node[amenity=drinking_water](area.a);out 2;';
      const result = await runToolContract(openstreetmapQueryRaw, { query, limit: 2 });

      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        snapshot_date: '2020-01-01T00:00:00Z',
        data_timestamp: '2026-12-24T01:39:02Z',
        areasTimestamp: '2026-12-23T21:48:51Z',
      });
      const text = textOf(result.content);
      expect(text).toContain('**Snapshot as of:** 2020-01-01T00:00:00Z');
      expect(text).toContain('**Database as of:** 2026-12-24T01:39:02Z');
      expect(text).not.toContain('**Data as of:**');
      expect(markdownText(text)).toContain('Areas Data As Of: 2026-12-23T21:48:51Z');
    });

    it('preserves areasTimestamp and snapshot_date across cached re-paging through real OverpassService', async () => {
      const http = createFetchMock([
        {
          method: 'POST',
          match: (req) => new URL(req.url).origin === 'https://overpass-api.de',
          respond: Response.json(areaResponse),
        },
      ]);
      const realService = new OverpassService({} as AppConfig, createInMemoryStorage());
      const sharedCtx = createMockContext({
        tenantId: 'cache-paging-test',
        errors: openstreetmapQueryRaw.errors,
      });
      mockQuery.mockImplementation((ql, callCtx) =>
        realService.query(ql, { ...(callCtx as Context), state: sharedCtx.state }),
      );

      http.install();
      try {
        const query =
          '[out:json][timeout:25][date:"2020-01-01T00:00:00Z"];rel(237385);map_to_area->.a;node[amenity=drinking_water](area.a);out 3;';

        const page1 = await runToolContract(openstreetmapQueryRaw, { query, limit: 2, offset: 0 });
        expect(page1.isError).not.toBe(true);
        expect(http.calls).toHaveLength(1);
        expect(page1.structuredContent).toMatchObject({
          snapshot_date: '2020-01-01T00:00:00Z',
          data_timestamp: '2026-12-24T01:39:02Z',
          areasTimestamp: '2026-12-23T21:48:51Z',
          total_elements: 2,
          totalFound: 3,
          truncated: true,
          nextOffset: 2,
        });
        expect(markdownText(textOf(page1.content))).toContain(
          'Areas Data As Of: 2026-12-23T21:48:51Z',
        );

        // Page 2 must read from the real OverpassService ctx.state cache (no 2nd HTTP call).
        const page2 = await runToolContract(openstreetmapQueryRaw, { query, limit: 2, offset: 2 });
        expect(page2.isError).not.toBe(true);
        expect(http.calls).toHaveLength(1);
        expect(page2.structuredContent).toMatchObject({
          snapshot_date: '2020-01-01T00:00:00Z',
          data_timestamp: '2026-12-24T01:39:02Z',
          areasTimestamp: '2026-12-23T21:48:51Z',
          total_elements: 1,
          totalFound: 3,
          truncated: false,
        });
        expect(textOf(page2.content)).toContain('**Snapshot as of:** 2020-01-01T00:00:00Z');
        expect(textOf(page2.content)).toContain('**Database as of:** 2026-12-24T01:39:02Z');
        expect(markdownText(textOf(page2.content))).toContain(
          'Areas Data As Of: 2026-12-23T21:48:51Z',
        );

        // Offset past end also reads cache and preserves metadata.
        const page3 = await runToolContract(openstreetmapQueryRaw, { query, limit: 2, offset: 10 });
        expect(page3.isError).not.toBe(true);
        expect(http.calls).toHaveLength(1);
        expect(page3.structuredContent).toMatchObject({
          snapshot_date: '2020-01-01T00:00:00Z',
          data_timestamp: '2026-12-24T01:39:02Z',
          areasTimestamp: '2026-12-23T21:48:51Z',
          total_elements: 0,
        });
        expect(markdownText(textOf(page3.content))).toContain(
          'Areas Data As Of: 2026-12-23T21:48:51Z',
        );
      } finally {
        http.restore();
        realService.dispose();
      }
    });
  });
});
