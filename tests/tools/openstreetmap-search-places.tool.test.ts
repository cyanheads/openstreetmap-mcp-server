/**
 * @fileoverview Tests for the openstreetmap-search-places tool.
 * @module tests/tools/openstreetmap-search-places.tool.test
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nominatimLanguageInput } from '@/mcp-server/tools/definitions/openstreetmap-nominatim-input.js';
import { openstreetmapSearchPlaces } from '@/mcp-server/tools/definitions/openstreetmap-search-places.tool.js';
import type { NominatimService } from '@/services/nominatim/nominatim-service.js';
import type { NominatimPlace, NominatimSearchParams } from '@/services/nominatim/types.js';
import { contentText } from '../helpers/content.js';
import { type ContractError, captureThrown, wireError } from '../helpers/handler-error.js';
import { markdownText, quotedNotice } from '../helpers/markdown.js';

/**
 * The error `fetchWithTimeout` raises for a Nominatim HTTP 400: status-mapped to
 * InvalidParams, no `reason`, and the rejected request's JSON body under `data.body`.
 */
function nominatimBadRequest(message: string): McpError {
  return new McpError(JsonRpcErrorCode.InvalidParams, 'Nominatim returned HTTP 400 Bad Request.', {
    status: 400,
    statusText: 'Bad Request',
    body: JSON.stringify({ error: { code: 400, message } }),
    errorSource: 'FetchHttpError',
  });
}

// --- service mock --------------------------------------------------------

const mockSearch =
  vi.fn<(params: NominatimSearchParams, ctx: Context) => Promise<NominatimPlace[]>>();

vi.mock('@/services/nominatim/nominatim-service.js', () => ({
  getNominatimService: () => ({ search: mockSearch }),
}));

// The #119 cases route mockSearch through the real service at the fetch seam, which reads
// its base URL here rather than from the developer's environment.
vi.mock('@/config/server-config.js', () => ({
  getServerConfig: () => ({
    nominatimBaseUrl: 'https://nominatim.openstreetmap.org',
    nominatimUserAgent: 'openstreetmap-mcp-server/test',
  }),
}));

/** The hint a miss carries when a narrowing filter was sent (#116): a fixed lead, plus a sentence per filter that has its own pitfall. */
const FILTERED_HINT_LEAD =
  'Relax or drop the filters named in the message, then retry before changing the query: any of them can exclude every match of a correct query.';
const FILTERED_HINT_COUNTRYCODES =
  'countrycodes takes ISO 3166-1 alpha-2 codes (the United Kingdom is gb, not uk).';
const FILTERED_HINT_VIEWBOX = 'A bounded viewbox must contain the place.';
const filteredHint = (...sentences: string[]) => [FILTERED_HINT_LEAD, ...sentences].join(' ');

/** The hint a `language` value with no readable tag is rejected with (#134, #144). */
const LANGUAGE_HINT =
  'language: Expected a language tag with a two- or three-letter primary subtag ("en", "zh-Hant", "en_US", "ja_rm"), or a comma-separated list of them, each optionally weighted ("fr;q=0.8"); a language name ("English") or an encoding or modifier suffix ("en_US.UTF-8", "sr_RS@latin") is not one.';

// --- fixtures ------------------------------------------------------------

const minimalPlace: NominatimPlace = {
  place_id: 1234,
  lat: 47.6062,
  lon: -122.3321,
  display_name: 'Seattle, King County, Washington, United States',
};

const richPlace: NominatimPlace = {
  place_id: 9999,
  osm_type: 'node',
  osm_id: 240109189,
  lat: 47.6205,
  lon: -122.3493,
  display_name: 'Space Needle, 400, Broad Street, Seattle Center, Seattle, Washington, 98109',
  name: 'Space Needle',
  category: 'man_made',
  type: 'tower',
  importance: 0.7,
  address: { road: 'Broad Street', city: 'Seattle', state: 'Washington', country_code: 'us' },
  boundingbox: [47.619, 47.622, -122.352, -122.347],
  extratags: { wikidata: 'Q178640', website: 'https://www.spaceneedle.com' },
};

// -------------------------------------------------------------------------

describe('openstreetmapSearchPlaces', () => {
  beforeEach(() => {
    mockSearch.mockReset();
  });

  describe('argument aliases (#110)', () => {
    it('maps q with canonical defaults and both output surfaces', async () => {
      mockSearch.mockResolvedValue([minimalPlace]);
      const result = await runToolContract(openstreetmapSearchPlaces, { q: 'Seattle' } as never);
      expect(result.isError).not.toBe(true);
      // Nominatim is asked for one extra match to detect the page boundary.
      expect(mockSearch).toHaveBeenCalledWith(
        { q: 'Seattle', limit: 6, extratags: false, namedetails: false },
        expect.anything(),
      );
      expect(result.structuredContent).toMatchObject({ results: [{ place_id: 1234 }] });
      expect(contentText(result.content)).toContain('Seattle');
    });

    it('keeps no_results recovery after alias parsing', async () => {
      mockSearch.mockResolvedValue([]);
      const result = await runToolContract(openstreetmapSearchPlaces, { q: 'Nowhere' } as never);
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason: 'no_results' }, message: 'No places found for "Nowhere"' },
      });
      expect(contentText(result.content)).toContain('No places found for "Nowhere"');
    });
  });

  describe('happy path — free-form query', () => {
    it('returns geocoding results for a valid query', async () => {
      mockSearch.mockResolvedValue([minimalPlace]);
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapSearchPlaces.errors });
      const input = openstreetmapSearchPlaces.input.parse({ query: 'Seattle' });
      const result = await openstreetmapSearchPlaces.handler(input, ctx);

      expect(result.total).toBe(1);
      expect(result.results[0]).toMatchObject({
        place_id: 1234,
        lat: 47.6062,
        lon: -122.3321,
        display_name: 'Seattle, King County, Washington, United States',
      });
      expect(result.attribution).toContain('OpenStreetMap');
    });

    it('includes optional fields when present in upstream response', async () => {
      mockSearch.mockResolvedValue([richPlace]);
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapSearchPlaces.errors });
      const input = openstreetmapSearchPlaces.input.parse({ query: 'Space Needle Seattle' });
      const result = await openstreetmapSearchPlaces.handler(input, ctx);

      expect(result.results[0]).toMatchObject({
        osm_type: 'node',
        osm_id: 240109189,
        name: 'Space Needle',
        category: 'man_made',
        type: 'tower',
        importance: 0.7,
      });
      expect(result.results[0]?.address).toBeDefined();
      expect(result.results[0]?.extratags).toBeDefined();
    });

    // #132: the rendering rule is tabled in openstreetmap-format.test.ts; this is the wiring,
    // on the same-name boundaries addresstype exists to tell apart.
    it('returns each result’s addresstype as sent on both surfaces', async () => {
      const boundary = (osm_id: number, display_name: string, addresstype: string) => ({
        place_id: osm_id,
        osm_type: 'relation' as const,
        osm_id,
        lat: 47,
        lon: -120,
        display_name,
        category: 'boundary',
        type: 'administrative',
        addresstype,
      });
      mockSearch.mockResolvedValue([
        {
          ...boundary(5396194, 'Washington, District of Columbia', 'city'),
          category: 'place',
          type: 'city',
        },
        boundary(165479, 'Washington, United States', 'state'),
        boundary(1837751, 'Washington County, Texas', 'county'),
        boundary(417151, 'Washington County, Pennsylvania', 'county'),
        boundary(1800901, 'Washington County, Illinois', 'county'),
      ]);
      const result = await runToolContract(openstreetmapSearchPlaces, {
        query: 'Washington',
        countrycodes: 'us',
        limit: 5,
      });
      const { results } = result.structuredContent as { results: { addresstype?: string }[] };
      expect(results.map((r) => r.addresstype)).toEqual([
        'city',
        'state',
        'county',
        'county',
        'county',
      ]);
      expect(contentText(result.content)).toContain(
        '**OSM:** R165479\n**Category:** boundary / administrative\n**Address type:** state\n',
      );
    });
  });

  describe('happy path — structured query', () => {
    it('accepts structured address fields', async () => {
      mockSearch.mockResolvedValue([minimalPlace]);
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapSearchPlaces.errors });
      const input = openstreetmapSearchPlaces.input.parse({ city: 'Seattle', state: 'Washington' });
      const result = await openstreetmapSearchPlaces.handler(input, ctx);
      expect(result.total).toBe(1);
    });

    it('passes optional filters to the service', async () => {
      mockSearch.mockResolvedValue([minimalPlace]);
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapSearchPlaces.errors });
      const input = openstreetmapSearchPlaces.input.parse({
        query: 'pharmacy',
        countrycodes: 'us',
        limit: 10,
        extratags: true,
        language: 'en',
      });
      await openstreetmapSearchPlaces.handler(input, ctx);
      expect(mockSearch).toHaveBeenCalledOnce();
    });
  });

  describe('sparse upstream payload', () => {
    it('handles a place with only required fields (no optional data)', async () => {
      mockSearch.mockResolvedValue([minimalPlace]);
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapSearchPlaces.errors });
      const input = openstreetmapSearchPlaces.input.parse({ query: 'Seattle' });
      const result = await openstreetmapSearchPlaces.handler(input, ctx);

      const r = result.results[0]!;
      expect(r.name).toBeUndefined();
      expect(r.category).toBeUndefined();
      expect(r.osm_type).toBeUndefined();
      expect(r.address).toBeUndefined();
      expect(r.extratags).toBeUndefined();
    });

    // #132: no addresstype upstream means no key and no line, and type is never copied in.
    it('omits addresstype and its line when the upstream record has none', async () => {
      mockSearch.mockResolvedValue([richPlace]);
      const result = await runToolContract(openstreetmapSearchPlaces, { query: 'Space Needle' });
      const place = (result.structuredContent as { results: Record<string, unknown>[] })
        .results[0]!;
      expect(place.type).toBe('tower');
      expect(Object.hasOwn(place, 'addresstype')).toBe(false);
      expect(contentText(result.content)).not.toContain('Address type');
    });

    // The upstream body is not validated, so a label that is not a string must not fail the call.
    it.each([[5], [true], [{}], [['state']]])(
      'omits an addresstype of %j instead of failing the call',
      async (addresstype) => {
        mockSearch.mockResolvedValue([
          { ...richPlace, addresstype } as unknown as typeof richPlace,
        ]);
        const result = await runToolContract(openstreetmapSearchPlaces, { query: 'Space Needle' });
        expect(result.isError).toBeFalsy();
        const place = (result.structuredContent as { results: Record<string, unknown>[] })
          .results[0]!;
        expect(place.type).toBe('tower');
        expect(Object.hasOwn(place, 'addresstype')).toBe(false);
        expect(contentText(result.content)).not.toContain('Address type');
      },
    );
  });

  describe('enrichment', () => {
    it('echoes free-form query as effectiveQuery', async () => {
      mockSearch.mockResolvedValue([minimalPlace]);
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapSearchPlaces.errors });
      const input = openstreetmapSearchPlaces.input.parse({ query: 'Space Needle Seattle' });
      await openstreetmapSearchPlaces.handler(input, ctx);
      const enrichment = getEnrichment(ctx);
      expect(enrichment.effectiveQuery).toBe('Space Needle Seattle');
    });

    it('reconstructs effectiveQuery from structured address fields', async () => {
      mockSearch.mockResolvedValue([minimalPlace]);
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapSearchPlaces.errors });
      const input = openstreetmapSearchPlaces.input.parse({
        city: 'Seattle',
        state: 'Washington',
        country: 'US',
      });
      await openstreetmapSearchPlaces.handler(input, ctx);
      const enrichment = getEnrichment(ctx);
      expect(enrichment.effectiveQuery).toBe('Seattle, Washington, US');
    });

    it('excludes undefined/empty structured fields from effectiveQuery', async () => {
      mockSearch.mockResolvedValue([minimalPlace]);
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapSearchPlaces.errors });
      const input = openstreetmapSearchPlaces.input.parse({ city: 'Seattle' });
      await openstreetmapSearchPlaces.handler(input, ctx);
      const enrichment = getEnrichment(ctx);
      // Only 'Seattle' — other fields are undefined and should be filtered out
      expect(enrichment.effectiveQuery).toBe('Seattle');
    });
  });

  describe('truncation (#15)', () => {
    it('omits truncated enrichment when results are below the requested limit', async () => {
      mockSearch.mockResolvedValue([minimalPlace]);
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapSearchPlaces.errors });
      const input = openstreetmapSearchPlaces.input.parse({ query: 'Seattle', limit: 5 });
      await openstreetmapSearchPlaces.handler(input, ctx);

      const enrichment = getEnrichment(ctx);
      expect(enrichment.truncated).toBeUndefined();
      expect(enrichment.shown).toBeUndefined();
      expect(enrichment.cap).toBeUndefined();
      // #115: a first page short of the limit still opens the walk.
      expect(enrichment.nextExcludeIds).toEqual(['1234']);
    });

    /**
     * The case this issue tracks: a page that exactly fills `limit` with nothing
     * beyond it. Nominatim's /search reports no total anywhere — not in the JSON body
     * (a bare array) and not in the response headers — so page size alone cannot tell
     * "capped, more available" from "coincidentally exhausted", and the false positive
     * pointed callers at a nextExcludeIds walk that came back empty on the next call.
     */
    it('asks Nominatim for one result past the limit as the exhaustion probe', async () => {
      mockSearch.mockResolvedValue([minimalPlace]);
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapSearchPlaces.errors });
      const input = openstreetmapSearchPlaces.input.parse({ query: 'coffee shops', limit: 3 });
      await openstreetmapSearchPlaces.handler(input, ctx);
      expect(mockSearch.mock.calls[0]![0].limit).toBe(4);
    });

    /**
     * The probe reports the relevance cutoff, not the end of the set: verified live,
     * `q=pharmacy&limit=11` returns 10 rows, yet excluding those 10 ids returns 10 more.
     * So a full page with no probe hit still offers the paging token — withholding it
     * ended the walk while less-accurate matches remained reachable.
     */
    it('offers nextExcludeIds on a full page even when the probe finds nothing', async () => {
      const exact = Array.from({ length: 3 }, (_, i) => ({ ...minimalPlace, place_id: 1000 + i }));
      mockSearch.mockResolvedValue(exact);
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapSearchPlaces.errors });
      const input = openstreetmapSearchPlaces.input.parse({ query: 'coffee shops', limit: 3 });
      const result = await openstreetmapSearchPlaces.handler(input, ctx);

      expect(result.total).toBe(3);
      const enrichment = getEnrichment(ctx);
      expect(enrichment.truncated).toBeUndefined();
      expect(enrichment.shown).toBeUndefined();
      expect(enrichment.cap).toBeUndefined();
      expect(enrichment.nextExcludeIds).toEqual(['1000', '1001', '1002']);
    });

    it('discloses truncated when the probe confirms a further match', async () => {
      const probed = Array.from({ length: 4 }, (_, i) => ({ ...minimalPlace, place_id: 1000 + i }));
      mockSearch.mockResolvedValue(probed);
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapSearchPlaces.errors });
      const input = openstreetmapSearchPlaces.input.parse({ query: 'coffee shops', limit: 3 });
      const result = await openstreetmapSearchPlaces.handler(input, ctx);

      const enrichment = getEnrichment(ctx);
      expect(enrichment.truncated).toBe(true);
      expect(enrichment.shown).toBe(3);
      expect(enrichment.cap).toBe(3);
      expect(enrichment.nextExcludeIds).toHaveLength(3);
      // The probe row is a signal, never a result — the caller sees at most `limit`.
      expect(result.total).toBe(3);
      expect(result.results).toHaveLength(3);
      expect(result.results.map((r) => r.place_id)).toEqual([1000, 1001, 1002]);
    });

    it('never leaks the probe row into nextExcludeIds', async () => {
      mockSearch.mockResolvedValue([
        { ...minimalPlace, place_id: 1000, osm_type: 'node', osm_id: 11 },
        { ...minimalPlace, place_id: 1001, osm_type: 'way', osm_id: 22 },
        { ...minimalPlace, place_id: 1002, osm_type: 'relation', osm_id: 33 },
      ]);
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapSearchPlaces.errors });
      const input = openstreetmapSearchPlaces.input.parse({ query: 'coffee', limit: 2 });
      await openstreetmapSearchPlaces.handler(input, ctx);

      const enrichment = getEnrichment(ctx);
      expect(enrichment.nextExcludeIds).toEqual(['N11', 'W22']);
      expect(enrichment.nextExcludeIds).not.toContain('R33');
    });

    // Regression: the fixed below-limit case from v0.2.9 must keep behaving.
    it('omits truncated when the probe comes back short of the limit', async () => {
      mockSearch.mockResolvedValue([minimalPlace, { ...minimalPlace, place_id: 1001 }]);
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapSearchPlaces.errors });
      const input = openstreetmapSearchPlaces.input.parse({ query: 'coffee shops', limit: 5 });
      await openstreetmapSearchPlaces.handler(input, ctx);
      expect(getEnrichment(ctx).truncated).toBeUndefined();
    });

    /**
     * The probe at the tool's own 40-result ceiling asks Nominatim for 41. Measured
     * live against the public instance on two queries (`q=pharmacy`, `q=school`): both
     * answer 41 rows in full, so the probe is never silently clipped into a false
     * negative at any `limit` this tool accepts. How many rows a request *above* 41
     * yields is query-dependent rather than a fixed clip, and nothing here depends on
     * it — the documented 40 maximum is not enforced as a hard clip either.
     */
    it('probes past the 40-result input ceiling without clipping', async () => {
      const probed = Array.from({ length: 41 }, (_, i) => ({
        ...minimalPlace,
        place_id: 2000 + i,
      }));
      mockSearch.mockResolvedValue(probed);
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapSearchPlaces.errors });
      const input = openstreetmapSearchPlaces.input.parse({ query: 'coffee shops', limit: 40 });
      const result = await openstreetmapSearchPlaces.handler(input, ctx);

      expect(mockSearch.mock.calls[0]![0].limit).toBe(41);
      expect(result.total).toBe(40);
      expect(getEnrichment(ctx).truncated).toBe(true);
    });

    it('reports the truncation contract in the field descriptions', () => {
      const truncated = openstreetmapSearchPlaces.enrichment!.truncated.description!;
      expect(truncated).toMatch(/probe|confirm/i);
      // The old contract — a full page inferred as truncation — must not survive.
      expect(truncated).not.toContain('Nominatim may have more');
      // Absent truncation is not a claim that the set is exhausted.
      expect(truncated).toMatch(/relevance cutoff/i);

      const nextExcludeIds = openstreetmapSearchPlaces.enrichment!.nextExcludeIds.description!;
      expect(nextExcludeIds).not.toContain('Present only when truncated is true');
      // #115: offered on every page that returned results, not only on a full one.
      expect(nextExcludeIds).toMatch(/every page that returned results/i);
    });

    /**
     * #115: a page below `limit` is not the end of the set — Nominatim stops at its own
     * relevance cutoff — so no paging field may describe a short or full page as the
     * boundary of what paging can reach.
     */
    it('describes no page as complete by its size', () => {
      const descriptions = [
        openstreetmapSearchPlaces.input.shape.limit.description,
        openstreetmapSearchPlaces.input.shape.exclude_place_ids.description,
        ...(['truncated', 'nextExcludeIds', 'notice'] as const).map(
          (key) => openstreetmapSearchPlaces.enrichment![key].description,
        ),
      ];
      expect(descriptions).toHaveLength(5);
      for (const description of descriptions) {
        expect(description).toBeTruthy();
        expect(description).not.toMatch(/full page|filled the requested limit|below the limit/i);
      }
    });

    /**
     * Regression for #39: `notice` was documented as an empty-page field, but
     * `ctx.enrich.truncated()` writes its cap message into that same key, so a full
     * page of results arrives carrying a notice. An agent trusting the description
     * read a first-page cap notice as "the paging walk is exhausted" and abandoned
     * the walk one page in.
     */
    it('carries the cap notice alongside results, as the field description states', async () => {
      // Four rows for a limit of three: the #15 probe row confirms the cap is real.
      const capped = Array.from({ length: 4 }, (_, i) => ({ ...minimalPlace, place_id: 1000 + i }));
      mockSearch.mockResolvedValue(capped);
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapSearchPlaces.errors });
      const input = openstreetmapSearchPlaces.input.parse({ query: 'coffee shops', limit: 3 });
      const result = await openstreetmapSearchPlaces.handler(input, ctx);

      expect(result.total).toBe(3);
      expect(getEnrichment(ctx).notice).toContain('capped at 3');

      // The description has to name the cap case too — the presence of `notice`
      // cannot be read as "the walk ended".
      const description = openstreetmapSearchPlaces.enrichment!.notice.description;
      expect(description).toContain('capped');
      expect(description).toContain('exhausted');
    });

    /**
     * Regression for #55: the notice carried the framework's default cap text
     * ("Raise the cap or narrow with filters"), and neither remedy reaches the rest
     * of the result set — `limit` stops at Nominatim's 40-result ceiling, and
     * narrowing returns a different set rather than the remainder of this one.
     */
    it('names the exclude_place_ids walk and the 40-result ceiling in the cap notice', async () => {
      const capped = Array.from({ length: 4 }, (_, i) => ({ ...minimalPlace, place_id: 1000 + i }));
      mockSearch.mockResolvedValue(capped);
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapSearchPlaces.errors });
      const input = openstreetmapSearchPlaces.input.parse({ query: 'coffee shops', limit: 3 });
      await openstreetmapSearchPlaces.handler(input, ctx);

      const notice = getEnrichment(ctx).notice as string;
      expect(notice).toContain('nextExcludeIds');
      expect(notice).toContain('exclude_place_ids');
      expect(notice).toContain('40');
      // The remedies the framework default names are the two that cannot reach the
      // rest of the set.
      expect(notice).not.toContain('Raise the cap or narrow with filters');
    });
  });

  /**
   * #105: `limit: 41` lost the whole call to a schema error. A limit above Nominatim's
   * 40-result ceiling is clamped to 40 now, the probe still asks for 41, and the clamp
   * writes its own limitNotice beside the truncation notice.
   */
  describe('limit clamp (#105)', () => {
    const CLAMP = "Requested limit 41 exceeds this tool's maximum of 40, so 40 was applied.";
    const rows = (n: number, from = 0) =>
      Array.from({ length: n }, (_, i) => ({
        ...minimalPlace,
        place_id: 5000 + from + i,
        osm_type: 'node' as const,
        osm_id: 100 + from + i,
      }));

    it('probes for 41, serves 40 with cap 40, and keeps the exclude_place_ids walk guidance', async () => {
      mockSearch.mockResolvedValue(rows(41));
      const result = await runToolContract(openstreetmapSearchPlaces, {
        query: 'pharmacy',
        limit: 41,
      });

      expect(mockSearch.mock.calls[0]![0].limit).toBe(41);
      const structured = result.structuredContent as {
        total: number;
        cap: number;
        shown: number;
        truncated: boolean;
        notice: string;
        limitNotice: string;
        nextExcludeIds: string[];
      };
      expect(structured.total).toBe(40);
      expect(structured).toMatchObject({ truncated: true, shown: 40, cap: 40, limitNotice: CLAMP });
      expect(structured.notice).toBe(
        "Page capped at 40, and a probe for one further result confirmed another match at this query's relevance cutoff. Pass this response's nextExcludeIds back as exclude_place_ids on the next call to reach the next-best matches; the walk ends when a page returns zero results. Raising limit does not reach them and cannot exceed 40 — that is Nominatim's own ceiling, not a setting here.",
      );
      expect(structured.nextExcludeIds).toHaveLength(40);
      const text = contentText(result.content);
      expect(markdownText(text)).toContain(`Limit Clamped: ${CLAMP}`);
      expect(text).toContain('**Result Cap:** 40');
      expect(text.split(CLAMP)).toHaveLength(2);
      expect(text.split(structured.notice)).toHaveLength(2);
    });

    it('continues the walk on the next page with the applied limit', async () => {
      mockSearch.mockResolvedValueOnce(rows(41));
      const first = await runToolContract(openstreetmapSearchPlaces, {
        query: 'pharmacy',
        limit: 41,
      });
      const excludes = (first.structuredContent as { nextExcludeIds: string[] }).nextExcludeIds;

      mockSearch.mockResolvedValueOnce(rows(12, 40));
      const second = await runToolContract(openstreetmapSearchPlaces, {
        query: 'pharmacy',
        limit: 41,
        exclude_place_ids: excludes,
      });

      expect(mockSearch.mock.calls[1]![0]).toMatchObject({ limit: 41, excludePlaceIds: excludes });
      const page2 = second.structuredContent as {
        results: { osm_id: number }[];
        limitNotice: string;
      };
      expect(page2.results.map((r) => r.osm_id)).toEqual(
        Array.from({ length: 12 }, (_, i) => 140 + i),
      );
      expect(page2.limitNotice).toBe(CLAMP);
      expect(second.structuredContent).not.toHaveProperty('truncated');
      // #115: a page short of the limit still carries the token — prior excludes plus
      // its own refs — since excluding them reaches matches past Nominatim's cutoff.
      const next = (second.structuredContent as { nextExcludeIds: string[] }).nextExcludeIds;
      expect(next).toEqual([...excludes, ...Array.from({ length: 12 }, (_, i) => `N${140 + i}`)]);
      expect(next).toHaveLength(52);

      // The walk then ends on an empty page: a success with the exhaustion notice and no
      // further token.
      mockSearch.mockResolvedValueOnce([]);
      const third = await runToolContract(openstreetmapSearchPlaces, {
        query: 'pharmacy',
        limit: 41,
        exclude_place_ids: next,
      });
      expect(mockSearch.mock.calls[2]![0]).toMatchObject({ excludePlaceIds: next });
      expect(third.isError).not.toBe(true);
      expect(third.structuredContent).toMatchObject({ total: 0, results: [] });
      expect((third.structuredContent as { notice: string }).notice).toContain(
        'No matches remain for "pharmacy" once the 52 excluded IDs are dropped.',
      );
      expect(third.structuredContent).not.toHaveProperty('nextExcludeIds');
    });

    it('keeps the exhausted-walk notice and the clamp on separate keys', async () => {
      mockSearch.mockResolvedValue([]);
      const result = await runToolContract(openstreetmapSearchPlaces, {
        query: 'pharmacy',
        limit: 41,
        exclude_place_ids: ['N1'],
      });
      const structured = result.structuredContent as { notice: string; limitNotice: string };
      expect(structured.notice).toContain('paging is complete');
      expect(structured.limitNotice).toBe(CLAMP);
    });

    it('accepts the numeric string "600" and clamps it to 40', async () => {
      mockSearch.mockResolvedValue(rows(3));
      const result = await runToolContract(openstreetmapSearchPlaces, {
        query: 'pharmacy',
        limit: '600',
      } as never);
      expect(result.isError).not.toBe(true);
      expect(mockSearch.mock.calls[0]![0].limit).toBe(41);
      expect(result.structuredContent).toMatchObject({
        limitNotice: "Requested limit 600 exceeds this tool's maximum of 40, so 40 was applied.",
      });
    });

    /** The schema sets no ceiling above the clamp; tool-surface.test.ts pins its maximum. */
    it('writes no limitNotice at 40', async () => {
      mockSearch.mockResolvedValue(rows(3));
      const result = await runToolContract(openstreetmapSearchPlaces, {
        query: 'pharmacy',
        limit: 40,
      });
      expect(result.structuredContent).not.toHaveProperty('limitNotice');
      expect(contentText(result.content)).not.toContain('Limit Clamped');
    });
  });

  describe('exclude_place_ids paging (#24)', () => {
    it('forwards exclude_place_ids to the service as excludePlaceIds', async () => {
      mockSearch.mockResolvedValue([minimalPlace]);
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapSearchPlaces.errors });
      const input = openstreetmapSearchPlaces.input.parse({
        query: 'coffee',
        exclude_place_ids: ['111', '222'],
      });
      await openstreetmapSearchPlaces.handler(input, ctx);
      expect(mockSearch).toHaveBeenCalledWith(
        expect.objectContaining({ excludePlaceIds: ['111', '222'] }),
        expect.anything(),
      );
    });

    it('omits excludePlaceIds when an empty array is supplied (form-client blank)', async () => {
      mockSearch.mockResolvedValue([minimalPlace]);
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapSearchPlaces.errors });
      const input = openstreetmapSearchPlaces.input.parse({
        query: 'coffee',
        exclude_place_ids: [],
      });
      await openstreetmapSearchPlaces.handler(input, ctx);
      expect(mockSearch).toHaveBeenCalledWith(
        expect.not.objectContaining({ excludePlaceIds: expect.anything() }),
        expect.anything(),
      );
    });

    it('accumulates nextExcludeIds as stable OSM refs, preferring them over place_id (#25)', async () => {
      mockSearch.mockResolvedValue([
        { ...minimalPlace, place_id: 1000, osm_type: 'node', osm_id: 13872184444 },
        { ...minimalPlace, place_id: 1001, osm_type: 'relation', osm_id: 12345 },
        // Probe row (#15): confirms the page was capped; never returned to the caller.
        { ...minimalPlace, place_id: 1002, osm_type: 'way', osm_id: 999 },
      ]);
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapSearchPlaces.errors });
      const input = openstreetmapSearchPlaces.input.parse({
        query: 'coffee',
        limit: 2,
        exclude_place_ids: ['999'],
      });
      await openstreetmapSearchPlaces.handler(input, ctx);

      const enrichment = getEnrichment(ctx);
      expect(enrichment.truncated).toBe(true);
      // Prior excludes carry through verbatim; this page emits N.../R... refs, not place_ids.
      expect(enrichment.nextExcludeIds).toEqual(['999', 'N13872184444', 'R12345']);
    });

    it('falls back to place_id in nextExcludeIds when a result lacks osm_type/osm_id (#25)', async () => {
      mockSearch.mockResolvedValue([
        { ...minimalPlace, place_id: 1000 },
        { ...minimalPlace, place_id: 1001 },
        { ...minimalPlace, place_id: 1002 },
      ]);
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapSearchPlaces.errors });
      const input = openstreetmapSearchPlaces.input.parse({ query: 'coffee', limit: 2 });
      await openstreetmapSearchPlaces.handler(input, ctx);

      const enrichment = getEnrichment(ctx);
      expect(enrichment.nextExcludeIds).toEqual(['1000', '1001']);
    });

    it('selects ref-or-place_id per result in nextExcludeIds (#25)', async () => {
      mockSearch.mockResolvedValue([
        { ...minimalPlace, place_id: 1000, osm_type: 'way', osm_id: 555 },
        { ...minimalPlace, place_id: 1001 },
        { ...minimalPlace, place_id: 1002 },
      ]);
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapSearchPlaces.errors });
      const input = openstreetmapSearchPlaces.input.parse({ query: 'coffee', limit: 2 });
      await openstreetmapSearchPlaces.handler(input, ctx);

      const enrichment = getEnrichment(ctx);
      // First result has an OSM ref (W555); the second falls back to its place_id.
      expect(enrichment.nextExcludeIds).toEqual(['W555', '1001']);
    });

    it('enrichmentTrailer.nextExcludeIds.render carries a self-identifying label (#25)', () => {
      const render = openstreetmapSearchPlaces.enrichmentTrailer!.nextExcludeIds!.render!;
      const rendered = render(['N13872184444', 'W8544921317']);
      expect(rendered).toBe('**Next Exclude IDs:** N13872184444, W8544921317');
    });

    /**
     * #115: Nominatim stops at its own relevance cutoff, which can fall well short of
     * `limit` while further matches stay reachable — live, `q=pharmacy` at limit 40
     * answers 10, and excluding those 10 answers 40 more. A short page therefore offers
     * the paging token on both surfaces, and stays untruncated with no notice.
     */
    it('offers nextExcludeIds on a page below the requested limit, without truncated', async () => {
      mockSearch.mockResolvedValue([
        { ...minimalPlace, place_id: 1000, osm_type: 'node', osm_id: 11 },
        { ...minimalPlace, place_id: 1001 },
      ]);
      const result = await runToolContract(openstreetmapSearchPlaces, {
        query: 'coffee',
        limit: 5,
        exclude_place_ids: ['w7'],
      });

      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured.total).toBe(2);
      expect(structured.nextExcludeIds).toEqual(['W7', 'N11', '1001']);
      for (const key of ['truncated', 'shown', 'cap', 'notice']) {
        expect(structured).not.toHaveProperty(key);
      }
      expect(contentText(result.content)).toContain('**Next Exclude IDs:** W7, N11, 1001');
    });

    it('trims, drops blank entries and uppercases the ref prefix before forwarding', async () => {
      mockSearch.mockResolvedValue([minimalPlace]);
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapSearchPlaces.errors });
      const input = openstreetmapSearchPlaces.input.parse({
        query: 'coffee',
        exclude_place_ids: [' n123 ', '', 'w456', '789'],
      });
      await openstreetmapSearchPlaces.handler(input, ctx);
      expect(mockSearch.mock.calls[0]![0].excludePlaceIds).toEqual(['N123', 'W456', '789']);
    });

    /**
     * A form-based client submits the whole schema shape, so an untouched repeated field
     * arrives as one empty string. That was a silent no-op before the token pattern
     * landed and must stay accepted rather than newly rejected.
     */
    it('accepts an all-blank exclude array and forwards no exclusion at all', async () => {
      mockSearch.mockResolvedValue([minimalPlace]);
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapSearchPlaces.errors });
      const input = openstreetmapSearchPlaces.input.parse({
        query: 'coffee',
        exclude_place_ids: ['', '   '],
      });
      await openstreetmapSearchPlaces.handler(input, ctx);
      expect(mockSearch).toHaveBeenCalledWith(
        expect.not.objectContaining({ excludePlaceIds: expect.anything() }),
        expect.anything(),
      );
    });

    // Blank entries exclude nothing, so an empty page is a first-page miss to be
    // rewritten — not the terminal state of a paging walk.
    it('treats a blank-only exclude array as a first page when nothing matches', async () => {
      mockSearch.mockResolvedValue([]);
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapSearchPlaces.errors });
      const input = openstreetmapSearchPlaces.input.parse({
        query: 'xyzzy_nowhere_place',
        exclude_place_ids: [''],
      });
      await expect(openstreetmapSearchPlaces.handler(input, ctx)).rejects.toMatchObject({
        data: { reason: 'no_results' },
      });
    });
  });

  /**
   * `layer` was a bare `z.string()` before the documented set became a published
   * `pattern`, so an empty value parsed and the handler dropped it. Nominatim itself
   * accepts any casing of a documented layer name, so neither form may be newly refused.
   */
  describe('layer normalization', () => {
    const searchParams = () => mockSearch.mock.calls[0]![0];

    it('accepts an empty layer and forwards none', async () => {
      mockSearch.mockResolvedValue([minimalPlace]);
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapSearchPlaces.errors });
      const input = openstreetmapSearchPlaces.input.parse({ query: 'Seattle', layer: '' });
      await openstreetmapSearchPlaces.handler(input, ctx);
      expect(searchParams().layer).toBeUndefined();
    });

    it('accepts an uppercase layer and forwards it as given', async () => {
      mockSearch.mockResolvedValue([minimalPlace]);
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapSearchPlaces.errors });
      const input = openstreetmapSearchPlaces.input.parse({ query: 'Seattle', layer: 'ADDRESS' });
      await openstreetmapSearchPlaces.handler(input, ctx);
      expect(searchParams().layer).toBe('ADDRESS');
    });

    it('accepts a mixed-case list and forwards the spacing as given', async () => {
      mockSearch.mockResolvedValue([minimalPlace]);
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapSearchPlaces.errors });
      const input = openstreetmapSearchPlaces.input.parse({
        query: 'Seattle',
        layer: 'Address, poi',
      });
      await openstreetmapSearchPlaces.handler(input, ctx);
      expect(searchParams().layer).toBe('Address, poi');
    });
  });

  /**
   * #66: `countrycodes` was a bare `z.string()`, so the alpha-2 constraint reached the
   * caller as prose only. The pattern must not newly refuse a spelling the endpoint
   * honors, and the blank a form client submits stays a no-op rather than a rejection.
   */
  describe('countrycodes normalization (#66)', () => {
    const searchParams = () => mockSearch.mock.calls[0]![0];

    it('accepts an empty countrycodes and forwards none', async () => {
      mockSearch.mockResolvedValue([minimalPlace]);
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapSearchPlaces.errors });
      const input = openstreetmapSearchPlaces.input.parse({ query: 'Paris', countrycodes: '' });
      await openstreetmapSearchPlaces.handler(input, ctx);
      expect(searchParams().countrycodes).toBeUndefined();
    });

    it.each(['us,ca', 'US', 'us, ca'])('forwards %j as given', async (countrycodes) => {
      mockSearch.mockReset().mockResolvedValue([minimalPlace]);
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapSearchPlaces.errors });
      const input = openstreetmapSearchPlaces.input.parse({ query: 'Paris', countrycodes });
      await openstreetmapSearchPlaces.handler(input, ctx);
      expect(searchParams().countrycodes).toBe(countrycodes);
    });

    /**
     * A well-formed code for a country that does not exist is Nominatim's to answer:
     * it returns HTTP 200 with an empty array, which is the existing no_results path
     * and stays distinct from the malformed case the pattern now refuses.
     */
    it('forwards a well-formed non-existent code and reports no_results', async () => {
      mockSearch.mockResolvedValue([]);
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapSearchPlaces.errors });
      const input = openstreetmapSearchPlaces.input.parse({ query: 'Paris', countrycodes: 'xx' });
      const err = (await captureThrown(
        openstreetmapSearchPlaces.handler(input, ctx),
      )) as ContractError;
      expect(searchParams().countrycodes).toBe('xx');
      expect(err.data.reason).toBe('no_results');
      // #116: the miss names the filter that emptied it, and the hint rides the throw.
      expect(err.message).toBe('No places found for "Paris" with countrycodes=xx');
      expect(err.data.recovery?.hint).toBe(filteredHint(FILTERED_HINT_COUNTRYCODES));
    });
  });

  describe('exhausted paging (#35)', () => {
    it('returns success with an exhaustion notice when the walk runs dry', async () => {
      mockSearch.mockResolvedValue([]);
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapSearchPlaces.errors });
      const input = openstreetmapSearchPlaces.input.parse({
        query: 'Beinecke Library, New Haven',
        limit: 1,
        exclude_place_ids: ['W114134159'],
      });
      const result = await openstreetmapSearchPlaces.handler(input, ctx);

      expect(result.total).toBe(0);
      expect(result.results).toEqual([]);
      expect(result.attribution).toContain('OpenStreetMap');

      const enrichment = getEnrichment(ctx);
      expect(enrichment.effectiveQuery).toBe('Beinecke Library, New Haven');
      expect(enrichment.notice).toContain('paging is complete');
      expect(enrichment.notice).toContain('the 1 excluded ID is dropped');
      // The terminal page is not a truncated page — no further token to walk with.
      expect(enrichment.truncated).toBeUndefined();
      expect(enrichment.nextExcludeIds).toBeUndefined();
    });

    it('does not repeat the query-rewrite guidance reserved for a first-page miss', async () => {
      mockSearch.mockResolvedValue([]);
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapSearchPlaces.errors });
      const input = openstreetmapSearchPlaces.input.parse({
        query: 'Beinecke Library, New Haven',
        exclude_place_ids: ['W114134159'],
      });
      await openstreetmapSearchPlaces.handler(input, ctx);

      const notice = getEnrichment(ctx).notice as string;
      const noResultsHint = openstreetmapSearchPlaces.errors!.find(
        (e) => e.reason === 'no_results',
      )!.recovery;
      expect(notice).not.toContain('intermediate qualifier');
      expect(notice).not.toBe(noResultsHint);
    });

    /**
     * exclude_place_ids is a general drop list, not only the token this tool hands back, so the
     * server cannot tell a finished walk from a query that never matched anything outside the
     * excluded IDs. The notice states what it knows: nothing remains once they are dropped, and
     * the walk is over if they came from this query's earlier pages.
     */
    it.each([
      [
        'one excluded ID',
        ['W114134159'],
        'No matches remain for "Beinecke Library, New Haven" once the 1 excluded ID is dropped. If it came from earlier pages of this query, paging is complete: stop rather than rewriting the query.',
      ],
      [
        'several excluded IDs',
        ['W114134159', 'n1'],
        'No matches remain for "Beinecke Library, New Haven" once the 2 excluded IDs are dropped. If they came from earlier pages of this query, paging is complete: stop rather than rewriting the query.',
      ],
      // A blank entry excludes nothing, so it is not counted.
      [
        'one excluded ID beside a blank entry',
        ['R146656', '  '],
        'No matches remain for "Beinecke Library, New Haven" once the 1 excluded ID is dropped. If it came from earlier pages of this query, paging is complete: stop rather than rewriting the query.',
      ],
    ])('words the exhausted-walk notice for %s', async (_label, excludes, notice) => {
      mockSearch.mockResolvedValue([]);
      const result = await runToolContract(openstreetmapSearchPlaces, {
        query: 'Beinecke Library, New Haven',
        exclude_place_ids: excludes,
      });
      expect(result.isError).not.toBe(true);
      expect((result.structuredContent as { notice?: string }).notice).toBe(notice);
      expect(quotedNotice(contentText(result.content))).toBe(notice);
    });

    it('does not call a query correct when the excluded IDs never came from it', async () => {
      mockSearch.mockResolvedValue([]);
      const result = await runToolContract(openstreetmapSearchPlaces, {
        query: 'zqxw qzv',
        exclude_place_ids: ['N1'],
      });
      const notice = (result.structuredContent as { notice: string }).notice;
      expect(notice).not.toContain('The query is correct');
      expect(notice).not.toContain('already retrieved');
      expect(notice).toContain('If it came from earlier pages of this query, paging is complete');
    });

    // #128: the notice quotes the caller's query, which the framework's default quote leaves live.
    it('renders the query in the notice literally, reading back as structuredContent holds it', async () => {
      mockSearch.mockResolvedValue([]);
      const result = await runToolContract(openstreetmapSearchPlaces, {
        query: '*a* AT&amp;T <b>c</b>',
        exclude_place_ids: ['N1'],
      });
      const notice = (result.structuredContent as { notice: string }).notice;
      expect(quotedNotice(contentText(result.content))).toBe(notice);
      expect(notice).toBe(
        'No matches remain for "*a* AT&amp;T <b>c</b>" once the 1 excluded ID is dropped. If it came from earlier pages of this query, paging is complete: stop rather than rewriting the query.',
      );
    });

    it('still throws no_results when an empty exclude_place_ids array is supplied', async () => {
      mockSearch.mockResolvedValue([]);
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapSearchPlaces.errors });
      const input = openstreetmapSearchPlaces.input.parse({
        query: 'xyzzy_nowhere_place',
        exclude_place_ids: [],
      });
      await expect(openstreetmapSearchPlaces.handler(input, ctx)).rejects.toMatchObject({
        data: { reason: 'no_results' },
      });
    });
  });

  /**
   * Regression for #52: tag-based selection is Overpass-only, and nothing in a
   * Nominatim response said so. A caller asking for a tagged feature got a
   * well-formed result carrying no tag and no way to learn why.
   */
  describe('tag-selection caveat (#52)', () => {
    /**
     * The signal has to reach the caller who already chose wrong, and that caller has no
     * reason to have set `extratags` — it defaults to false. Gating emission on it here
     * would deliver the caveat only to callers who already knew to ask for the tag map,
     * the inverse of the population that needs it.
     */
    it('reaches structuredContent and content[] with extratags omitted', async () => {
      mockSearch.mockResolvedValue([richPlace]);
      const result = await runToolContract(openstreetmapSearchPlaces, {
        query: 'Space Needle Seattle',
      });

      const structured = result.structuredContent as { tagSelectionCaveat?: string };
      expect(structured.tagSelectionCaveat).toContain('Overpass-only');
      expect(structured.tagSelectionCaveat).toContain('openstreetmap_query_bbox');
      expect(contentText(result.content)).toContain(structured.tagSelectionCaveat!);
    });

    it('reaches structuredContent and content[] when extratags was requested', async () => {
      mockSearch.mockResolvedValue([richPlace]);
      const result = await runToolContract(openstreetmapSearchPlaces, {
        query: 'Space Needle Seattle',
        extratags: true,
      });

      const structured = result.structuredContent as { tagSelectionCaveat?: string };
      expect(structured.tagSelectionCaveat).toContain('Overpass-only');
      expect(contentText(result.content)).toContain(structured.tagSelectionCaveat!);
    });

    it('fires on the exhausted-walk path, where the result set is empty', async () => {
      mockSearch.mockResolvedValue([]);
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapSearchPlaces.errors });
      const input = openstreetmapSearchPlaces.input.parse({
        query: 'Beinecke Library, New Haven',
        exclude_place_ids: ['W114134159'],
      });
      await openstreetmapSearchPlaces.handler(input, ctx);

      expect(getEnrichment(ctx).tagSelectionCaveat).toContain('Overpass-only');
    });

    /**
     * The reason the caveat has its own enrichment field. `ctx.enrich.notice()` and
     * `ctx.enrich.truncated({ guidance })` both write the single `notice` key, so
     * routing the caveat through it would drop one of the two messages on a page that
     * is both truncated and tag-relevant, depending on call order.
     */
    it('survives alongside the paging guidance on a truncated page, both intact', async () => {
      const capped = Array.from({ length: 3 }, (_, i) => ({
        ...richPlace,
        place_id: 2000 + i,
        osm_id: 500 + i,
      }));
      mockSearch.mockResolvedValue(capped);
      const result = await runToolContract(openstreetmapSearchPlaces, {
        query: 'trailhead',
        limit: 2,
        extratags: true,
      });

      const structured = result.structuredContent as {
        notice?: string;
        tagSelectionCaveat?: string;
        truncated?: boolean;
      };
      expect(structured.truncated).toBe(true);
      expect(structured.notice).toContain('exclude_place_ids');
      expect(structured.tagSelectionCaveat).toContain('Overpass-only');

      const text = contentText(result.content);
      expect(text).toContain(structured.notice!);
      expect(text).toContain(structured.tagSelectionCaveat!);
    });
  });

  /**
   * Regression for #63: the three Overpass tools label every trailer field, so their
   * `content[]` reads as prose headings. This tool labeled only `nextExcludeIds`, so
   * everything else fell back to the raw camelCase key and rendered as a struct dump.
   * `structuredContent` was correct throughout — this is the rendering only.
   */
  describe('enrichment trailer labels (#63)', () => {
    it('renders human headings for every field on a truncated, tag-relevant page', async () => {
      mockSearch.mockResolvedValue(
        Array.from({ length: 3 }, (_, i) => ({
          ...richPlace,
          place_id: 2000 + i,
          osm_id: 500 + i,
        })),
      );
      const result = await runToolContract(openstreetmapSearchPlaces, {
        query: 'trailhead',
        limit: 2,
        extratags: true,
      });
      const text = contentText(result.content);

      expect(text).toContain('**Effective Query:**');
      expect(text).toContain('**Results Truncated:**');
      expect(text).toContain('**Results Shown:**');
      expect(text).toContain('**Result Cap:**');
      expect(text).toContain('**Tag Selection Caveat:**');
      expect(text).toContain('**Next Exclude IDs:**');

      for (const key of [
        '**effectiveQuery:**',
        '**truncated:**',
        '**shown:**',
        '**cap:**',
        '**tagSelectionCaveat:**',
        '**nextExcludeIds:**',
      ]) {
        expect(text).not.toContain(key);
      }
    });

    it('leaves structuredContent byte-identical to the unlabeled values', async () => {
      mockSearch.mockResolvedValue(
        Array.from({ length: 3 }, (_, i) => ({
          ...richPlace,
          place_id: 2000 + i,
          osm_id: 500 + i,
        })),
      );
      const result = await runToolContract(openstreetmapSearchPlaces, {
        query: 'trailhead',
        limit: 2,
        extratags: true,
      });
      const structured = result.structuredContent as Record<string, unknown>;
      const text = contentText(result.content);

      // The label changes the heading, never the value behind it.
      expect(structured.effectiveQuery).toBe('trailhead');
      expect(structured.truncated).toBe(true);
      expect(structured.cap).toBe(2);
      expect(structured.tagSelectionCaveat).toContain('Overpass-only');
      expect(markdownText(text)).toContain(
        `Effective Query: ${structured.effectiveQuery as string}`,
      );
      expect(text).toContain(`**Results Shown:** ${structured.shown as number}`);
      expect(text).toContain(`**Result Cap:** ${structured.cap as number}`);
      expect(text).toContain(
        `**Next Exclude IDs:** ${(structured.nextExcludeIds as string[]).join(', ')}`,
      );
    });

    // The truncation guidance is a notice too: it renders as a blockquote, never a labeled field.
    it('keeps notice rendering as a blockquote, not a labeled field', async () => {
      mockSearch.mockResolvedValue(
        Array.from({ length: 3 }, (_, i) => ({
          ...richPlace,
          place_id: 2000 + i,
          osm_id: 500 + i,
        })),
      );
      const result = await runToolContract(openstreetmapSearchPlaces, {
        query: 'trailhead',
        limit: 2,
      });
      const text = contentText(result.content);
      const notice = (result.structuredContent as { notice?: string }).notice!;
      expect(text).toContain(`> ${notice}`);
      expect(text).not.toContain('**notice:**');
    });

    /**
     * The exhausted-walk notice is followed by the tag-selection caveat, so the quote must close
     * before it or lazy continuation folds the caveat into the notice.
     */
    it('renders a notice with no Markdown-active character as written, closing the quote', async () => {
      mockSearch.mockResolvedValue([]);
      const result = await runToolContract(openstreetmapSearchPlaces, {
        query: 'Seattle',
        exclude_place_ids: ['N1'],
      });
      const notice = (result.structuredContent as { notice: string }).notice;
      expect(contentText(result.content)).toContain(`\n> ${notice}\n\n**Tag Selection Caveat:** `);
    });
  });

  /**
   * #62: `countrycodes` cannot constrain a search to a city, watershed, or study-area
   * rectangle, and adding locality words to the free-form query is fuzzier than
   * Nominatim's own geographic bias. A bbox discovered with openstreetmap_query_bbox
   * had no way to reach the geocoding step.
   */
  describe('viewbox locality bias (#62)', () => {
    /** Boston-area box: the case that disambiguates Cambridge MA from Cambridge UK. */
    const boston = { west: -71.2, south: 42.3, east: -70.9, north: 42.45 };

    const searchParams = () => mockSearch.mock.calls[0]![0];

    it('forwards the viewbox as Nominatim west,north,east,south', async () => {
      mockSearch.mockResolvedValue([minimalPlace]);
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapSearchPlaces.errors });
      const input = openstreetmapSearchPlaces.input.parse({
        query: 'Cambridge',
        viewbox: boston,
      });
      await openstreetmapSearchPlaces.handler(input, ctx);
      expect(searchParams().viewbox).toBe('-71.2,42.45,-70.9,42.3');
    });

    it('omits bounded when it is absent or false — viewbox biases ranking only', async () => {
      for (const raw of [
        { query: 'Cambridge', viewbox: boston },
        { query: 'Cambridge', viewbox: boston, bounded: false },
      ]) {
        mockSearch.mockReset().mockResolvedValue([minimalPlace]);
        const ctx = createMockContext({
          tenantId: 'test',
          errors: openstreetmapSearchPlaces.errors,
        });
        await openstreetmapSearchPlaces.handler(openstreetmapSearchPlaces.input.parse(raw), ctx);
        expect(searchParams().viewbox).toBeDefined();
        expect(searchParams().bounded).toBeFalsy();
      }
    });

    it('forwards bounded alongside the viewbox as a hard restriction', async () => {
      mockSearch.mockResolvedValue([minimalPlace]);
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapSearchPlaces.errors });
      const input = openstreetmapSearchPlaces.input.parse({
        query: 'Cambridge',
        viewbox: boston,
        bounded: true,
      });
      await openstreetmapSearchPlaces.handler(input, ctx);
      expect(searchParams().bounded).toBe(true);
      expect(searchParams().viewbox).toBe('-71.2,42.45,-70.9,42.3');
    });

    it('sends no viewbox or bounded when neither was supplied', async () => {
      mockSearch.mockResolvedValue([minimalPlace]);
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapSearchPlaces.errors });
      await openstreetmapSearchPlaces.handler(
        openstreetmapSearchPlaces.input.parse({ query: 'Cambridge' }),
        ctx,
      );
      expect(searchParams().viewbox).toBeUndefined();
      expect(searchParams().bounded).toBeUndefined();
    });

    it('rejects bounded: true with no viewbox rather than ignoring it', async () => {
      const err = await wireError(
        openstreetmapSearchPlaces,
        { query: 'Cambridge', bounded: true },
        { tenantId: 'test' },
      );
      expect(err.data.reason).toBe('bounded_without_viewbox');
      expect(err.data.recovery?.hint).toContain('viewbox');
      expect(mockSearch).not.toHaveBeenCalled();
    });

    it('accepts bounded: false with no viewbox — nothing to restrict, nothing to reject', async () => {
      mockSearch.mockResolvedValue([minimalPlace]);
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapSearchPlaces.errors });
      const input = openstreetmapSearchPlaces.input.parse({ query: 'Cambridge', bounded: false });
      await expect(openstreetmapSearchPlaces.handler(input, ctx)).resolves.toBeDefined();
    });

    /**
     * Not openstreetmap_query_bbox's antimeridian allowance. Verified live: Nominatim
     * reads the two longitudes as an unordered min/max pair, so `viewbox=170,10,-170,-10`
     * searches the ~340°-wide box between them — the opposite of the intended sliver —
     * and reports no error.
     */
    it.each([
      [
        'inverted longitude (antimeridian-shaped)',
        { west: 170, south: -10, east: -170, north: 10 },
      ],
      ['inverted latitude', { west: -71.2, south: 42.45, east: -70.9, north: 42.3 }],
      ['degenerate longitude', { west: -71.2, south: 42.3, east: -71.2, north: 42.45 }],
      ['degenerate latitude', { west: -71.2, south: 42.3, east: -70.9, north: 42.3 }],
    ])('rejects a %s viewbox before any request is sent', async (_label, viewbox) => {
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapSearchPlaces.errors });
      const input = openstreetmapSearchPlaces.input.parse({ query: 'Cambridge', viewbox });
      const err = (await captureThrown(
        openstreetmapSearchPlaces.handler(input, ctx),
      )) as ContractError;
      expect(err.data.reason).toBe('invalid_viewbox');
      expect(mockSearch).not.toHaveBeenCalled();
    });

    it('names the antimeridian divergence from openstreetmap_query_bbox in the message', async () => {
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapSearchPlaces.errors });
      const input = openstreetmapSearchPlaces.input.parse({
        query: 'Cambridge',
        viewbox: { west: 170, south: -10, east: -170, north: 10 },
      });
      const err = (await captureThrown(
        openstreetmapSearchPlaces.handler(input, ctx),
      )) as ContractError;
      expect(err.message).toMatch(/antimeridian/i);
      expect(err.message).toContain('openstreetmap_query_bbox');
    });

    it('echoes the effective viewbox and restriction mode on both surfaces', async () => {
      mockSearch.mockResolvedValue([richPlace]);
      const result = await runToolContract(openstreetmapSearchPlaces, {
        query: 'Cambridge',
        viewbox: boston,
        bounded: true,
      });

      const structured = result.structuredContent as {
        effectiveViewbox?: typeof boston;
        boundedApplied?: boolean;
      };
      expect(structured.effectiveViewbox).toEqual(boston);
      expect(structured.boundedApplied).toBe(true);

      const text = contentText(result.content);
      expect(text).toContain(
        '**Effective Viewbox:** west -71.2, south 42.3, east -70.9, north 42.45',
      );
      expect(text).toContain('**Viewbox Restricted:** true');
      expect(text).not.toContain('**effectiveViewbox:**');
      expect(text).not.toContain('**boundedApplied:**');
    });

    it('reports boundedApplied false when the viewbox only biased ranking', async () => {
      mockSearch.mockResolvedValue([richPlace]);
      const result = await runToolContract(openstreetmapSearchPlaces, {
        query: 'Cambridge',
        viewbox: boston,
      });
      const structured = result.structuredContent as { boundedApplied?: boolean };
      expect(structured.boundedApplied).toBe(false);
      expect(contentText(result.content)).toContain('**Viewbox Restricted:** false');
    });

    it('omits both echo fields entirely when no viewbox was supplied', async () => {
      mockSearch.mockResolvedValue([richPlace]);
      const result = await runToolContract(openstreetmapSearchPlaces, { query: 'Cambridge' });
      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured.effectiveViewbox).toBeUndefined();
      expect(structured.boundedApplied).toBeUndefined();
      expect(contentText(result.content)).not.toContain('Effective Viewbox');
    });

    it('composes with countrycodes, limit, layer, featureType and exclude_place_ids', async () => {
      mockSearch.mockResolvedValue([minimalPlace]);
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapSearchPlaces.errors });
      const input = openstreetmapSearchPlaces.input.parse({
        query: 'Cambridge',
        viewbox: boston,
        bounded: true,
        countrycodes: 'us',
        limit: 3,
        layer: 'address,poi',
        featureType: 'city',
        exclude_place_ids: ['N123'],
      });
      await openstreetmapSearchPlaces.handler(input, ctx);

      expect(searchParams()).toMatchObject({
        q: 'Cambridge',
        countrycodes: 'us',
        layer: 'address,poi',
        featureType: 'city',
        excludePlaceIds: ['N123'],
        viewbox: '-71.2,42.45,-70.9,42.3',
        bounded: true,
      });
    });

    // The box scopes a structured-address search the same way it scopes a free-form one:
    // both modes reach the same Nominatim endpoint, and neither field set displaces the other.
    it('composes with the structured address mode, forwarding both', async () => {
      mockSearch.mockResolvedValue([minimalPlace]);
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapSearchPlaces.errors });
      const input = openstreetmapSearchPlaces.input.parse({
        city: 'Cambridge',
        state: 'Massachusetts',
        viewbox: boston,
        bounded: true,
      });
      const result = await openstreetmapSearchPlaces.handler(input, ctx);

      expect(searchParams()).toMatchObject({
        city: 'Cambridge',
        state: 'Massachusetts',
        viewbox: '-71.2,42.45,-70.9,42.3',
        bounded: true,
      });
      expect(searchParams().q).toBeUndefined();
      expect(result.total).toBe(1);

      const enrichment = getEnrichment(ctx);
      expect(enrichment.effectiveQuery).toBe('Cambridge, Massachusetts');
      expect(enrichment.effectiveViewbox).toEqual(boston);
      expect(enrichment.boundedApplied).toBe(true);
    });

    it('accepts a viewbox at the coordinate extremes and rejects one beyond them', () => {
      expect(() =>
        openstreetmapSearchPlaces.input.parse({
          query: 'anywhere',
          viewbox: { west: -180, south: -90, east: 180, north: 90 },
        }),
      ).not.toThrow();
      expect(() =>
        openstreetmapSearchPlaces.input.parse({
          query: 'anywhere',
          viewbox: { west: -181, south: -90, east: 180, north: 90 },
        }),
      ).toThrow();
      expect(() =>
        openstreetmapSearchPlaces.input.parse({
          query: 'anywhere',
          viewbox: { west: -180, south: -90, east: 180, north: 91 },
        }),
      ).toThrow();
    });

    it('rejects a partial viewbox rather than forwarding a half-specified box', () => {
      expect(() =>
        openstreetmapSearchPlaces.input.parse({
          query: 'Cambridge',
          viewbox: { west: -71.2, south: 42.3 },
        }),
      ).toThrow();
      expect(() =>
        openstreetmapSearchPlaces.input.parse({ query: 'Cambridge', viewbox: {} }),
      ).toThrow();
    });
  });

  describe('error paths', () => {
    it('throws conflicting_query_mode when query and structured fields are combined', async () => {
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapSearchPlaces.errors });
      const input = openstreetmapSearchPlaces.input.parse({ query: 'Seattle', city: 'Seattle' });
      await expect(openstreetmapSearchPlaces.handler(input, ctx)).rejects.toMatchObject({
        data: { reason: 'conflicting_query_mode' },
      });
    });

    it('throws missing_query_mode when neither query nor structured fields are provided', async () => {
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapSearchPlaces.errors });
      const input = openstreetmapSearchPlaces.input.parse({ limit: 5 });
      await expect(openstreetmapSearchPlaces.handler(input, ctx)).rejects.toMatchObject({
        data: { reason: 'missing_query_mode' },
      });
    });

    // Regression for #56: one reason served both mistakes, so the caller who
    // supplied neither mode was told "not both".
    it('gives each query-mode mistake its own recovery hint', async () => {
      const hintFor = async (raw: Record<string, unknown>) => {
        const err = await wireError(openstreetmapSearchPlaces, raw as never, { tenantId: 'test' });
        return err.data.recovery?.hint;
      };

      const conflicting = await hintFor({ query: 'Seattle', city: 'Seattle' });
      const missing = await hintFor({ limit: 5 });

      expect(conflicting).not.toBe(missing);
      expect(missing).not.toMatch(/not both/i);
      expect(conflicting).toMatch(/one mode only/i);
    });

    it('throws no_results when the service returns empty array', async () => {
      mockSearch.mockResolvedValue([]);
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapSearchPlaces.errors });
      const input = openstreetmapSearchPlaces.input.parse({ query: 'xyzzy_nowhere_place' });
      await expect(openstreetmapSearchPlaces.handler(input, ctx)).rejects.toMatchObject({
        data: { reason: 'no_results' },
      });
    });

    it('surfaces parent-institution recovery guidance on no_results (#18)', async () => {
      mockSearch.mockResolvedValue([]);
      const err = await wireError(
        openstreetmapSearchPlaces,
        { query: 'Beinecke Library, Yale University, New Haven' },
        { tenantId: 'test' },
      );
      expect(err.data.reason).toBe('no_results');
      expect(err.data.recovery?.hint).toContain('intermediate qualifier');
      expect(err.data.recovery?.hint).toContain('structured address fields');
    });

    it('propagates service errors', async () => {
      mockSearch.mockRejectedValue(new Error('Network error'));
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapSearchPlaces.errors });
      const input = openstreetmapSearchPlaces.input.parse({ query: 'Seattle' });
      await expect(openstreetmapSearchPlaces.handler(input, ctx)).rejects.toThrow('Network error');
    });
  });

  /**
   * #69: the no_results message was built from `input.query ?? [city, state, country]`,
   * a field list predating the six-field `effectiveQuery` the success path echoes. A
   * street-, county- or postalcode-only search therefore reported an empty quoted
   * string, and street was dropped from a street+city echo. `??` also treats an explicit
   * empty query as present, so `query: ""` beside a structured field hit the same
   * message — which `effectiveQuery`'s truthy check does not.
   */
  describe('no_results message (#69)', () => {
    /** The message as both surfaces carry it: the error envelope and the rendered text. */
    const noResultsMessage = async (raw: Record<string, unknown>) => {
      mockSearch.mockResolvedValue([]);
      const result = await runToolContract(openstreetmapSearchPlaces, raw as never);
      expect(result.isError).toBe(true);
      const { error } = result.structuredContent as {
        error?: { message?: string; data?: { reason?: string } };
      };
      expect(error?.data?.reason).toBe('no_results');
      return { structured: error?.message ?? '', text: contentText(result.content) };
    };

    it.each([
      [
        'a street-only search',
        { street: '99999 Zzzqx Nonexistent Blvd' },
        '99999 Zzzqx Nonexistent Blvd',
      ],
      ['a county-only search', { county: 'Cook County' }, 'Cook County'],
      ['a postalcode-only search', { postalcode: '90210' }, '90210'],
      [
        'a street and city search',
        { street: '1 Main St', city: 'Springfield' },
        '1 Main St, Springfield',
      ],
      [
        'an empty query beside a structured field',
        { query: '', city: 'Springfield' },
        'Springfield',
      ],
      // A blank field is never sent, so the echo leaves it out as the request does.
      [
        'a blank query beside a structured field',
        { query: '  ', city: 'Springfield' },
        'Springfield',
      ],
      [
        'a blank structured field beside others',
        { street: '  ', city: 'Nowhereville', country: 'us' },
        'Nowhereville, us',
      ],
      [
        'a blank city beside others',
        { street: '1 Main St', city: '  ', state: 'IL' },
        '1 Main St, IL',
      ],
      ['a blank county beside a city', { city: 'Springfield', county: ' ' }, 'Springfield'],
      ['a blank state beside a city', { city: 'Springfield', state: '  ' }, 'Springfield'],
      ['a blank country beside a city', { city: 'Springfield', country: '\t' }, 'Springfield'],
      ['a blank postalcode beside a city', { city: 'Springfield', postalcode: ' ' }, 'Springfield'],
      // Characterization: the free-form path echoed its query correctly all along.
      ['a free-form query', { query: 'xyzzy_nowhere_place' }, 'xyzzy_nowhere_place'],
    ])('echoes the effective query for %s on both surfaces', async (_label, raw, expected) => {
      const { structured, text } = await noResultsMessage(raw);
      expect(structured).toBe(`No places found for "${expected}"`);
      expect(text).toContain(`No places found for "${expected}"`);
    });

    /** The echo follows the same six-field order and separator the success path uses. */
    it('orders the structured fields exactly as the success path echoes them', async () => {
      const raw = {
        street: '1 Main St',
        city: 'Springfield',
        county: 'Sangamon',
        state: 'Illinois',
        country: 'US',
        postalcode: '62701',
      };
      const expected = '1 Main St, Springfield, Sangamon, Illinois, US, 62701';
      const { structured, text } = await noResultsMessage(raw);
      expect(structured).toBe(`No places found for "${expected}"`);
      expect(text).toContain(expected);

      mockSearch.mockResolvedValue([minimalPlace]);
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapSearchPlaces.errors });
      await openstreetmapSearchPlaces.handler(openstreetmapSearchPlaces.input.parse(raw), ctx);
      expect(getEnrichment(ctx).effectiveQuery).toBe(expected);
    });

    /** On a page with results the echo names the request, which carries no blank field. */
    it.each([
      ['a blank query', { query: '  ', city: 'Springfield' }, 'Springfield'],
      [
        'a blank structured field',
        { street: '  ', city: 'Springfield', state: 'IL' },
        'Springfield, IL',
      ],
    ])(
      'echoes what the request carried, leaving out %s, on both surfaces',
      async (_label, raw, expected) => {
        mockSearch.mockResolvedValue([minimalPlace]);
        const result = await runToolContract(openstreetmapSearchPlaces, raw as never);
        const sent = mockSearch.mock.calls.at(-1)?.[0] as Record<string, unknown>;
        expect(sent.q).toBeUndefined();
        expect(sent.street).toBeUndefined();
        expect(sent.city).toBe('Springfield');
        expect((result.structuredContent as Record<string, unknown>).effectiveQuery).toBe(expected);
        expect(markdownText(contentText(result.content))).toContain(
          `Effective Query: ${expected}\n`,
        );
      },
    );

    /**
     * The declared hint is written for free-form text (#18): retrying as "name, city" or
     * switching to the structured fields is advice a structured call cannot take, so a
     * structured miss carries a hint built from the fields it sent.
     */
    describe('recovery hint by query mode', () => {
      const declaredHint = openstreetmapSearchPlaces.errors!.find(
        (entry) => entry.reason === 'no_results',
      )!.recovery;
      const dropHint = (field: string) =>
        `Check the spelling of each structured field sent, drop the most specific one (${field}) and retry, or send the address as a free-form query.`;
      const miss = (raw: Record<string, unknown>) => {
        mockSearch.mockResolvedValue([]);
        return wireError(openstreetmapSearchPlaces, raw as never, { tenantId: 'test' });
      };

      // Specificity runs street, postalcode, city, county, state, country.
      it.each([
        ['city and country', { city: 'Nowhereville', country: 'us' }, 'Nowhereville, us', 'city'],
        [
          'street and city',
          { street: '1 Main St', city: 'Springfield' },
          '1 Main St, Springfield',
          'street',
        ],
        [
          'city, state, and postalcode',
          { city: 'Springfield', state: 'Illinois', postalcode: '99999' },
          'Springfield, Illinois, 99999',
          'postalcode',
        ],
        [
          'street and postalcode',
          { street: '1 Main St', postalcode: '99999' },
          '1 Main St, 99999',
          'street',
        ],
        [
          'county and state',
          { county: 'Cook County', state: 'Illinois' },
          'Cook County, Illinois',
          'county',
        ],
      ])(
        'tells a structured call with %s to drop the most specific field it sent',
        async (_label, raw, echoed, mostSpecific) => {
          const err = await miss(raw);
          expect(err.data.reason).toBe('no_results');
          expect(err.code).toBe(JsonRpcErrorCode.NotFound);
          expect(err.message).toBe(`No places found for "${echoed}"`);
          expect(err.data.recovery?.hint).toBe(dropHint(mostSpecific));
          expect(err.text).toContain(`Recovery: ${dropHint(mostSpecific)}`);
          expect(err.text).not.toContain(declaredHint);
        },
      );

      // Dropping the only field sent would leave a call with no search mode at all.
      it.each([
        ['city alone', { city: 'Nowhereville' }, 'Nowhereville'],
        ['an empty query beside a city', { query: '', city: 'Nowhereville' }, 'Nowhereville'],
      ])('gives a structured call with %s no field to drop', async (_label, raw, echoed) => {
        const hint = 'Check the spelling of city, or send it as a free-form query.';
        const err = await miss(raw);
        expect(err.message).toBe(`No places found for "${echoed}"`);
        expect(err.data.recovery?.hint).toBe(hint);
        expect(err.text).toContain(`Recovery: ${hint}`);
      });

      // A whitespace-only field is never forwarded, so it is never the one named.
      it('names only the fields the request carried', async () => {
        const err = await miss({ street: '  ', city: 'Nowhereville', country: 'us' });
        expect(mockSearch.mock.calls[0]![0]).not.toHaveProperty('street');
        expect(err.data.recovery?.hint).toBe(dropHint('city'));
      });

      it('keeps the declared hint for a free-form call', async () => {
        const err = await miss({ query: 'xyzzy_nowhere_place' });
        expect(err.message).toBe('No places found for "xyzzy_nowhere_place"');
        expect(err.data.recovery?.hint).toBe(declaredHint);
        expect(err.text).toContain(`Recovery: ${declaredHint}`);
      });
    });
  });

  /**
   * #116: a narrowing filter that removed every match was reported as a miss on the query
   * text, with a hint to rewrite it, so a caller rewrote a correct query and kept the
   * filter — `{"query":"London","countrycodes":"uk"}` read as London not existing.
   */
  describe('no_results with narrowing filters (#116)', () => {
    const declaredHint = openstreetmapSearchPlaces.errors!.find(
      (entry) => entry.reason === 'no_results',
    )!.recovery;
    const box = { west: 2, south: 48, east: 3, north: 49 };

    const miss = (raw: Record<string, unknown>) => {
      mockSearch.mockResolvedValue([]);
      return wireError(openstreetmapSearchPlaces, raw as never, { tenantId: 'test' });
    };

    // The hint names a filter's own pitfall only when that filter was sent.
    it.each([
      [
        'countrycodes',
        { query: 'Seattle', countrycodes: 'xx' },
        'No places found for "Seattle" with countrycodes=xx',
        filteredHint(FILTERED_HINT_COUNTRYCODES),
      ],
      [
        'a bounded viewbox',
        { query: 'Seattle', viewbox: box, bounded: true },
        'No places found for "Seattle" with bounded viewbox (west 2, south 48, east 3, north 49)',
        filteredHint(FILTERED_HINT_VIEWBOX),
      ],
      [
        'featureType',
        { query: 'Paris', featureType: 'country' },
        'No places found for "Paris" with featureType=country',
        filteredHint(),
      ],
      [
        'layer',
        { query: 'Space Needle Seattle', layer: 'natural' },
        'No places found for "Space Needle Seattle" with layer=natural',
        filteredHint(),
      ],
      [
        'countrycodes in structured mode',
        { city: 'Seattle', countrycodes: 'fr' },
        'No places found for "Seattle" with countrycodes=fr',
        filteredHint(FILTERED_HINT_COUNTRYCODES),
      ],
    ])(
      'names %s on both surfaces and points the hint at it',
      async (_label, raw, message, hint) => {
        const err = await miss(raw);
        expect(err.data.reason).toBe('no_results');
        expect(err.code).toBe(JsonRpcErrorCode.NotFound);
        expect(err.message).toBe(message);
        expect(err.data.recovery?.hint).toBe(hint);
        expect(err.text).toContain(`Error: ${message}`);
        expect(err.text).toContain(`Recovery: ${hint}\n`);
        expect(err.text).not.toContain(declaredHint);
      },
    );

    it('lists every filter sent in one fixed order, whatever order the arguments take', async () => {
      const err = await miss({
        bounded: true,
        viewbox: box,
        featureType: 'country',
        layer: 'natural',
        countrycodes: 'xx',
        query: 'Seattle',
      });
      expect(err.message).toBe(
        'No places found for "Seattle" with countrycodes=xx, layer=natural, featureType=country, bounded viewbox (west 2, south 48, east 3, north 49)',
      );
      expect(err.data.recovery?.hint).toBe(
        filteredHint(FILTERED_HINT_COUNTRYCODES, FILTERED_HINT_VIEWBOX),
      );
    });

    it('lists a narrowing filter beside a bias-only viewbox without the viewbox', async () => {
      const err = await miss({ query: 'Seattle', countrycodes: 'xx', viewbox: box });
      expect(err.message).toBe('No places found for "Seattle" with countrycodes=xx');
      expect(err.data.recovery?.hint).toBe(filteredHint(FILTERED_HINT_COUNTRYCODES));
    });

    // A blank countrycodes is never sent, so its pitfall sentence stays out of the hint even
    // when another filter was sent and the filtered hint applies.
    it('leaves the countrycodes pitfall out beside a sent filter when countrycodes is blank', async () => {
      const err = await miss({ query: 'Seattle', countrycodes: '  ', layer: 'natural' });
      expect(mockSearch.mock.calls[0]![0]).not.toHaveProperty('countrycodes');
      expect(err.message).toBe('No places found for "Seattle" with layer=natural');
      expect(err.data.recovery?.hint).toBe(filteredHint());
    });

    // The framework escapes error text on content[]; pre-escaping here would put the
    // backslashes on structuredContent and read back doubled from content[].
    it('interpolates the query and the filter values raw', async () => {
      const err = await miss({
        query: 'Café *Central*',
        countrycodes: 'AT, de',
        layer: 'Address, poi',
      });
      const message =
        'No places found for "Café *Central*" with countrycodes=AT, de, layer=Address, poi';
      expect(err.message).toBe(message);
      expect(err.text).toContain(`Error: ${message}`);
    });

    // Each filter is listed under the condition that forwards it: a viewbox without
    // bounded only re-ranks, and a blank countrycodes or layer is never sent.
    it.each([
      ['a viewbox without bounded', { query: 'Seattle', viewbox: box }],
      ['a viewbox with bounded false', { query: 'Seattle', viewbox: box, bounded: false }],
      ['an empty countrycodes and layer', { query: 'Seattle', countrycodes: '', layer: '' }],
      ['a blank countrycodes and layer', { query: 'Seattle', countrycodes: '  ', layer: ' ' }],
    ])('treats %s as unfiltered: the plain message and the declared hint', async (_label, raw) => {
      const err = await miss(raw);
      expect(err.data.reason).toBe('no_results');
      expect(err.message).toBe('No places found for "Seattle"');
      expect(err.data.recovery?.hint).toBe(declaredHint);
      expect(err.text).toContain(`Recovery: ${declaredHint}`);
    });

    it('keeps an exhausted walk a success with its notice, filters or not', async () => {
      mockSearch.mockResolvedValue([]);
      const result = await runToolContract(openstreetmapSearchPlaces, {
        query: 'Seattle',
        countrycodes: 'xx',
        layer: 'natural',
        featureType: 'city',
        viewbox: box,
        bounded: true,
        exclude_place_ids: ['N1'],
      });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({ total: 0 });
      expect((result.structuredContent as { notice: string }).notice).toContain(
        'No matches remain for "Seattle" once the 1 excluded ID is dropped.',
      );
    });
  });

  describe('OSM ref and category search characterization (#163)', () => {
    const box = { west: 2, south: 48, east: 3, north: 49 };

    it('never intercepts a ref-shaped query that returns results (W12)', async () => {
      const londonW12: NominatimPlace = {
        place_id: 424242,
        osm_type: 'relation',
        osm_id: 195384,
        lat: 51.5074,
        lon: -0.2278,
        display_name: 'W12, London, Greater London, England, United Kingdom',
        name: 'W12',
        category: 'boundary',
        type: 'postal_code',
      };
      mockSearch.mockResolvedValue([londonW12]);
      const result = await runToolContract(openstreetmapSearchPlaces, { query: 'W12' });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        total: 1,
        results: [{ place_id: 424242, name: 'W12' }],
      });
      expect(contentText(result.content)).toContain('W12, London');
    });

    it.each([
      [
        'countrycodes',
        { query: 'R237385', countrycodes: 'xx' },
        filteredHint(FILTERED_HINT_COUNTRYCODES),
      ],
      ['layer', { query: 'R237385', layer: 'natural' }, filteredHint()],
      ['featureType', { query: 'R237385', featureType: 'city' }, filteredHint()],
      [
        'bounded viewbox',
        { query: 'R237385', viewbox: box, bounded: true },
        filteredHint(FILTERED_HINT_VIEWBOX),
      ],
    ])(
      'keeps the #116 filtered hint when a ref-shaped query misses with %s',
      async (_label, raw, hint) => {
        mockSearch.mockResolvedValue([]);
        const err = await wireError(openstreetmapSearchPlaces, raw as never, { tenantId: 'test' });
        expect(err.data.reason).toBe('no_results');
        expect(err.data.recovery?.hint).toBe(hint);
        expect(err.data.recovery?.hint).not.toContain('openstreetmap_lookup_objects');
      },
    );

    it('keeps the structured hint when a structured field holds a ref-shaped string', async () => {
      mockSearch.mockResolvedValue([]);
      const err = await wireError(
        openstreetmapSearchPlaces,
        { city: 'R237385' },
        { tenantId: 'test' },
      );
      expect(err.data.reason).toBe('no_results');
      expect(err.data.recovery?.hint).toBe(
        'Check the spelling of city, or send it as a free-form query.',
      );
      expect(err.data.recovery?.hint).not.toContain('openstreetmap_lookup_objects');
    });

    it('preserves #18 intermediate-qualifier guidance in the query description', () => {
      const description = openstreetmapSearchPlaces.input.shape.query.description ?? '';
      expect(description).toContain('Beinecke Library, New Haven');
      expect(description).toContain('Beinecke Library, Yale University, New Haven');
      expect(description).toContain('Not combinable with the structured address fields');
    });
  });

  describe('category phrasing and OSM ref recovery (#163)', () => {
    const declaredHint = openstreetmapSearchPlaces.errors!.find(
      (entry) => entry.reason === 'no_results',
    )!.recovery;

    it('models "in" category phrasing, best-ranked caveat, and openstreetmap_query_bbox with within on query.describe()', () => {
      const description = openstreetmapSearchPlaces.input.shape.query.description ?? '';
      expect(description).toContain('"pharmacy in Seattle"');
      expect(description).toMatch(/best-ranked/i);
      expect(description).toContain('openstreetmap_query_bbox');
      expect(description).toContain('within');
    });

    it('updates declared free-form no_results recovery with "in" category phrasing and openstreetmap_query_bbox while keeping #18', async () => {
      mockSearch.mockResolvedValue([]);
      const err = await wireError(
        openstreetmapSearchPlaces,
        { query: 'coffee shops in Seattle' },
        { tenantId: 'test' },
      );
      expect(err.data.reason).toBe('no_results');
      expect(err.data.recovery?.hint).toBe(declaredHint);
      expect(declaredHint).toContain('intermediate qualifier');
      expect(declaredHint).toContain('structured address fields');
      expect(declaredHint).toContain('"pharmacy in Seattle"');
      expect(declaredHint).toContain('openstreetmap_query_bbox');
      expect(declaredHint).toContain('within');
      expect(err.text).toContain(`Recovery: ${declaredHint}`);
    });

    it.each([
      ['short relation ref', 'R237385', 'R237385'],
      ['padded lowercase ref', ' r237385 ', 'R237385'],
      ['leading-zero node ref', 'N0240109189', 'N240109189'],
      ['way ref', 'w50898115', 'W50898115'],
      ['relation path', 'relation/237385', 'R237385'],
      ['leading-slash mixed-case path', '/Way/50898115', 'W50898115'],
      ['node path', 'node/240109189', 'N240109189'],
      ['openstreetmap.org URL', 'https://www.openstreetmap.org/relation/237385', 'R237385'],
      [
        'openstreetmap.org URL with query and hash',
        'https://www.openstreetmap.org/relation/237385?layers=N#map=11/47.61/-122.33',
        'R237385',
      ],
      ['osm.org URL with trailing path', 'https://osm.org/node/240109189/history', 'N240109189'],
      ['http bare domain URL', 'http://openstreetmap.org/way/50637691', 'W50637691'],
      ['schemeless osm.org URL', 'osm.org/relation/237385', 'R237385'],
      ['max 64-bit OSM id', 'N9223372036854775807', 'N9223372036854775807'],
    ])(
      'points unfiltered free-form miss on %s (%j) to openstreetmap_lookup_objects with canonical %s',
      async (_label, query, canonicalRef) => {
        mockSearch.mockResolvedValue([]);
        const err = await wireError(openstreetmapSearchPlaces, { query }, { tenantId: 'test' });
        expect(err.code).toBe(JsonRpcErrorCode.NotFound);
        expect(err.data.reason).toBe('no_results');
        expect(err.message).toBe(`No places found for "${query}"`);
        expect(err.data.recovery?.hint).toContain('openstreetmap_lookup_objects');
        expect(err.data.recovery?.hint).toContain(`osm_ids: ["${canonicalRef}"]`);
        expect(err.data.recovery?.hint).not.toContain('intermediate qualifier');
        expect(err.text).toContain('openstreetmap_lookup_objects');
        expect(err.text).toContain(`osm_ids: ["${canonicalRef}"]`);
      },
    );

    it('still redirects an OSM ref when passed via the q alias', async () => {
      mockSearch.mockResolvedValue([]);
      const err = await wireError(openstreetmapSearchPlaces, { q: 'relation/237385' } as never, {
        tenantId: 'test',
      });
      expect(err.data.reason).toBe('no_results');
      expect(err.data.recovery?.hint).toContain('openstreetmap_lookup_objects');
      expect(err.data.recovery?.hint).toContain('osm_ids: ["R237385"]');
    });

    it('still redirects an OSM ref when only non-narrowing options (bias viewbox, blank countrycodes/layer) are set', async () => {
      mockSearch.mockResolvedValue([]);
      const err = await wireError(
        openstreetmapSearchPlaces,
        {
          query: 'R237385',
          viewbox: { west: -123, south: 47, east: -122, north: 48 },
          countrycodes: '  ',
          layer: '',
        },
        { tenantId: 'test' },
      );
      expect(err.data.reason).toBe('no_results');
      expect(err.data.recovery?.hint).toContain('openstreetmap_lookup_objects');
      expect(err.data.recovery?.hint).toContain('osm_ids: ["R237385"]');
    });

    it.each([
      ['out-of-range id', 'N99999999999999999999'],
      ['one past 64-bit max', 'N9223372036854775808'],
      ['substring ref with place name', 'R237385 Seattle'],
      ['prefix text before ref', 'near R237385'],
      ['non-OSM host URL', 'https://example.com/relation/237385'],
    ])(
      'keeps the declared free-form hint for %s (%j) without redirecting to lookup',
      async (_label, query) => {
        mockSearch.mockResolvedValue([]);
        const err = await wireError(openstreetmapSearchPlaces, { query }, { tenantId: 'test' });
        expect(err.data.reason).toBe('no_results');
        expect(err.data.recovery?.hint).toBe(declaredHint);
        expect(err.data.recovery?.hint).not.toContain('openstreetmap_lookup_objects');
      },
    );
  });

  describe('namedetails, empty tag-map parity, and honest caveat prose (#161)', () => {
    const seaTacPlace: NominatimPlace = {
      ...richPlace,
      osm_type: 'way',
      osm_id: 50898115,
      name: 'Seattle-Tacoma International Airport',
      extratags: { ele: '129', wikidata: 'Q14295' },
      namedetails: {
        faa: 'SEA',
        ref: 'SEA',
        iata: 'SEA',
        icao: 'KSEA',
        alt_name: 'Sea-Tac Airport;SEA Airport',
        '_place_name:ja': 'シアトル',
      },
    };

    it('forwards namedetails: true and returns namedetails on structuredContent and content[]', async () => {
      mockSearch.mockResolvedValue([seaTacPlace]);
      const result = await runToolContract(openstreetmapSearchPlaces, {
        query: 'Sea-Tac',
        namedetails: true,
        language: 'en',
        exclude_place_ids: ['N1'],
      });
      expect(result.isError).not.toBe(true);
      expect(mockSearch).toHaveBeenCalledWith(
        expect.objectContaining({
          q: 'Sea-Tac',
          namedetails: true,
          extratags: false,
          language: 'en',
          excludePlaceIds: ['N1'],
        }),
        expect.anything(),
      );
      const structured = result.structuredContent as {
        results: Array<{ namedetails?: Record<string, string> }>;
      };
      expect(structured.results[0]?.namedetails).toEqual(seaTacPlace.namedetails);
      const text = contentText(result.content);
      expect(text).toContain('**Name details:**');
      expect(text).toContain('iata: SEA');
      expect(text).toContain('\\_place_name:ja: シアトル');
      expect(markdownText(text)).toContain('_place_name:ja: シアトル');
    });

    it('forwards namedetails: true alongside extratags: true and returns both maps on both surfaces', async () => {
      mockSearch.mockResolvedValue([seaTacPlace]);
      const result = await runToolContract(openstreetmapSearchPlaces, {
        query: 'Sea-Tac',
        extratags: true,
        namedetails: true,
      });
      expect(result.isError).not.toBe(true);
      expect(mockSearch).toHaveBeenCalledWith(
        expect.objectContaining({ q: 'Sea-Tac', extratags: true, namedetails: true }),
        expect.anything(),
      );
      const structured = result.structuredContent as {
        results: Array<{
          extratags?: Record<string, string>;
          namedetails?: Record<string, string>;
        }>;
      };
      expect(structured.results[0]?.extratags).toEqual(seaTacPlace.extratags);
      expect(structured.results[0]?.namedetails).toEqual(seaTacPlace.namedetails);
      const text = contentText(result.content);
      expect(text).toContain('**Extra tags:**');
      expect(text).toContain('**Name details:**');
    });

    it('omits namedetails when namedetails is false even if upstream returned one', async () => {
      mockSearch.mockResolvedValue([seaTacPlace]);
      const result = await runToolContract(openstreetmapSearchPlaces, {
        query: 'Sea-Tac',
        namedetails: false,
      });
      const place = (result.structuredContent as { results: Record<string, unknown>[] })
        .results[0]!;
      expect(Object.hasOwn(place, 'namedetails')).toBe(false);
      expect(contentText(result.content)).not.toContain('**Name details:**');
    });

    it.each([
      ['empty object {}', {}],
      ['null', null],
      ['array []', []],
      ['number', 5],
      ['string', 'bad'],
      ['boolean', true],
    ])(
      'omits extratags and namedetails on both surfaces when upstream sends %s',
      async (_label, badValue) => {
        mockSearch.mockResolvedValue([
          {
            ...minimalPlace,
            extratags: badValue as unknown as Record<string, string>,
            namedetails: badValue as unknown as Record<string, string>,
          },
        ]);
        const result = await runToolContract(openstreetmapSearchPlaces, {
          query: 'Seattle',
          extratags: true,
          namedetails: true,
        });
        expect(result.isError).not.toBe(true);
        const place = (result.structuredContent as { results: Record<string, unknown>[] })
          .results[0]!;
        expect(Object.hasOwn(place, 'extratags')).toBe(false);
        expect(Object.hasOwn(place, 'namedetails')).toBe(false);
        const text = contentText(result.content);
        expect(text).not.toContain('**Extra tags:**');
        expect(text).not.toContain('**Name details:**');
      },
    );

    it('emits an honest caveat and extratags descriptions naming namedetails, address/main fields, and openstreetmap_query_raw', async () => {
      mockSearch.mockResolvedValue([richPlace]);
      const result = await runToolContract(openstreetmapSearchPlaces, {
        query: 'Space Needle',
        extratags: true,
      });
      const caveat = (result.structuredContent as { tagSelectionCaveat?: string })
        .tagSelectionCaveat!;
      expect(caveat).not.toMatch(/an absent (attribute )?tag describes/i);
      expect(caveat).toContain('namedetails');
      expect(caveat).toContain('openstreetmap_query_raw');
      expect(caveat).toMatch(/address/i);

      const inputDesc = openstreetmapSearchPlaces.input.shape.extratags.description ?? '';
      const outputDesc =
        openstreetmapSearchPlaces.output.shape.results.element.shape.extratags.description ?? '';
      for (const desc of [inputDesc, outputDesc]) {
        expect(desc).not.toMatch(/an absent (attribute )?tag describes/i);
        expect(desc).toContain('namedetails');
        expect(desc).toContain('openstreetmap_query_raw');
        expect(desc).toMatch(/address/i);
      }
    });
  });

  /**
   * Regression for #59: a 400 arrived with no `reason`, so the catch block's bare
   * non-429 branch folded it into the retryable `upstream_error` bucket — the same
   * one an actual Nominatim outage lands in — and dropped the parameter name
   * Nominatim's own JSON body carries.
   */
  describe('invalid parameters (#59)', () => {
    const failWith = (message: string) => {
      mockSearch.mockRejectedValue(nominatimBadRequest(message));
      return wireError(openstreetmapSearchPlaces, { query: 'Seattle' }, { tenantId: 'test' });
    };

    it('surfaces a Nominatim 400 as non-retryable invalid_parameters', async () => {
      const err = await failWith("Parameter 'layer' must be a comma-separated list of: address");
      expect(err.data.reason).toBe('invalid_parameters');
      expect(err.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(err.data.retryable).not.toBe(true);
    });

    it("preserves Nominatim's own message naming the rejected parameter", async () => {
      const err = await failWith("Parameter 'layer' must be a comma-separated list of: address");
      expect(err.message).toContain("Parameter 'layer' must be a comma-separated list of: address");
    });

    it('does not hand back the base-URL recovery hint that cannot fix bad input', async () => {
      const err = await failWith('Invalid exclude ID: garbage');
      expect(err.data.recovery?.hint).toBeDefined();
      expect(err.data.recovery?.hint).not.toContain('OSM_NOMINATIM_BASE_URL');
    });

    it('leaves a bare 400 message intact when the body carries no error text', async () => {
      mockSearch.mockRejectedValue(
        new McpError(JsonRpcErrorCode.InvalidParams, 'Nominatim returned HTTP 400 Bad Request.', {
          status: 400,
          body: 'not json at all',
          errorSource: 'FetchHttpError',
        }),
      );
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapSearchPlaces.errors });
      const input = openstreetmapSearchPlaces.input.parse({ query: 'Seattle' });
      const err = (await captureThrown(
        openstreetmapSearchPlaces.handler(input, ctx),
      )) as ContractError;
      expect(err.data.reason).toBe('invalid_parameters');
      expect(err.message).toBe('Nominatim returned HTTP 400 Bad Request.');
    });

    // The 429 and non-429 branches this fix sits beside are unchanged (#26, #32, #53).
    it('still routes a 429 to rate_limited and a 503 to upstream_error', async () => {
      mockSearch.mockRejectedValue(
        new McpError(JsonRpcErrorCode.RateLimited, 'Fetch failed. Status: 429', { status: 429 }),
      );
      let ctx = createMockContext({ tenantId: 'test', errors: openstreetmapSearchPlaces.errors });
      let input = openstreetmapSearchPlaces.input.parse({ query: 'Seattle' });
      let err = (await captureThrown(
        openstreetmapSearchPlaces.handler(input, ctx),
      )) as ContractError;
      expect(err.data.reason).toBe('rate_limited');

      mockSearch.mockRejectedValue(
        new McpError(JsonRpcErrorCode.ServiceUnavailable, 'Fetch failed. Status: 503', {
          status: 503,
        }),
      );
      ctx = createMockContext({ tenantId: 'test', errors: openstreetmapSearchPlaces.errors });
      input = openstreetmapSearchPlaces.input.parse({ query: 'Seattle' });
      err = (await captureThrown(openstreetmapSearchPlaces.handler(input, ctx))) as ContractError;
      expect(err.data.reason).toBe('upstream_error');
    });
  });

  /**
   * #119: a long exclude_place_ids walk eventually sends a request URL longer than the
   * instance accepts — live, the public instance answers a 700-ref walk with HTTP 414 and
   * `Error: URI Too Long` — and the tool reported it as a retryable `upstream_error`. Run
   * through the real service, `fetchWithTimeout`, and retry predicate, with only `fetch`
   * faked, so the status mapping and the submission count are the production ones.
   */
  describe('request URL too long (#119)', () => {
    const fetchStub = vi.fn<typeof fetch>();
    let service: NominatimService;

    const declared = (reason: string) =>
      openstreetmapSearchPlaces.errors!.find((entry) => entry.reason === reason)?.recovery;

    /** Answers the Nominatim host with `respond()`; any other host fails the call. */
    const nominatimAnswers = (respond: () => Response) => {
      fetchStub.mockImplementation(async (url) => {
        const { hostname } = new URL(String(url));
        if (hostname === 'nominatim.openstreetmap.org') return respond();
        throw new Error(`Unmocked fetch to ${hostname}`);
      });
    };

    const walk = Array.from({ length: 700 }, (_, i) => `N${10_000_000_000 + i}`);

    beforeEach(async () => {
      const actual = await vi.importActual<
        typeof import('@/services/nominatim/nominatim-service.js')
      >('@/services/nominatim/nominatim-service.js');
      service = new actual.NominatimService({} as AppConfig, {} as StorageService);
      mockSearch.mockImplementation((params, ctx) => service.search(params, ctx));
      fetchStub.mockReset();
      vi.stubGlobal('fetch', fetchStub);
    });

    afterEach(() => {
      service.dispose();
      vi.unstubAllGlobals();
    });

    it('fails a 414 as non-retryable request_too_long naming the exclude count', async () => {
      nominatimAnswers(
        () =>
          new Response('Error: URI Too Long', {
            status: 414,
            headers: { 'Content-Type': 'text/plain' },
          }),
      );
      const err = await wireError(
        openstreetmapSearchPlaces,
        { query: 'pharmacy', exclude_place_ids: walk },
        { tenantId: 'test' },
      );

      expect(err.data.reason).toBe('request_too_long');
      expect(err.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(err.data.retryable).toBe(false);
      expect(err.message).toContain('Status: 414');
      expect(err.message).toMatch(
        / The request URL carrying 700 exclude_place_ids is longer than this Nominatim instance accepts\.$/,
      );
      expect(declared('request_too_long')).toMatch(/narrow/i);
      // Narrowing alone keeps the accumulated list in the URL: live, the same 700 refs plus
      // countrycodes answered 414 again, so the hint has to say to start over without them.
      expect(declared('request_too_long')).toMatch(/without exclude_place_ids/);
      expect(err.data.recovery?.hint).toBe(declared('request_too_long'));
      expect(err.text).toContain(`Recovery: ${declared('request_too_long')}`);
      expect(err.text).toContain('(reason request_too_long · not retryable');
      // One submission, and it carried the whole walk: the identical request is refused
      // identically, so the retry predicate must not send it again.
      expect(fetchStub).toHaveBeenCalledTimes(1);
      const sent = new URL(String(fetchStub.mock.calls[0]![0]));
      expect(sent.searchParams.get('exclude_place_ids')?.split(',')).toEqual(walk);
    });

    // The 400, 429, and other-status mappings beside the new branch are unchanged.
    it.each([
      [400, '{"error":{"message":"Invalid exclude ID: x"}}', 'invalid_parameters', false],
      [429, 'slow down', 'rate_limited', true],
      [404, 'nope', 'upstream_error', true],
    ])('keeps HTTP %d on its own reason, sent once', async (status, body, reason, retryable) => {
      nominatimAnswers(() => new Response(body, { status }));
      const err = await wireError(
        openstreetmapSearchPlaces,
        { query: 'pharmacy', exclude_place_ids: walk },
        { tenantId: 'test' },
      );

      expect(err.data.reason).toBe(reason);
      expect(err.data.retryable).toBe(retryable);
      expect(err.data.recovery?.hint).toBe(declared(reason));
      expect(fetchStub).toHaveBeenCalledTimes(1);
    });

    /**
     * `fetchWithTimeout` keeps a captured error body readable on the thrown error and off
     * every client envelope, so the cause a 400 states reaches the message while the body
     * itself reaches neither the error data nor the `content[]` text.
     */
    it('names the cause a 400 body states and keeps the captured body off the wire', async () => {
      nominatimAnswers(
        () =>
          new Response('{"error":{"code":400,"message":"Invalid exclude ID: x"}}', {
            status: 400,
          }),
      );
      const err = await wireError(
        openstreetmapSearchPlaces,
        { query: 'pharmacy' },
        { tenantId: 'test' },
      );

      expect(err.data.reason).toBe('invalid_parameters');
      expect(err.message).toMatch(/ Nominatim rejected the request: Invalid exclude ID: x$/);
      expect(err.data).not.toHaveProperty('body');
      expect(err.data).not.toHaveProperty('responseBody');
      expect(err.text).not.toContain('"code":400');
    });
  });

  /**
   * #134: the handler hands `language` to the service as given, and the service sends the
   * spelling Nominatim reads. Run through the real service with only `fetch` faked, so the
   * request asserted is the one Nominatim receives.
   */
  describe('language on the wire (#134)', () => {
    const fetchStub = vi.fn<typeof fetch>();
    let service: NominatimService;

    beforeEach(async () => {
      const actual = await vi.importActual<
        typeof import('@/services/nominatim/nominatim-service.js')
      >('@/services/nominatim/nominatim-service.js');
      service = new actual.NominatimService({} as AppConfig, {} as StorageService);
      mockSearch.mockImplementation((params, ctx) => service.search(params, ctx));
      fetchStub.mockReset();
      vi.stubGlobal('fetch', fetchStub);
    });

    afterEach(() => {
      service.dispose();
      vi.unstubAllGlobals();
    });

    it.each([
      ['EN', 'en'],
      ['   ', null],
      // #144: Nominatim falls back to `en` from `en-US`, never from `en_US`.
      ['en_US', 'en-US'],
      ['sr_Latn_RS', 'sr-Latn-RS,sr-Latn,sr'],
    ])('sends the language %j to /search as accept-language %j', async (language, sent) => {
      fetchStub.mockImplementation(
        async () =>
          new Response(
            '[{"place_id":1234,"lat":"35.6585805","lon":"139.7454329","display_name":"Tokyo Tower, Minato, Tokyo, Japan"}]',
            { status: 200 },
          ),
      );
      const result = await runToolContract(openstreetmapSearchPlaces, {
        query: '東京タワー',
        language,
      });
      expect(result.isError).not.toBe(true);
      expect(fetchStub).toHaveBeenCalledTimes(1);
      const url = new URL(String(fetchStub.mock.calls[0]![0]));
      expect(url.pathname).toBe('/search');
      expect(url.searchParams.get('accept-language')).toBe(sent);
      expect(result.structuredContent).toMatchObject({
        results: [{ place_id: 1234, display_name: 'Tokyo Tower, Minato, Tokyo, Japan' }],
      });
      expect(contentText(result.content)).toContain('Tokyo Tower, Minato, Tokyo, Japan');
    });
  });

  /**
   * #120: a request Nominatim never answered — connection refused, host not found, or no
   * complete response inside the 30 s exchange deadline — reached the caller as the
   * framework's bare `ServiceUnavailable` or `Timeout`, with no reason and no recovery,
   * because the catch remapped only errors carrying an HTTP status. The mapping is tabled
   * here, through the real service, `fetchWithTimeout`, and `withRetry` with only `fetch`
   * faked, so the shapes reaching the catch are the ones the service builds. A refusal still
   * spends the four quick attempts; an unanswered request now ends at the call's 50 s budget
   * (#121) after two, inside the 60 s request timeout MCP SDK clients default to, where four
   * 30 s windows plus backoff ran to about 128 s. The other two Nominatim tools prove their
   * own wiring only.
   */
  describe('unanswered requests (#120)', () => {
    const fetchStub = vi.fn<typeof fetch>();
    let service: NominatimService;

    const recovery = openstreetmapSearchPlaces.errors!.find(
      (entry) => entry.reason === 'upstream_error',
    )?.recovery;

    /** The request URL as the framework's messages print it, path and query redacted. */
    const REDACTED_URL = 'https://nominatim.openstreetmap.org/…?…';

    /** Answers the Nominatim host with `respond(init)`; any other host fails the call. */
    const nominatimFetch = (respond: (init: RequestInit | undefined) => Promise<Response>) => {
      fetchStub.mockImplementation(async (url, init) => {
        const { hostname } = new URL(String(url));
        if (hostname === 'nominatim.openstreetmap.org') return respond(init);
        throw new Error(`Unmocked fetch to ${hostname}`);
      });
    };

    /** Never answers, rejecting with the signal's reason once it aborts, as `fetch` does. */
    const untilAborted = (signal: AbortSignal | null | undefined) =>
      new Promise<never>((_, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });

    /** Node's rejection for a refused connection: a bare "fetch failed" with the cause beneath. */
    const refusedOnNode = async (): Promise<never> => {
      throw new TypeError('fetch failed', {
        cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), {
          code: 'ECONNREFUSED',
        }),
      });
    };

    beforeEach(async () => {
      const actual = await vi.importActual<
        typeof import('@/services/nominatim/nominatim-service.js')
      >('@/services/nominatim/nominatim-service.js');
      service = new actual.NominatimService({} as AppConfig, {} as StorageService);
      mockSearch.mockImplementation((params, ctx) => service.search(params, ctx));
      fetchStub.mockReset();
      vi.stubGlobal('fetch', fetchStub);
      vi.useFakeTimers();
    });

    afterEach(() => {
      service.dispose();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });

    /**
     * The envelope a caller gets, with retries and pacing driven on the fake clock — settled
     * by the end of the call's 50 s budget (#121).
     */
    const settledWireError = async () => {
      let settled = false;
      const pending = wireError(
        openstreetmapSearchPlaces,
        { query: 'Seattle' },
        { tenantId: 't' },
      ).finally(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(50_000);
      expect(settled).toBe(true);
      return pending;
    };

    /** What the service says when the call's budget, not an attempt count, ended it. */
    const BUDGET_MESSAGE = 'Nominatim did not answer within the 50000ms budget for this call.';

    it.each([
      {
        failure: 'a refused connection (Node)',
        respond: refusedOnNode,
        message: `Network error during fetch GET ${REDACTED_URL}: fetch failed (failed after 4 attempts)`,
        submissions: 4,
      },
      {
        failure: 'a refused connection (Bun)',
        respond: async (): Promise<never> => {
          throw Object.assign(
            new TypeError(
              'ECONNREFUSED: Unable to connect. Is the computer able to access the url?',
            ),
            { code: 'ECONNREFUSED' },
          );
        },
        message: `Network error during fetch GET ${REDACTED_URL}: ECONNREFUSED: Unable to connect. Is the computer able to access the url? (failed after 4 attempts)`,
        submissions: 4,
      },
      {
        failure: 'a host that does not resolve',
        respond: async (): Promise<never> => {
          throw new TypeError('getaddrinfo ENOTFOUND nominatim.openstreetmap.org', {
            cause: Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }),
          });
        },
        message: `Network error during fetch GET ${REDACTED_URL}: getaddrinfo ENOTFOUND nominatim.openstreetmap.org (failed after 4 attempts)`,
        submissions: 4,
      },
      {
        failure: 'no response headers before the deadline',
        respond: (init: RequestInit | undefined) => untilAborted(init?.signal),
        message: BUDGET_MESSAGE,
        submissions: 2,
      },
      {
        failure: 'a response body stalled past the deadline',
        respond: async (init: RequestInit | undefined) =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('['));
                init?.signal?.addEventListener(
                  'abort',
                  () => controller.error(init.signal?.reason),
                  { once: true },
                );
              },
            }),
            { status: 200 },
          ),
        message: BUDGET_MESSAGE,
        submissions: 2,
      },
    ])(
      'fails $failure as retryable upstream_error inside the call budget',
      async ({ respond, message, submissions }) => {
        nominatimFetch(respond);
        const err = await settledWireError();

        expect(err.data.reason).toBe('upstream_error');
        expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
        expect(err.data.retryable).toBe(true);
        expect(err.data.recovery?.hint).toBe(recovery);
        // The service's own message — the attempt count, or the budget — is what the catch forwards.
        expect(err.message).toBe(message);
        expect(fetchStub).toHaveBeenCalledTimes(submissions);
      },
    );

    it('carries reason, retryable, and recovery on both surfaces', async () => {
      nominatimFetch(refusedOnNode);
      const err = await settledWireError();

      expect(err.data).toMatchObject({ reason: 'upstream_error', retryable: true });
      expect(err.data.recovery?.hint).toBe(recovery);
      expect(err.text).toContain(`Recovery: ${recovery}`);
      expect(err.text).toContain('(reason upstream_error · retryable');
    });

    /**
     * A caller cancellation is not Nominatim failing, and keeps its own shape. Read off the
     * handler's throw: the handler factory, and `runToolContract` after it, settle any failure
     * after an abort as `RequestCancelled`, so the envelope cannot show a remap here.
     */
    describe('caller cancellation', () => {
      const input = () => openstreetmapSearchPlaces.input.parse({ query: 'Seattle' });

      /** Starts the handler under `signal`, runs `drive` on the fake clock, returns the throw. */
      const handlerThrow = async (signal: AbortSignal, drive: () => Promise<void>) => {
        const ctx = createMockContext({
          tenantId: 't',
          signal,
          errors: openstreetmapSearchPlaces.errors,
        });
        const pending = captureThrown(openstreetmapSearchPlaces.handler(input(), ctx));
        await drive();
        return pending;
      };

      it('passes an abort while the request is in flight through as RequestCancelled', async () => {
        nominatimFetch((init) => untilAborted(init?.signal));
        const caller = new AbortController();
        const thrown = (await handlerThrow(caller.signal, async () => {
          await vi.advanceTimersByTimeAsync(1_000);
          caller.abort();
          await vi.advanceTimersByTimeAsync(1_000);
        })) as ContractError;

        expect(thrown).toBeInstanceOf(McpError);
        expect(thrown.code).toBe(JsonRpcErrorCode.RequestCancelled);
        expect(thrown.data).toMatchObject({ errorSource: 'FetchAborted' });
        expect(thrown.data.reason).toBeUndefined();
        expect(fetchStub).toHaveBeenCalledTimes(1);
      });

      // The same Timeout code as the request's own deadline, which is why the mapping keys on
      // the framework's errorSource rather than the code.
      it("passes the caller's own deadline through as a reasonless Timeout", async () => {
        nominatimFetch((init) => untilAborted(init?.signal));
        const caller = new AbortController();
        const thrown = (await handlerThrow(caller.signal, async () => {
          await vi.advanceTimersByTimeAsync(1_000);
          caller.abort(new DOMException('Caller deadline passed.', 'TimeoutError'));
          await vi.advanceTimersByTimeAsync(1_000);
        })) as ContractError;

        expect(thrown).toBeInstanceOf(McpError);
        expect(thrown.code).toBe(JsonRpcErrorCode.Timeout);
        expect(thrown.data).toMatchObject({ errorSource: 'FetchSignalTimeout' });
        expect(thrown.data.reason).toBeUndefined();
        expect(fetchStub).toHaveBeenCalledTimes(1);
      });

      it('passes an abort during the backoff after a refused attempt through as its reason', async () => {
        nominatimFetch(refusedOnNode);
        const caller = new AbortController();
        const thrown = await handlerThrow(caller.signal, async () => {
          // The first attempt fails at once; its backoff is 1,100 ms ± 25%.
          await vi.advanceTimersByTimeAsync(300);
          caller.abort();
          await vi.advanceTimersByTimeAsync(10_000);
        });

        expect(thrown).toBe(caller.signal.reason);
        expect(fetchStub).toHaveBeenCalledTimes(1);
      });
    });
  });

  /**
   * Regression for #59: both reproduction cases were deterministic bad input that the
   * published schema advertised as valid, so they cost a live Nominatim round trip
   * (four, before the retry fix) to learn what a `pattern` states up front.
   */
  describe('schema-level parameter validation (#59)', () => {
    /** The field paths a rejection is attributed to, so a failure names the offending input. */
    const rejectedPaths = (raw: Record<string, unknown>): string[] => {
      const parsed = openstreetmapSearchPlaces.input.safeParse(raw);
      expect(parsed.success).toBe(false);
      return parsed.error!.issues.map((issue) => issue.path.join('.'));
    };

    it('accepts every documented layer value', () => {
      for (const layer of ['address', 'poi', 'railway', 'natural', 'manmade']) {
        expect(openstreetmapSearchPlaces.input.parse({ query: 'Seattle', layer }).layer).toBe(
          layer,
        );
      }
    });

    it('accepts a comma-separated layer list, with or without spaces', () => {
      expect(
        openstreetmapSearchPlaces.input.parse({ query: 'Seattle', layer: 'address,poi' }).layer,
      ).toBe('address,poi');
      expect(
        openstreetmapSearchPlaces.input.parse({ query: 'Seattle', layer: 'address, poi' }).layer,
      ).toBe('address, poi');
    });

    it('rejects an undocumented layer value, naming the field', () => {
      for (const layer of ['bogus', 'address,bogus', 'addres']) {
        expect(rejectedPaths({ query: 'Seattle', layer })).toContain('layer');
      }
    });

    it('accepts both exclude token forms the tool itself emits', () => {
      const parsed = openstreetmapSearchPlaces.input.parse({
        query: 'coffee',
        exclude_place_ids: ['N13872184444', 'W555', 'R146656', '325649065'],
      });
      expect(parsed.exclude_place_ids).toHaveLength(4);
    });

    it('rejects a malformed exclude_place_ids entry, naming the offending index', () => {
      expect(rejectedPaths({ query: 'coffee', exclude_place_ids: ['garbage'] })).toContain(
        'exclude_place_ids.0',
      );
      expect(rejectedPaths({ query: 'coffee', exclude_place_ids: ['N123', 'W12x'] })).toContain(
        'exclude_place_ids.1',
      );
    });

    /**
     * #66: Nominatim discards a `countrycodes` token it cannot parse and answers HTTP
     * 200 with the search run unfiltered, so an alpha-3 code or a semicolon list
     * silently widened the query to the whole world while the response still echoed
     * the filter. There is no upstream rejection to remap — the pattern is the fix.
     */
    it('accepts an alpha-2 countrycodes list in either casing, spaced or not', () => {
      for (const countrycodes of ['us,ca', 'US', 'us, ca', 'us , ca', 'uS,Ca', '']) {
        expect(
          openstreetmapSearchPlaces.input.parse({ query: 'Paris', countrycodes }).countrycodes,
        ).toBe(countrycodes);
      }
    });

    /**
     * Nominatim skips an empty list element and applies the codes around it, so a
     * trailing, leading, or doubled comma must not be refused as a dropped filter.
     */
    it('accepts a list carrying an empty element, as Nominatim does', () => {
      for (const countrycodes of ['us,', ',us', 'us,,ca', 'us, ,ca']) {
        expect(
          openstreetmapSearchPlaces.input.parse({ query: 'Paris', countrycodes }).countrycodes,
        ).toBe(countrycodes);
      }
    });

    it('rejects a countrycodes value Nominatim would silently drop, naming the field', () => {
      for (const countrycodes of ['USA', 'us;fr', 'France', 'u', 'us,USA', 'us ca', 'zzzzzzzzzz']) {
        expect(rejectedPaths({ query: 'Paris', countrycodes })).toContain('countrycodes');
      }
    });

    /** A well-formed but non-existent code is Nominatim's to answer, not the schema's. */
    it('accepts a well-formed code for a country that does not exist', () => {
      expect(
        openstreetmapSearchPlaces.input.parse({ query: 'Paris', countrycodes: 'xx' }).countrycodes,
      ).toBe('xx');
    });

    it('leaves the structured country field free-form', () => {
      for (const country of ['USA', 'France', 'us']) {
        expect(openstreetmapSearchPlaces.input.parse({ city: 'Paris', country }).country).toBe(
          country,
        );
      }
    });

    /**
     * #133: a rejected value was answered with Zod's default message, the pattern source and
     * nothing else — 326 characters of per-letter classes for `layer`, never naming a layer.
     */
    it.each([
      [
        { countrycodes: 'USA' },
        'countrycodes: Expected ISO 3166-1 alpha-2 country codes in any casing, comma-separated ("us,ca") — not an alpha-3 code ("usa"), a country name, or a semicolon list.',
      ],
      [
        { layer: 'roads' },
        'layer: Expected one or more of address, poi, railway, natural, manmade, comma-separated, in any casing.',
      ],
      [
        { exclude_place_ids: ['relation/237385'] },
        'exclude_place_ids.0: Expected an OSM ref — N, W, or R plus the object id ("R237385") — or a bare Nominatim place_id ("325649065"); paths and URLs are not accepted here.',
      ],
    ])('rejects %j with the accepted forms, not the pattern (#133)', async (field, hint) => {
      const error = await wireError(openstreetmapSearchPlaces, { query: 'Seattle', ...field });
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.data.reason).toBe('invalid_arguments');
      expect(error.data.recovery?.hint).toBe(hint);
      expect(error.message).not.toContain('must match pattern');
      expect(error.text).not.toContain('must match pattern');
      expect(error.text).toContain(hint);
      expect(mockSearch).not.toHaveBeenCalled();
    });

    it('still accepts every form the three patterns accepted (#133)', () => {
      const parse = (field: Record<string, unknown>) =>
        openstreetmapSearchPlaces.input.parse({ query: 'Seattle', ...field });
      for (const countrycodes of ['us, ca', 'us,,ca', '']) {
        expect(parse({ countrycodes }).countrycodes).toBe(countrycodes);
      }
      for (const layer of ['ADDRESS, poi', '']) expect(parse({ layer }).layer).toBe(layer);
      for (const token of [' n123 ', '325649065', '']) {
        expect(parse({ exclude_place_ids: [token] }).exclude_place_ids).toEqual([token]);
      }
    });

    /**
     * #134: `language` was a bare string, so a value Nominatim cannot read — a language name,
     * a malformed token, a list with one such part — came back as a success in the local
     * language. The full form table runs on the advertised pattern (tool-surface.test.ts).
     */
    it.each([
      'English',
      '!!',
      'x-default',
      'etymology',
      'en;q=.5',
      'en ;q=0.5',
      'en,!!',
      'English,en',
      // #144: a POSIX encoding or modifier, and a script or region in a shape BCP 47 has none of.
      'en_US.UTF-8',
      'sr_RS@latin',
      'en_Us',
      'zh_HANT',
      'en_USA',
      'en_4190',
    ])('rejects the language %j before any request (#134, #144)', async (language) => {
      mockSearch.mockResolvedValue([richPlace]);
      const error = await wireError(openstreetmapSearchPlaces, { query: '東京タワー', language });
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.data.reason).toBe('invalid_arguments');
      expect(error.data.recovery?.hint).toBe(LANGUAGE_HINT);
      expect(error.text).toContain(LANGUAGE_HINT);
      expect(mockSearch).not.toHaveBeenCalled();
    });

    /** The tag reaches the service as given; the service sends Nominatim's spelling of it. */
    it.each([
      ['EN', 'EN'],
      ['es-419,es;q=0.9', 'es-419,es;q=0.9'],
      ['', undefined],
      ['   ', undefined],
      ['en_US;q=0.8,fr', 'en_US;q=0.8,fr'],
    ])('accepts the language %j and hands the service %j (#134, #144)', async (language, sent) => {
      mockSearch.mockResolvedValue([richPlace]);
      const result = await runToolContract(openstreetmapSearchPlaces, {
        query: '東京タワー',
        language,
      });
      expect(result.isError).not.toBe(true);
      expect(mockSearch.mock.calls[0]![0].language).toBe(sent);
    });

    /**
     * `language` carries no length limit, so the shared validator sees caller-sized text and
     * its cost is held linear. Measured in this thread's CPU time, never wall clock: each size
     * is timed beside a fresh baseline, a batch of calls per measurement, and the least growth
     * across the pairs is held under 4× linear, with each call at the largest size under 100 ms.
     * The input doubles, checked at each size before the next runs.
     *
     * Bun's regex engine runs 5–16× slower once a match's loop iterations pass a fixed depth, a
     * step that is still linear past it, so each shape that loops per part or subtag stops below
     * that step and starts low enough to span 32×. The depth shrinks as the pattern grows: in the
     * worker thread vitest runs Bun in, the `-x`, `_x`, and ` ,` runs step between 18,000 and
     * 20,000 characters, so those shapes stop at 9,984. The digit, space, and line-break runs
     * never reach it and carry the 64× span from 5k to 320k characters.
     */
    describe('language validation cost (#134, #144)', () => {
      /** Text one measurement spends, so a small input is timed over a batch of calls. */
      const BATCH_CHARS = 160_000;
      const PAIRS = 5;
      const repeated = (unit: string, chars: number) =>
        unit.repeat(Math.round(chars / unit.length));

      function cpuMicrosPerCall(language: string): number {
        const calls = Math.max(1, Math.round(BATCH_CHARS / language.length));
        const start = process.threadCpuUsage();
        for (let call = 0; call < calls; call++) nominatimLanguageInput.safeParse(language);
        const spent = process.threadCpuUsage(start);
        return (spent.user + spent.system) / calls;
      }

      it.each([
        {
          shape: 'a weight with a long digit run, then junk',
          make: (n: number) => `en;q=0.${repeated('1', n)}!`,
          baseChars: 5_000,
          maxChars: 320_000,
        },
        {
          shape: 'a long digit subtag, then junk',
          make: (n: number) => `en-${repeated('1', n)}!`,
          baseChars: 5_000,
          maxChars: 320_000,
        },
        {
          shape: 'an empty part with a long space run, then junk',
          make: (n: number) => `,${repeated(' ', n)}!`,
          baseChars: 5_000,
          maxChars: 320_000,
        },
        {
          shape: "'§1 x' runs ending '\\ny'",
          make: (n: number) => `${repeated('§1 x', n)}\ny`,
          baseChars: 5_000,
          maxChars: 320_000,
        },
        {
          shape: "'  \\r\\n' runs",
          make: (n: number) => repeated('  \r\n', n),
          baseChars: 5_000,
          maxChars: 320_000,
        },
        {
          shape: 'many comma parts',
          make: (n: number) => repeated('en,', n),
          baseChars: 625,
          maxChars: 20_000,
        },
        {
          shape: 'many weighted parts, then junk',
          make: (n: number) => `${repeated('en-US;q=0.5,', n)}!`,
          baseChars: 1_250,
          maxChars: 40_000,
        },
        {
          shape: 'many weights, the last one near-miss',
          make: (n: number) => `${repeated('en;q=1.0,', n)}en;q=.5`,
          baseChars: 2_500,
          maxChars: 80_000,
        },
        {
          shape: 'a long run of -x subtags, then junk',
          make: (n: number) => `en${repeated('-x', n)}!`,
          baseChars: 312,
          maxChars: 9_984,
        },
        {
          shape: 'a long run of _x suffixes, then junk',
          make: (n: number) => `en${repeated('_x', n)}!`,
          baseChars: 312,
          maxChars: 9_984,
        },
        {
          shape: 'a long run of _x in one - subtag, then junk',
          make: (n: number) => `en-${repeated('_x', n)}!`,
          baseChars: 5_000,
          maxChars: 320_000,
        },
        {
          shape: 'spaced empty parts, then junk',
          make: (n: number) => `${repeated(' ,', n)}!`,
          baseChars: 312,
          maxChars: 9_984,
        },
        // #144: parts carrying a `_` script and a `_` region of either shape, letters or digits.
        {
          shape: 'many script-and-region parts, then junk',
          make: (n: number) => `${repeated('zh_Hant_TW;q=0.5,es_419,', n)}!`,
          baseChars: 1_250,
          maxChars: 40_000,
        },
        {
          shape: 'a script and region, then a long run of _x suffixes, then junk',
          make: (n: number) => `zh_Hant_TW${repeated('_x', n)}!`,
          baseChars: 312,
          maxChars: 9_984,
        },
      ])(
        'stays linear over $shape',
        ({ make, baseChars, maxChars }) => {
          const base = make(baseChars);
          cpuMicrosPerCall(base);
          let largest = Number.POSITIVE_INFINITY;
          for (let chars = baseChars * 2; chars <= maxChars; chars *= 2) {
            const input = make(chars);
            let growth = Number.POSITIVE_INFINITY;
            for (let pair = 0; pair < PAIRS; pair++) {
              const baseline = cpuMicrosPerCall(base);
              const measured = cpuMicrosPerCall(input);
              growth = Math.min(growth, measured / baseline);
              if (chars === maxChars) largest = Math.min(largest, measured);
            }
            expect(growth, `${chars} characters`).toBeLessThan(4 * (chars / baseChars));
          }
          expect(largest, `µs per call at ${maxChars} characters`).toBeLessThan(100_000);
        },
        0,
      );
    });
  });

  describe('format', () => {
    it('renders result with all key fields', () => {
      const output = {
        results: [
          {
            place_id: 9999,
            osm_type: 'node' as const,
            osm_id: 240109189,
            lat: 47.6205,
            lon: -122.3493,
            display_name: 'Space Needle, Seattle, WA',
            name: 'Space Needle',
            category: 'man_made',
            type: 'tower',
            importance: 0.7,
          },
        ],
        total: 1,
        attribution: 'Data © OpenStreetMap contributors, ODbL 1.0',
      };
      const blocks = openstreetmapSearchPlaces.format!(output);
      expect(blocks[0]!.type).toBe('text');
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('Space Needle');
      expect(text).toContain('47.6205');
      expect(text).toContain('-122.3493');
      expect(text).toContain('9999');
      expect(text).toContain('N240109189');
      expect(text).toContain('man_made');
      expect(text).toContain('OpenStreetMap');
    });

    it('renders multiple results with total count', () => {
      const output = {
        results: [
          { place_id: 1, lat: 47.0, lon: -122.0, display_name: 'Place A' },
          { place_id: 2, lat: 48.0, lon: -123.0, display_name: 'Place B' },
        ],
        total: 2,
        attribution: 'Data © OpenStreetMap contributors, ODbL 1.0',
      };
      const blocks = openstreetmapSearchPlaces.format!(output);
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('2 results found');
      expect(text).toContain('Place A');
      expect(text).toContain('Place B');
    });

    it('renders importance at full precision, matching structuredContent (#28)', () => {
      const importance = 0.43883445952664873;
      const output = {
        results: [
          {
            place_id: 9999,
            lat: 47.6205,
            lon: -122.3493,
            display_name: 'Space Needle, Seattle, WA',
            importance,
          },
        ],
        total: 1,
        attribution: 'Data © OpenStreetMap contributors, ODbL 1.0',
      };
      const blocks = openstreetmapSearchPlaces.format!(output);
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain(`**Importance:** ${importance}`);
      expect(text).not.toContain('0.439');
    });

    it('renders the exhausted-walk empty result set without inventing rows (#35)', () => {
      const output = {
        results: [],
        total: 0,
        attribution: 'Data © OpenStreetMap contributors, ODbL 1.0',
      };
      const blocks = openstreetmapSearchPlaces.format!(output);
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('0 results found');
      expect(text).toContain('OpenStreetMap');
    });

    it('renders bounding box and extratags when present', () => {
      const output = {
        results: [
          {
            place_id: 1,
            lat: 47.0,
            lon: -122.0,
            display_name: 'Test Place',
            boundingbox: [46.9, 47.1, -122.1, -121.9] as [number, number, number, number],
            extratags: { website: 'https://example.com' },
          },
        ],
        total: 1,
        attribution: 'Data © OpenStreetMap contributors, ODbL 1.0',
      };
      const blocks = openstreetmapSearchPlaces.format!(output);
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('Bounding box');
      expect(text).toContain('website: https://example.com');
    });
  });
});
