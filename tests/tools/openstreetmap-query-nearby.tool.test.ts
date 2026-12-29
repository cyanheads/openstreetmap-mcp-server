/**
 * @fileoverview Tests for the openstreetmap-query-nearby tool.
 * @module tests/tools/openstreetmap-query-nearby.tool.test
 */

import { readFileSync } from 'node:fs';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import {
  createFetchMock,
  createMockContext,
  getEnrichment,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openstreetmapQueryNearby } from '@/mcp-server/tools/definitions/openstreetmap-query-nearby.tool.js';
import { initOverpassService } from '@/services/overpass/overpass-service.js';
import type {
  OverpassElement,
  OverpassPoi,
  OverpassResponse,
  OverpassResult,
} from '@/services/overpass/types.js';
import { contentText as textOf } from '../helpers/content.js';
import { pacerShed, wireError } from '../helpers/handler-error.js';
import { markdownText, quotedCodeSpans, quotedNotice } from '../helpers/markdown.js';
import { DASH_SPACE_GROUP, DICKS_FOLDED } from '../helpers/name-hint.js';

// --- service mock --------------------------------------------------------

const mockBuildAroundQuery = vi.fn<(params: unknown) => string>(
  () =>
    '[out:json][timeout:25];(node["amenity"="cafe"](around:1000,47.6,-122.3););out center tags;',
);
/** What the stubbed service ranks from: the point and every fallback text (#103, #113). */
const RANK_FROM = {
  lat: 47.6,
  lon: -122.3,
  centerQuery: '[out:json];center-only',
  uncontained: { query: '[out:json];uncontained', centerQuery: '[out:json];uncontained-center' },
};
const mockBuildAroundRankFrom = vi.fn<(params: unknown) => typeof RANK_FROM>(() => RANK_FROM);
const mockQuery =
  vi.fn<(ql: string, ctx: unknown, rankFrom?: unknown) => Promise<OverpassResult>>();
const mockNormalizeElements = vi.fn<(els: OverpassElement[]) => OverpassPoi[]>();

/** Set by the block that runs the real service end to end (#103); every other block stubs it. */
const serviceMode = vi.hoisted(() => ({ real: false }));

vi.mock('@/services/overpass/overpass-service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/overpass/overpass-service.js')>();
  return {
    ...actual,
    getOverpassService: () =>
      serviceMode.real
        ? actual.getOverpassService()
        : {
            buildAroundQuery: mockBuildAroundQuery,
            buildAroundRankFrom: mockBuildAroundRankFrom,
            query: mockQuery,
            normalizeElements: mockNormalizeElements,
          },
  };
});

/** The one endpoint the real service is pinned to; the stubbed blocks never reach it. */
vi.mock('@/config/server-config.js', () => ({
  getServerConfig: () => ({
    overpassBaseUrl: 'https://overpass.example/api/interpreter',
    overpassMaxConcurrency: 2,
    nominatimUserAgent: 'openstreetmap-mcp-server/test',
  }),
}));

// --- fixtures ------------------------------------------------------------

const mockElement: OverpassElement = {
  type: 'node',
  id: 111222333,
  lat: 47.6105,
  lon: -122.3442,
  tags: { amenity: 'cafe', name: 'Coffee House' },
};

/** As the service normalizes a ranked element: its measured distance, unrounded. */
const mockPoi: OverpassPoi = {
  osm_type: 'node',
  osm_id: 111222333,
  lat: 47.6105,
  lon: -122.3442,
  distance_meters: 1214.6849,
  name: 'Coffee House',
  tags: { amenity: 'cafe', name: 'Coffee House' },
};

const mockResponse: OverpassResponse = {
  version: 0.6,
  osm3s: { timestamp_osm_base: '2025-01-01T00:00:00Z' },
  elements: [mockElement],
};

/** Overpass states the cause of a 5xx in the same `Error:` shape as a 400. */
const OVERPASS_504_BODY = [
  '<p>The data included in this document is from www.openstreetmap.org.</p>',
  '<p><strong style="color:#FF0000">Error</strong>: runtime error: Dispatcher_Client::request_read_and_idx::timeout. Probably the server is overloaded. </p>',
].join('\n');

/** A 5xx from a proxy in front of Overpass — no error line to extract. */
const NON_OVERPASS_5XX_BODY =
  '<html><head><title>502 Bad Gateway</title></head><body><center><h1>502 Bad Gateway</h1></center><hr><center>nginx</center></body></html>';

/** A valid around query the error-path cases send, so only the service mock varies. */
const CAFE_NEARBY = { lat: 47.6, lon: -122.3, amenity: 'cafe' };

/** The notice a result ranked by bounding-box center carries (#103 with #107). */
const CENTER_RANKED =
  "Distances for ways and relations were measured to their bounding-box center because the geometry response passed the server's 64 MiB read ceiling.";

/** The notice a result answered without the containment arm carries (#113). */
const CONTAINMENT_UNCHECKED =
  'Areas containing the point were not checked because the Overpass endpoint could not run the area lookup; an area around the point is listed only where its outline lies within radius_meters.';

/** The caveat a confirmed-empty nearby result carries when relations were searched (#150). */
const RELATION_AREA_CAVEAT =
  'A containing relation without an Overpass area (typically an unnamed multipolygon; Overpass builds relation areas only for named multipolygon, boundary, or admin_level relations, or postal_code/addr:postcode) is found only when its outline lies within radius_meters.';

// -------------------------------------------------------------------------

describe('openstreetmapQueryNearby', () => {
  beforeEach(() => {
    mockBuildAroundQuery.mockReset().mockReturnValue('[out:json]');
    mockBuildAroundRankFrom.mockReset().mockReturnValue(RANK_FROM);
    mockQuery.mockReset().mockResolvedValue(mockResponse);
    mockNormalizeElements.mockReset().mockReturnValue([mockPoi]);
  });

  describe('argument aliases (#110)', () => {
    const canonical = {
      lat: 30.83,
      lon: 120.91,
      radius_meters: 800,
      tag_key: 'highway',
      tag_value: 'bus_stop',
    };
    const aliases = {
      latitude: 30.83,
      longitude: 120.91,
      radius_m: 800,
      tag_key: 'highway',
      tag_value: 'bus_stop',
    };

    it('accepts aliases through parsing, handler and both output surfaces', async () => {
      const result = await runToolContract(openstreetmapQueryNearby, aliases as never);
      expect(result.isError).not.toBe(true);
      expect(mockBuildAroundQuery).toHaveBeenCalledWith(
        expect.objectContaining({
          lat: 30.83,
          lon: 120.91,
          radiusMeters: 800,
        }),
      );
      expect(result.structuredContent).toMatchObject({ elements: [{ osm_id: 111222333 }] });
      expect(textOf(result.content)).toContain('Coffee House');
    });

    it.each([
      ...Object.entries({ latitude: 'lat', longitude: 'lon', radius_m: 'radius_meters' }).flatMap(
        ([alias, key]) => [
          { ...canonical, [alias]: canonical[key as keyof typeof canonical] },
          { ...canonical, [alias]: -1 },
        ],
      ),
      ...['radius', 'tag', 'tags', 'invented_key'].map((key) => ({ ...canonical, [key]: 123 })),
      { ...aliases, latitude: 91 },
      { ...aliases, longitude: 181 },
      { ...aliases, radius_m: 0 },
      { ...aliases, radius_m: 50001 },
    ])('rejects collisions, unknown keys and invalid alias values: %j', async (raw) => {
      const result = await runToolContract(openstreetmapQueryNearby, raw as never);
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.InvalidParams },
      });
      expect(textOf(result.content)).toContain('Invalid arguments');
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it.each([
      { count: 0, offset: 0 },
      { count: 1, offset: 1 },
      { count: 501, offset: 0 },
    ])('preserves alias result boundaries: %j', async ({ count, offset }) => {
      mockNormalizeElements.mockReturnValue(
        Array.from({ length: count }, (_, i) => ({ ...mockPoi, osm_id: i + 1 })),
      );
      const result = await runToolContract(openstreetmapQueryNearby, {
        ...aliases,
        offset,
        limit: 500,
      } as never);
      expect(result.isError).not.toBe(true);
      const returned = Math.min(500, Math.max(0, count - offset));
      expect(result.structuredContent).toMatchObject({ elements: expect.any(Array) });
      expect((result.structuredContent as { elements: unknown[] }).elements).toHaveLength(returned);
      expect(textOf(result.content)).toContain(
        count === 0 ? 'No highway=bus_stop features found' : offset > 0 ? 'past the end' : '500',
      );
    });

    it('keeps canonical arguments and defaults through the contract pipeline', async () => {
      const result = await runToolContract(openstreetmapQueryNearby, {
        lat: 30.83,
        lon: 120.91,
        radius_meters: 800,
        tag_key: 'highway',
        tag_value: 'bus_stop',
      });
      expect(result.isError).not.toBe(true);
      expect(mockBuildAroundQuery).toHaveBeenCalledWith(
        expect.objectContaining({
          lat: 30.83,
          lon: 120.91,
          radiusMeters: 800,
        }),
      );
      expect(result.structuredContent).toMatchObject({ elements: [{ osm_id: 111222333 }] });
      expect(textOf(result.content)).toContain('Coffee House');
    });
  });

  describe('happy path — amenity shortcut', () => {
    it('returns nearby features for amenity query', async () => {
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryNearby.errors });
      const input = openstreetmapQueryNearby.input.parse({
        lat: 47.6,
        lon: -122.3,
        amenity: 'cafe',
      });
      const result = await openstreetmapQueryNearby.handler(input, ctx);

      expect(result.elements).toHaveLength(1);
      expect(result.elements[0]).toMatchObject({
        osm_type: 'node',
        osm_id: 111222333,
        lat: 47.6105,
        lon: -122.3442,
        name: 'Coffee House',
      });
      expect(result.data_timestamp).toBe('2025-01-01T00:00:00Z');
      expect(result.attribution).toContain('OpenStreetMap');
      // The service's measurement, rounded to one decimal.
      expect(result.elements[0]!.distance_meters).toBe(1214.7);

      const enrichment = getEnrichment(ctx);
      expect(enrichment.effectiveTag).toBe('amenity=cafe');
      expect(enrichment.totalFound).toBe(1);
      expect(enrichment.truncated).toBe(false);
      expect(enrichment.notice).toBeUndefined();
    });

    /**
     * #37: a failover means the answer may not have come from the primary, so the
     * serving endpoint has to reach the agent. The service names it by origin alone
     * before it gets here (#91) — a provider's key must not ride along into
     * enrichment.
     */
    it('surfaces the serving endpoint reported by the service', async () => {
      mockQuery.mockResolvedValue({
        ...mockResponse,
        servedBy: 'https://overpass.mirror.example',
      });
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryNearby.errors });
      const input = openstreetmapQueryNearby.input.parse({
        lat: 47.6,
        lon: -122.3,
        amenity: 'cafe',
      });
      await openstreetmapQueryNearby.handler(input, ctx);

      expect(getEnrichment(ctx).servingEndpoint).toBe('https://overpass.mirror.example');
    });

    it('passes correct parameters to buildAroundQuery', async () => {
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryNearby.errors });
      const input = openstreetmapQueryNearby.input.parse({
        lat: 47.6,
        lon: -122.3,
        amenity: 'hospital',
        radius_meters: 2000,
        element_types: ['node', 'way', 'relation'],
        timeout_seconds: 30,
      });
      await openstreetmapQueryNearby.handler(input, ctx);
      expect(mockBuildAroundQuery).toHaveBeenCalledWith({
        lat: 47.6,
        lon: -122.3,
        radiusMeters: 2000,
        tagKey: 'amenity',
        tagValue: 'hospital',
        elementTypes: ['node', 'way', 'relation'],
        timeoutSeconds: 30,
      });
    });

    it('asks the service to rank from the query point, with its fallbacks (#103, #113)', async () => {
      mockBuildAroundQuery.mockReturnValue('[out:json];around-ql');
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryNearby.errors });
      const input = openstreetmapQueryNearby.input.parse({
        lat: 47.6,
        lon: -122.3,
        amenity: 'cafe',
      });
      await openstreetmapQueryNearby.handler(input, ctx);
      // Both builders get the same parameters, so every fallback runs the same match.
      expect(mockBuildAroundRankFrom.mock.calls).toEqual(mockBuildAroundQuery.mock.calls);
      expect(mockBuildAroundRankFrom).toHaveBeenCalledTimes(1);
      expect(mockQuery).toHaveBeenCalledWith('[out:json];around-ql', ctx, RANK_FROM);
    });
  });

  /**
   * #114: the default searched nodes and ways, so a park, lake, or reserve mapped as a
   * multipolygon relation never matched a call that left element_types out, and nothing said so.
   */
  describe('element_types default (#114)', () => {
    const PARK = { lat: 47.6573, lon: -122.4057, radius_meters: 500, tag_key: 'leisure' };

    it('searches nodes, ways, and relations when element_types is omitted', async () => {
      await runToolContract(openstreetmapQueryNearby, PARK);
      await runToolContract(openstreetmapQueryNearby, {
        ...PARK,
        element_types: ['node', 'way', 'relation'],
      });
      const [omitted, explicit] = mockBuildAroundQuery.mock.calls;
      expect(omitted).toEqual(explicit);
      expect(omitted?.[0]).toMatchObject({ elementTypes: ['node', 'way', 'relation'] });
    });

    it('leaves relations out when element_types is ["node", "way"]', async () => {
      await runToolContract(openstreetmapQueryNearby, { ...PARK, element_types: ['node', 'way'] });
      expect(mockBuildAroundQuery.mock.calls[0]?.[0]).toMatchObject({
        elementTypes: ['node', 'way'],
      });
    });
  });

  describe('happy path — tag_key/tag_value', () => {
    it('uses tag_key and tag_value when amenity is absent', async () => {
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryNearby.errors });
      const input = openstreetmapQueryNearby.input.parse({
        lat: 47.6,
        lon: -122.3,
        tag_key: 'leisure',
        tag_value: 'park',
      });
      await openstreetmapQueryNearby.handler(input, ctx);
      expect(mockBuildAroundQuery).toHaveBeenCalledWith(
        expect.objectContaining({ tagKey: 'leisure', tagValue: 'park' }),
      );
    });
  });

  describe('truncation', () => {
    it('marks result as truncated when Overpass returns more than the limit', async () => {
      const pois: OverpassPoi[] = Array.from({ length: 25 }, (_, i) => ({
        osm_type: 'node',
        osm_id: i + 1,
        tags: { amenity: 'cafe' },
      }));
      mockNormalizeElements.mockReturnValue(pois);

      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryNearby.errors });
      const input = openstreetmapQueryNearby.input.parse({
        lat: 47.6,
        lon: -122.3,
        amenity: 'cafe',
        limit: 20,
      });
      const result = await openstreetmapQueryNearby.handler(input, ctx);

      expect(result.elements).toHaveLength(20);
      const enrichment = getEnrichment(ctx);
      expect(enrichment.totalFound).toBe(25);
      expect(enrichment.truncated).toBe(true);
    });
  });

  /**
   * The service measures each feature to its nearest point (#103) — a park containing the
   * point at 0 while its bounding-box center sits a kilometre away — so the tool ranks by that
   * measurement and never by `lat`/`lon`, which stay the center.
   */
  describe('distance ranking', () => {
    const center = { lat: 47.6588, lon: -122.4056 };
    const poi = (
      osm_id: number,
      name: string,
      lat: number,
      distance_meters?: number,
    ): OverpassPoi => ({
      osm_type: osm_id > 100 ? 'relation' : 'node',
      osm_id,
      lat,
      lon: -122.4056,
      ...(distance_meters !== undefined && { distance_meters }),
      name,
      tags: { leisure: 'park' },
    });

    it('sorts nearest-first by the measured distance, not by the coordinates it returns', async () => {
      const far = poi(1, 'Far', 47.6591, 245.04);
      const near = poi(2, 'Near', 47.65882, 1.62);
      // Its center lies 1.1 km away; the point is inside it.
      const park = poi(4874562, 'Discovery Park', 47.6688, 0);
      mockNormalizeElements.mockReturnValue([far, near, park]);

      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryNearby.errors });
      const input = openstreetmapQueryNearby.input.parse({ ...center, tag_key: 'leisure' });
      const result = await openstreetmapQueryNearby.handler(input, ctx);

      expect(result.elements.map((e) => [e.name, e.lat, e.distance_meters])).toEqual([
        ['Discovery Park', 47.6688, 0],
        ['Near', 47.65882, 1.6],
        ['Far', 47.6591, 245],
      ]);
    });

    it('truncates AFTER sorting, so limit keeps the nearest N (not the lowest element IDs)', async () => {
      // The nearest feature has the HIGHEST element ID — worst case for id-order truncation.
      mockNormalizeElements.mockReturnValue([
        poi(10, 'Furthest', 47.664, 520),
        poi(20, 'B', 47.663, 410),
        poi(30, 'C', 47.662, 300),
        poi(40, 'D', 47.661, 190),
        poi(50, 'Nearest', 47.659, 20),
      ]);

      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryNearby.errors });
      const input = openstreetmapQueryNearby.input.parse({
        ...center,
        tag_key: 'leisure',
        limit: 2,
      });
      const result = await openstreetmapQueryNearby.handler(input, ctx);

      const enrichment = getEnrichment(ctx);
      expect(enrichment.totalFound).toBe(5);
      expect(enrichment.truncated).toBe(true);
      expect(result.elements.map((e) => e.name)).toEqual(['Nearest', 'D']);
    });

    it('places a feature the service could not measure last, with no distance from its center', async () => {
      // A relation that arrived without geometry: a center, but no measurement.
      const unmeasured = poi(200, 'Unmeasured', 47.6588);
      const measured = poi(1, 'Measured', 47.6599, 122.4);
      mockNormalizeElements.mockReturnValue([unmeasured, measured]);

      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryNearby.errors });
      const input = openstreetmapQueryNearby.input.parse({ ...center, tag_key: 'leisure' });
      const result = await openstreetmapQueryNearby.handler(input, ctx);

      expect(result.elements.map((e) => [e.name, e.distance_meters])).toEqual([
        ['Measured', 122.4],
        ['Unmeasured', undefined],
      ]);
      expect(result.elements[1]).toMatchObject({ lat: 47.6588, lon: -122.4056 });
    });
  });

  describe('enrichment', () => {
    it('echoes effective tag via enrichment', async () => {
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryNearby.errors });
      const input = openstreetmapQueryNearby.input.parse({
        lat: 47.6,
        lon: -122.3,
        tag_key: 'leisure',
        tag_value: 'park',
      });
      await openstreetmapQueryNearby.handler(input, ctx);
      expect(getEnrichment(ctx).effectiveTag).toBe('leisure=park');
    });

    it('sets notice when no results are returned', async () => {
      mockNormalizeElements.mockReturnValue([]);
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryNearby.errors });
      const input = openstreetmapQueryNearby.input.parse({
        lat: 47.6,
        lon: -122.3,
        amenity: 'atm',
      });
      await openstreetmapQueryNearby.handler(input, ctx);
      const enrichment = getEnrichment(ctx);
      expect(enrichment.effectiveTag).toBe('amenity=atm');
      expect(enrichment.notice).toContain('No amenity=atm features found');
    });

    /**
     * A result the service ranked by center, because the geometry response passed the read
     * ceiling, says so in the one notice the page carries, after whatever else it says. The
     * notice alone on a page of matches is pinned end to end, in the read-ceiling block below.
     */
    describe('center-ranked result', () => {
      beforeEach(() => {
        mockQuery.mockResolvedValue({ ...mockResponse, rankedByCenter: true });
      });

      it.each([
        {
          after: 'the stray-amenity hint, without replacing it',
          input: { amenity: 'museum' },
          pois: [mockPoi],
          before:
            'In OpenStreetMap this category is tagged tourism=museum, not amenity=museum; retry with tag_key "tourism" and tag_value "museum".',
        },
        {
          after: 'the past-end paging notice',
          input: { tag_key: 'highway', offset: 5 },
          pois: [mockPoi],
          before:
            'Offset 5 is past the end of the result set: 1 highway feature matched within 1000m, which fit in one page of 20. Retry with offset 0.',
        },
        {
          after: 'the empty-result notice',
          input: { tag_key: 'highway' },
          pois: [],
          before: `No highway features found within 1000m. Try a larger radius_meters, a different tag, or verify the coordinates. ${RELATION_AREA_CAVEAT}`,
        },
      ])('follows $after', async ({ input, pois, before }) => {
        mockNormalizeElements.mockReturnValue(pois);
        const result = await runToolContract(openstreetmapQueryNearby, {
          lat: 47.6,
          lon: -122.3,
          ...input,
        });
        expect((result.structuredContent as { notice?: string }).notice).toBe(
          `${before} ${CENTER_RANKED}`,
        );
      });

      it('adds nothing to a result ranked by nearest point', async () => {
        mockQuery.mockResolvedValue(mockResponse);
        const result = await runToolContract(openstreetmapQueryNearby, {
          lat: 47.6,
          lon: -122.3,
          tag_key: 'highway',
        });
        expect(result.structuredContent).not.toHaveProperty('notice');
      });
    });

    /**
     * #113: the containment arm reads the area database, whose freshness the endpoint reports
     * as `timestamp_areas_base` only on a query that ran it; a result answered without the arm
     * says areas around the point went unchecked, after whatever else the notice says.
     */
    describe('containment check (#113)', () => {
      it('reports the freshness of the area database the check read, on both surfaces', async () => {
        mockQuery.mockResolvedValue({
          ...mockResponse,
          osm3s: {
            timestamp_osm_base: '2026-11-05T08:17:12Z',
            timestamp_areas_base: '2026-11-05T01:38:07Z',
          },
        });
        const result = await runToolContract(openstreetmapQueryNearby, {
          lat: 47.6,
          lon: -122.3,
          tag_key: 'leisure',
        });
        expect(result.structuredContent).toMatchObject({
          areasTimestamp: '2026-11-05T01:38:07Z',
          data_timestamp: '2026-11-05T08:17:12Z',
        });
        expect(markdownText(textOf(result.content))).toContain(
          'Areas Data As Of: 2026-11-05T01:38:07Z',
        );
      });

      it('omits areasTimestamp when the endpoint reported none', async () => {
        const result = await runToolContract(openstreetmapQueryNearby, {
          lat: 47.6,
          lon: -122.3,
          tag_key: 'leisure',
        });
        expect(result.structuredContent).not.toHaveProperty('areasTimestamp');
        expect(textOf(result.content)).not.toContain('Areas Data As Of');
      });

      it.each([
        { page: 'a page of matches', pois: [mockPoi], rankedByCenter: false, before: '' },
        {
          page: 'an empty page',
          pois: [],
          rankedByCenter: false,
          before:
            'No leisure features found within 1000m. Try a larger radius_meters, a different tag, or verify the coordinates. ',
        },
        {
          page: 'a page ranked by center',
          pois: [mockPoi],
          rankedByCenter: true,
          before: `${CENTER_RANKED} `,
        },
      ])('says areas went unchecked on $page', async ({ pois, rankedByCenter, before }) => {
        mockNormalizeElements.mockReturnValue(pois);
        mockQuery.mockResolvedValue({
          ...mockResponse,
          containmentUnchecked: true,
          ...(rankedByCenter ? { rankedByCenter: true as const } : {}),
        });
        const result = await runToolContract(openstreetmapQueryNearby, {
          lat: 47.6,
          lon: -122.3,
          tag_key: 'leisure',
        });
        const notice = `${before}${CONTAINMENT_UNCHECKED}`;
        expect((result.structuredContent as { notice?: string }).notice).toBe(notice);
        expect(textOf(result.content)).toContain(`> ${notice}`);
      });
    });
  });

  /**
   * #124: a primary feature key or value sent capitalized or spaced names its conventional
   * spelling in `notice`, composed the way the stray-amenity hint is (#84). Which spellings
   * draw it is `tagRetryHint`'s table (openstreetmap-tag-hint.test.ts); these prove the wiring.
   */
  describe('primary-key spelling hint (#124)', () => {
    const HOSPITAL_HINT =
      'OpenStreetMap writes primary feature keys and their values in lowercase with underscores, and tags match exactly; retry with amenity=hospital.';

    it('carries the hint alone on a page of matches, querying the spelling as sent', async () => {
      const result = await runToolContract(openstreetmapQueryNearby, {
        lat: 47.6,
        lon: -122.3,
        radius_meters: 3000,
        amenity: 'Hospital',
      });
      expect(result.structuredContent).toMatchObject({
        elements: [{ osm_id: 111222333 }],
        effectiveTag: 'amenity=Hospital',
        totalFound: 1,
        truncated: false,
        notice: HOSPITAL_HINT,
      });
      expect(textOf(result.content)).toContain(`> ${HOSPITAL_HINT}`);
      expect(markdownText(textOf(result.content))).toContain('Tag Filter: amenity=Hospital');
      expect(mockBuildAroundQuery).toHaveBeenCalledWith(
        expect.objectContaining({ tagKey: 'amenity', tagValue: 'Hospital' }),
      );
    });

    it('replaces the generic advice on an empty page', async () => {
      mockNormalizeElements.mockReturnValue([]);
      const result = await runToolContract(openstreetmapQueryNearby, {
        lat: 47.6,
        lon: -122.3,
        radius_meters: 500,
        amenity: 'fast food',
      });
      const notice = `No amenity=fast food features found within 500m. OpenStreetMap writes primary feature keys and their values in lowercase with underscores, and tags match exactly; retry with amenity=fast_food. ${RELATION_AREA_CAVEAT}`;
      expect(result.structuredContent).toMatchObject({ elements: [], totalFound: 0, notice });
      expect(textOf(result.content)).toContain(`> ${notice}`);
      expect(textOf(result.content)).not.toContain('Try a larger radius_meters');
    });

    it('follows the past-end paging notice', async () => {
      const result = await runToolContract(openstreetmapQueryNearby, {
        lat: 47.6,
        lon: -122.3,
        tag_key: 'Amenity',
        offset: 5,
      });
      const notice =
        'Offset 5 is past the end of the result set: 1 Amenity feature matched within 1000m, which fit in one page of 20. Retry with offset 0. OpenStreetMap writes primary feature keys and their values in lowercase with underscores, and tags match exactly; retry with amenity.';
      expect(result.structuredContent).toMatchObject({ elements: [], totalFound: 1, notice });
      expect(textOf(result.content)).toContain(`> ${notice}`);
    });

    it('keeps the center-distance and containing-areas sentences after it', async () => {
      mockQuery.mockResolvedValue({
        ...mockResponse,
        rankedByCenter: true as const,
        containmentUnchecked: true as const,
      });
      const result = await runToolContract(openstreetmapQueryNearby, {
        lat: 47.6,
        lon: -122.3,
        amenity: 'Hospital',
      });
      const notice = `${HOSPITAL_HINT} ${CENTER_RANKED} ${CONTAINMENT_UNCHECKED}`;
      expect((result.structuredContent as { notice?: string }).notice).toBe(notice);
      expect(textOf(result.content)).toContain(`> ${notice}`);
    });

    it('adds nothing for a free-text key, which is case-sensitive', async () => {
      const filters = [{ key: 'brand', value: 'Starbucks' }];
      const page = await runToolContract(openstreetmapQueryNearby, {
        lat: 47.6,
        lon: -122.3,
        radius_meters: 800,
        amenity: 'cafe',
        filters,
      });
      expect(page.structuredContent).toMatchObject({
        effectiveTag: 'amenity=cafe, brand=Starbucks',
      });
      expect(page.structuredContent).not.toHaveProperty('notice');

      mockNormalizeElements.mockReturnValue([]);
      const empty = await runToolContract(openstreetmapQueryNearby, {
        lat: 47.6,
        lon: -122.3,
        radius_meters: 800,
        amenity: 'cafe',
        filters,
      });
      const notice = `No amenity=cafe, brand=Starbucks features found within 800m. Try a larger radius_meters, a different tag, or verify the coordinates. ${RELATION_AREA_CAVEAT}`;
      expect(empty.structuredContent).toMatchObject({ notice });
      expect(textOf(empty.content)).toContain(`> ${notice}`);
    });
  });

  /**
   * #136, #154: an exact name that matched nothing gets a name search to run, each route a line of
   * its own that `content[]` prints as one code span (double-backticked when the apostrophe class
   * carries U+0060 `` ` ``). Which entries draw it, the box arithmetic, and the folding/escaping
   * are `nameSearchHint`'s table (openstreetmap-name-hint.test.ts); these prove the wiring, one
   * case per branch.
   */
  describe('exact-name hint (#136, #154)', () => {
    const DICKS = {
      lat: 47.6205,
      lon: -122.3493,
      radius_meters: 3000,
      tag_key: 'name',
      tag_value: "Dick's Drive-In",
    };
    const SEARCH =
      '{"query":"Dick\'s Drive-In","viewbox":{"west":-122.3894,"south":47.5935,"east":-122.3092,"north":47.6475},"bounded":true}';
    const RAW = `[out:json][timeout:25];nwr["name"~"${DICKS_FOLDED}",i](47.5935,-122.3894,47.6475,-122.3092);out center tags;`;
    const HINT = `Exact equality on name compares the whole value, case-sensitively. Search by name with openstreetmap_search_places and these arguments, or match the value anywhere in name, in any case, with openstreetmap_query_raw and this query:\n${SEARCH}\n${RAW}`;

    /** Both surfaces carry `notice`, and each route reads back from `content[]` as one code span. */
    function expectNotice(result: Awaited<ReturnType<typeof runToolContract>>, notice: string) {
      expect((result.structuredContent as { notice?: string }).notice).toBe(notice);
      const text = textOf(result.content);
      expect(quotedNotice(text)).toBe(notice);
      expect(quotedCodeSpans(text)).toEqual([SEARCH, RAW]);
      expect(text).toContain(`\`${SEARCH}\``);
      expect(text).toContain(`\`\`${RAW}\`\``);
    }

    it("replaces the generic advice on the issue's call with both routes and places the relation-area caveat on a new line", async () => {
      mockNormalizeElements.mockReturnValue([]);
      const result = await runToolContract(openstreetmapQueryNearby, DICKS);
      expect(result.structuredContent).toMatchObject({ elements: [], totalFound: 0 });
      expectNotice(
        result,
        `No name=Dick's Drive-In features found within 3000m. ${HINT}\n${RELATION_AREA_CAVEAT}`,
      );
      expect(textOf(result.content)).not.toContain('Try a larger radius_meters');
    });

    it('follows the spelling hint (#124)', async () => {
      mockNormalizeElements.mockReturnValue([]);
      const result = await runToolContract(openstreetmapQueryNearby, {
        lat: DICKS.lat,
        lon: DICKS.lon,
        radius_meters: 3000,
        amenity: 'Fast Food',
        filters: [{ key: 'name', value: "Dick's Drive-In" }],
      });
      expectNotice(
        result,
        `No amenity=Fast Food, name=Dick's Drive-In features found within 3000m. OpenStreetMap writes primary feature keys and their values in lowercase with underscores, and tags match exactly; retry with amenity=fast_food, name=Dick's Drive-In. ${HINT}\n${RELATION_AREA_CAVEAT}`,
      );
    });

    it('puts the containing-areas sentence on a line after the routes', async () => {
      mockNormalizeElements.mockReturnValue([]);
      mockQuery.mockResolvedValue({ ...mockResponse, containmentUnchecked: true as const });
      const result = await runToolContract(openstreetmapQueryNearby, DICKS);
      expectNotice(
        result,
        `No name=Dick's Drive-In features found within 3000m. ${HINT}\n${CONTAINMENT_UNCHECKED}`,
      );
    });

    it('adds nothing to a page past the end', async () => {
      const result = await runToolContract(openstreetmapQueryNearby, { ...DICKS, offset: 5 });
      expect((result.structuredContent as { notice?: string }).notice).toBe(
        "Offset 5 is past the end of the result set: 1 name=Dick's Drive-In feature matched within 3000m, which fit in one page of 20. Retry with offset 0.",
      );
    });

    /** With no routes printed, a trailing sentence follows on the same line, after a space. */
    it.each([
      {
        page: 'a page past the end',
        input: { ...DICKS, offset: 5 },
        before:
          "Offset 5 is past the end of the result set: 1 name=Dick's Drive-In feature matched within 3000m, which fit in one page of 20. Retry with offset 0.",
      },
      {
        page: 'a page of matches after the spelling hint',
        input: {
          lat: DICKS.lat,
          lon: DICKS.lon,
          radius_meters: 3000,
          amenity: 'Fast Food',
          filters: [{ key: 'name', value: "Dick's Drive-In" }],
        },
        before:
          "OpenStreetMap writes primary feature keys and their values in lowercase with underscores, and tags match exactly; retry with amenity=fast_food, name=Dick's Drive-In.",
      },
    ])('keeps the containing-areas sentence on the line of $page', async ({ input, before }) => {
      mockQuery.mockResolvedValue({ ...mockResponse, containmentUnchecked: true as const });
      const result = await runToolContract(openstreetmapQueryNearby, input);
      const notice = `${before} ${CONTAINMENT_UNCHECKED}`;
      expect((result.structuredContent as { notice?: string }).notice).toBe(notice);
      expect(quotedNotice(textOf(result.content))).toBe(notice);
    });

    it.each([
      {
        filter: 'a list-item match on name',
        input: { ...DICKS, tag_value_match: 'list_item' as const },
        tag: "name∋Dick's Drive-In",
      },
      {
        filter: 'key existence on name',
        input: { lat: DICKS.lat, lon: DICKS.lon, radius_meters: 3000, tag_key: 'name' },
        tag: 'name',
      },
    ])('keeps the generic advice for $filter that matched nothing', async ({ input, tag }) => {
      mockNormalizeElements.mockReturnValue([]);
      const result = await runToolContract(openstreetmapQueryNearby, input);
      const notice = `No ${tag} features found within 3000m. Try a larger radius_meters, a different tag, or verify the coordinates. ${RELATION_AREA_CAVEAT}`;
      expect((result.structuredContent as { notice?: string }).notice).toBe(notice);
      const text = textOf(result.content);
      expect(quotedNotice(text)).toBe(notice);
      expect(quotedCodeSpans(text)).toEqual([]);
    });

    it('escapes parentheses and brackets while folding spaces in printed name-search raw queries (#153, #154)', async () => {
      mockNormalizeElements.mockReturnValue([]);
      const result = await runToolContract(openstreetmapQueryNearby, {
        lat: DICKS.lat,
        lon: DICKS.lon,
        radius_meters: 3000,
        tag_key: 'name',
        tag_value: 'HEYTEA (South Lake Union) [1]',
      });
      const expectedRaw = `[out:json][timeout:25];nwr["name"~"HEYTEA${DASH_SPACE_GROUP}\\\\(South${DASH_SPACE_GROUP}Lake${DASH_SPACE_GROUP}Union\\\\)${DASH_SPACE_GROUP}\\\\[1\\\\]",i](47.5935,-122.3894,47.6475,-122.3092);out center tags;`;
      expect((result.structuredContent as { notice?: string }).notice).toContain(expectedRaw);
      expect(quotedCodeSpans(textOf(result.content))).toContain(expectedRaw);
    });

    it('adds nothing to a page of matches', async () => {
      const result = await runToolContract(openstreetmapQueryNearby, DICKS);
      expect(result.structuredContent).toMatchObject({ totalFound: 1 });
      expect(result.structuredContent).not.toHaveProperty('notice');
    });
  });

  describe('joined-value hint composition and guards (#152)', () => {
    const center = { lat: 47.6205, lon: -122.3493, radius_meters: 3000 };

    it('composes tagHint, joinedHint, nameHint, and trailing in order with newline after nameHint', async () => {
      mockNormalizeElements.mockReturnValue([]);
      mockQuery.mockResolvedValue({ ...mockResponse, containmentUnchecked: true as const });
      const result = await runToolContract(openstreetmapQueryNearby, {
        ...center,
        tag_key: 'Amenity',
        tag_value: 'cafe, restaurant',
        filters: [{ key: 'name', value: "Dick's Drive-In" }],
      });
      const notice = (result.structuredContent as { notice?: string }).notice ?? '';
      const tagIdx = notice.indexOf('retry with amenity=cafe, restaurant');
      const joinedIdx = notice.indexOf(
        'Amenity=cafe, restaurant was matched as one literal string.',
      );
      const nameIdx = notice.indexOf('Exact equality on name compares the whole value');
      const trailingIdx = notice.indexOf(`\n${CONTAINMENT_UNCHECKED}`);
      expect(tagIdx).toBeGreaterThan(-1);
      expect(joinedIdx).toBeGreaterThan(tagIdx);
      expect(nameIdx).toBeGreaterThan(joinedIdx);
      expect(trailingIdx).toBeGreaterThan(nameIdx);
      expect(notice).not.toContain('cafe,_restaurant');
      expect(quotedNotice(textOf(result.content))).toBe(notice);
    });

    it('keeps trailing on the same line after joinedHint when nameHint is absent', async () => {
      mockNormalizeElements.mockReturnValue([]);
      mockQuery.mockResolvedValue({ ...mockResponse, containmentUnchecked: true as const });
      const result = await runToolContract(openstreetmapQueryNearby, {
        ...center,
        amenity: 'cafe, restaurant',
      });
      const notice = (result.structuredContent as { notice?: string }).notice ?? '';
      expect(notice).toContain('amenity=cafe, restaurant was matched as one literal string.');
      expect(notice).toContain(`["amenity"~"^(cafe|restaurant)$"]. ${CONTAINMENT_UNCHECKED}`);
      expect(notice).not.toContain('cafe,_restaurant');
      expect(quotedNotice(textOf(result.content))).toBe(notice);
    });

    it('suppresses joinedHint when uncheckedCandidates leaves empty unconfirmed', async () => {
      mockNormalizeElements.mockReturnValue([]);
      mockQuery.mockResolvedValue({ ...mockResponse, uncheckedCandidates: 2 });
      const result = await runToolContract(openstreetmapQueryNearby, {
        ...center,
        amenity: 'cafe,restaurant',
      });
      const notice = (result.structuredContent as { notice?: string }).notice ?? '';
      expect(notice).not.toContain('matched as one literal string');
      expect(notice).not.toContain(RELATION_AREA_CAVEAT);
      expect(notice).toContain('2 additional candidates across the antimeridian');
    });

    it('composes tagHint, joinedHint, literalWildcardHint, nameHint, and trailing in order (#158)', async () => {
      mockNormalizeElements.mockReturnValue([]);
      mockQuery.mockResolvedValue({ ...mockResponse, containmentUnchecked: true as const });
      const result = await runToolContract(openstreetmapQueryNearby, {
        ...center,
        tag_key: 'Amenity',
        tag_value: 'cafe, restaurant',
        filters: [
          { key: 'cuisine', value: '*' },
          { key: 'name', value: "Dick's Drive-In" },
        ],
      });
      const notice = (result.structuredContent as { notice?: string }).notice ?? '';
      const tagIdx = notice.indexOf('retry with amenity=cafe, restaurant');
      const joinedIdx = notice.indexOf(
        'Amenity=cafe, restaurant was matched as one literal string.',
      );
      const wildcardIdx = notice.indexOf(
        'cuisine=* was matched as a literal "*"; omit the value to match any cuisine.',
      );
      const nameIdx = notice.indexOf('Exact equality on name compares the whole value');
      const trailingIdx = notice.indexOf(`\n${CONTAINMENT_UNCHECKED}`);
      expect(tagIdx).toBeGreaterThan(-1);
      expect(joinedIdx).toBeGreaterThan(tagIdx);
      expect(wildcardIdx).toBeGreaterThan(joinedIdx);
      expect(nameIdx).toBeGreaterThan(wildcardIdx);
      expect(trailingIdx).toBeGreaterThan(nameIdx);
      expect(quotedNotice(textOf(result.content))).toBe(notice);
    });

    it('suppresses literalWildcardHint when uncheckedCandidates leaves empty unconfirmed (#158)', async () => {
      mockNormalizeElements.mockReturnValue([]);
      mockQuery.mockResolvedValue({ ...mockResponse, uncheckedCandidates: 2 });
      const result = await runToolContract(openstreetmapQueryNearby, {
        ...center,
        amenity: 'restaurant',
        filters: [{ key: 'cuisine', value: '*' }],
      });
      const notice = (result.structuredContent as { notice?: string }).notice ?? '';
      expect(notice).not.toContain('matched as a literal "*"');
      expect(notice).toContain('2 additional candidates across the antimeridian');
    });
  });

  describe('Overpass relation-area caveat (#150)', () => {
    it.each([
      { label: 'default element_types', element_types: undefined },
      { label: 'relation-only element_types', element_types: ['relation'] as const },
      { label: 'way+relation element_types', element_types: ['way', 'relation'] as const },
    ])(
      'discloses the Overpass relation-area rule on confirmed-empty nearby with $label',
      async ({ element_types }) => {
        mockNormalizeElements.mockReturnValue([]);
        const result = await runToolContract(openstreetmapQueryNearby, {
          lat: 47.24285571,
          lon: -121.84083003,
          tag_key: 'landuse',
          tag_value: 'forest',
          radius_meters: 500,
          ...(element_types ? { element_types: [...element_types] } : {}),
        });
        const notice = `No landuse=forest features found within 500m. Try a larger radius_meters, a different tag, or verify the coordinates. ${RELATION_AREA_CAVEAT}`;
        expect(result.structuredContent).toMatchObject({ elements: [], totalFound: 0, notice });
        expect(quotedNotice(textOf(result.content))).toBe(notice);
      },
    );

    it.each([
      { label: 'nodes only', element_types: ['node'] as const },
      { label: 'ways only', element_types: ['way'] as const },
      { label: 'nodes and ways', element_types: ['node', 'way'] as const },
    ])(
      'omits the relation-area caveat on confirmed-empty nearby when searching $label',
      async ({ element_types }) => {
        mockNormalizeElements.mockReturnValue([]);
        const result = await runToolContract(openstreetmapQueryNearby, {
          lat: 47.24285571,
          lon: -121.84083003,
          tag_key: 'landuse',
          tag_value: 'forest',
          radius_meters: 500,
          element_types: [...element_types],
        });
        const notice =
          'No landuse=forest features found within 500m. Try a larger radius_meters, a different tag, or verify the coordinates.';
        expect(result.structuredContent).toMatchObject({ elements: [], totalFound: 0, notice });
        expect(quotedNotice(textOf(result.content))).toBe(notice);
      },
    );

    it('omits the relation-area caveat when containmentUnchecked is set', async () => {
      mockNormalizeElements.mockReturnValue([]);
      mockQuery.mockResolvedValue({ ...mockResponse, containmentUnchecked: true as const });
      const result = await runToolContract(openstreetmapQueryNearby, {
        lat: 47.24285571,
        lon: -121.84083003,
        tag_key: 'landuse',
        tag_value: 'forest',
        radius_meters: 500,
      });
      const notice = (result.structuredContent as { notice?: string }).notice ?? '';
      expect(notice).toContain(CONTAINMENT_UNCHECKED);
      expect(notice).not.toContain(RELATION_AREA_CAVEAT);
    });

    it('discloses Overpass relation-area limits in tool description', () => {
      expect(openstreetmapQueryNearby.description).toContain('closed ways');
      expect(openstreetmapQueryNearby.description).toContain('unnamed multipolygon');
      expect(openstreetmapQueryNearby.description).toContain('radius_meters');
    });
  });

  /**
   * #128: a notice quotes the caller's tag chain, and `content[]` renders it through
   * `renderNoticeMarkdown`, so the quote reads back exactly what `structuredContent.notice`
   * holds. The renderer's value table lives at its seam (openstreetmap-markdown-escape.test.ts);
   * these prove the wiring, one case per notice branch that carries caller text.
   */
  describe('caller text in the notice (#128)', () => {
    it.each([
      {
        branch: 'the spelling hint alone on a page of matches',
        input: { amenity: '*Pub*' },
        pois: [mockPoi],
        notice:
          'OpenStreetMap writes primary feature keys and their values in lowercase with underscores, and tags match exactly; retry with amenity=*pub*.',
      },
      {
        branch: 'the empty-page notice',
        input: { radius_meters: 100, amenity: '*x*' },
        pois: [],
        notice: `No amenity=*x* features found within 100m. Try a larger radius_meters, a different tag, or verify the coordinates. ${RELATION_AREA_CAVEAT}`,
      },
      {
        branch: 'the empty-page notice and its spelling hint, across line breaks',
        input: { radius_meters: 100, amenity: 'x\n# heading\n- item' },
        pois: [],
        notice: `No amenity=x\n# heading\n- item features found within 100m. OpenStreetMap writes primary feature keys and their values in lowercase with underscores, and tags match exactly; retry with amenity=x_#_heading_-_item. ${RELATION_AREA_CAVEAT}`,
      },
      {
        branch: 'the stray-amenity hint, which names the value as sent',
        input: { amenity: 'Guest\r\n\r\nHouse' },
        pois: [mockPoi],
        notice:
          'In OpenStreetMap this category is tagged tourism=guest_house, not amenity=Guest\r\n\r\nHouse; retry with tag_key "tourism" and tag_value "guest_house".',
      },
      {
        branch: 'the past-end paging notice',
        input: { tag_key: 'leisure', filters: [{ key: 'name', value: '<b>x</b> `y`' }], offset: 5 },
        pois: [mockPoi],
        notice:
          'Offset 5 is past the end of the result set: 1 leisure, name=<b>x</b> `y` feature matched within 1000m, which fit in one page of 20. Retry with offset 0.',
      },
    ])('reads back $branch exactly', async ({ input, pois, notice }) => {
      mockNormalizeElements.mockReturnValue(pois);
      const result = await runToolContract(openstreetmapQueryNearby, {
        lat: 47.6,
        lon: -122.3,
        ...input,
      });
      expect((result.structuredContent as { notice?: string }).notice).toBe(notice);
      expect(quotedNotice(textOf(result.content))).toBe(notice.replace(/\r\n?/g, '\n'));
    });

    /**
     * The notice is the last field the handler enriches, so it closes the trailer; a field
     * after a rendered notice opening its own block is pinned at the renderer's seam.
     */
    it('renders a notice with no Markdown-active character as before, closing the trailer', async () => {
      mockNormalizeElements.mockReturnValue([]);
      const result = await runToolContract(openstreetmapQueryNearby, {
        lat: 47.6,
        lon: -122.3,
        radius_meters: 100,
        amenity: 'cafe',
      });
      const notice = `No amenity=cafe features found within 100m. Try a larger radius_meters, a different tag, or verify the coordinates. ${RELATION_AREA_CAVEAT}`;
      expect(result.structuredContent).toMatchObject({ notice });
      expect(textOf(result.content).endsWith(`\n> ${notice}`)).toBe(true);
    });
  });

  /**
   * Regression for #43: the handler substituted `new Date().toISOString()` when the
   * response carried no `osm3s`, presenting the moment of the call as the age of the
   * OSM extract — the most optimistic answer available, produced precisely when the
   * endpoint reported no freshness metadata at all.
   */
  describe('absent freshness metadata (#43)', () => {
    const center = { lat: 47.6, lon: -122.3, amenity: 'pharmacy' };

    it('omits data_timestamp when the response carries no osm3s block', async () => {
      mockQuery.mockResolvedValue({ version: 0.6, elements: [mockElement] });
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryNearby.errors });
      const input = openstreetmapQueryNearby.input.parse(center);
      const result = await openstreetmapQueryNearby.handler(input, ctx);
      expect(result.data_timestamp).toBeUndefined();
      expect('data_timestamp' in result).toBe(false);
    });

    /**
     * The service caches the raw response and the tool derives the timestamp per
     * call, so a fabricated value differed on every read of one cached entry — two
     * calls over identical data reporting two different freshness times.
     */
    it('stays absent across repeated calls over the same cached response', async () => {
      mockQuery.mockResolvedValue({ version: 0.6, elements: [mockElement] });
      const input = openstreetmapQueryNearby.input.parse(center);
      const first = await openstreetmapQueryNearby.handler(
        input,
        createMockContext({ tenantId: 'test', errors: openstreetmapQueryNearby.errors }),
      );
      const second = await openstreetmapQueryNearby.handler(
        input,
        createMockContext({ tenantId: 'test', errors: openstreetmapQueryNearby.errors }),
      );
      expect(first.data_timestamp).toBeUndefined();
      expect(second.data_timestamp).toBe(first.data_timestamp);
    });
  });

  describe('error paths', () => {
    it('throws invalid_tag when amenity and tag_key are combined', async () => {
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryNearby.errors });
      const input = openstreetmapQueryNearby.input.parse({
        lat: 47.6,
        lon: -122.3,
        amenity: 'cafe',
        tag_key: 'leisure',
        tag_value: 'park',
      });
      await expect(openstreetmapQueryNearby.handler(input, ctx)).rejects.toMatchObject({
        data: { reason: 'invalid_tag' },
      });
    });

    it('throws invalid_tag when neither amenity nor tag_key is provided', async () => {
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryNearby.errors });
      const input = openstreetmapQueryNearby.input.parse({ lat: 47.6, lon: -122.3 });
      await expect(openstreetmapQueryNearby.handler(input, ctx)).rejects.toMatchObject({
        data: { reason: 'invalid_tag' },
      });
    });

    it('treats a blank tag_value as key existence (#156)', async () => {
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryNearby.errors });
      const input = openstreetmapQueryNearby.input.parse({
        lat: 47.6,
        lon: -122.3,
        tag_key: 'leisure',
        tag_value: '',
      });
      await openstreetmapQueryNearby.handler(input, ctx);
      expect(getEnrichment(ctx).effectiveTag).toBe('leisure');
      expect(mockBuildAroundQuery).toHaveBeenCalledWith(
        expect.objectContaining({ tagKey: 'leisure' }),
      );
      expect(mockBuildAroundQuery.mock.calls[0]?.[0]).not.toHaveProperty('tagValue');
    });

    describe('missing coordinates point to openstreetmap_search_places (#159)', () => {
      it.each([
        { label: 'place name under unknown query key', args: { query: 'Space Needle, Seattle' } },
        { label: 'empty object', args: {} },
        { label: 'lat only', args: { lat: 47.6 } },
        { label: 'lon only', args: { lon: -122.3 } },
      ])(
        'rejects $label with invalid_arguments naming openstreetmap_search_places on every surface',
        async ({ args }) => {
          const result = await runToolContract(openstreetmapQueryNearby, args as never);
          expect(result.isError).toBe(true);
          const error = (
            result.structuredContent as {
              error: {
                code: number;
                message: string;
                data: { reason: string; recovery?: { hint?: string } };
              };
            }
          ).error;
          expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
          expect(error.data.reason).toBe('invalid_arguments');
          expect(error.message).toContain('openstreetmap_search_places');
          expect(error.data.recovery?.hint).toContain('openstreetmap_search_places');
          expect(textOf(result.content)).toContain('openstreetmap_search_places');
          expect(mockQuery).not.toHaveBeenCalled();
        },
      );

      it.each([
        {
          label: 'null lat',
          args: { lat: null, lon: -122.3, amenity: 'cafe' },
          field: 'lat',
          expected: 'null',
        },
        {
          label: 'empty string lat',
          args: { lat: '', lon: -122.3, amenity: 'cafe' },
          field: 'lat',
          expected: 'a string',
        },
        {
          label: 'non-numeric lat',
          args: { lat: 'abc', lon: -122.3, amenity: 'cafe' },
          field: 'lat',
          expected: 'a string',
        },
        {
          label: 'null lon',
          args: { lat: 47.6, lon: null, amenity: 'cafe' },
          field: 'lon',
          expected: 'null',
        },
        {
          label: 'both null',
          args: { lat: null, lon: null, amenity: 'cafe' },
          field: 'lat',
          expected: 'null',
        },
      ])(
        'preserves wrong-type rejection for $label (not converted to missing)',
        async ({ args, field, expected }) => {
          const result = await runToolContract(openstreetmapQueryNearby, args as never);
          expect(result.isError).toBe(true);
          const error = (
            result.structuredContent as {
              error: {
                code: number;
                data: {
                  reason: string;
                  issues: { code: string; path: (string | number)[] }[];
                  recovery?: { hint?: string };
                };
              };
            }
          ).error;
          expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
          expect(error.data.reason).toBe('invalid_arguments');
          expect(error.data.issues).toContainEqual(
            expect.objectContaining({ code: 'invalid_type', path: [field] }),
          );
          expect(error.data.recovery?.hint).toContain(`not ${expected}`);
          expect(mockQuery).not.toHaveBeenCalled();
        },
      );

      it('preserves string_as_number, inputAliases, and #156/#166 in combination', async () => {
        const strCoords = await runToolContract(openstreetmapQueryNearby, {
          lat: '47.6',
          lon: '-122.3',
          tag_key: 'shop',
          tag_value: '',
          tag_value_match: '',
          include_edit_info: true,
        } as never);
        expect(strCoords.isError).not.toBe(true);
        expect(mockBuildAroundQuery).toHaveBeenCalledWith(
          expect.objectContaining({
            lat: 47.6,
            lon: -122.3,
            tagKey: 'shop',
            includeEditInfo: true,
          }),
        );

        const aliased = await runToolContract(openstreetmapQueryNearby, {
          latitude: '47.6',
          longitude: '-122.3',
          amenity: 'cafe',
        } as never);
        expect(aliased.isError).not.toBe(true);
      });

      it('preserves advertised required, additionalProperties, anyOf, and search_places pointer on lat/lon', () => {
        const hook = (
          openstreetmapQueryNearby.input as unknown as {
            '~standard': {
              jsonSchema: { input: (o: { target: string }) => Record<string, unknown> };
            };
          }
        )['~standard'].jsonSchema.input;
        const schema = hook({ target: 'draft-2020-12' });
        expect(schema.type).toBe('object');
        expect(schema.required).toEqual(['lat', 'lon']);
        expect(schema.additionalProperties).toBe(false);
        expect(schema.anyOf).toEqual([
          { type: 'object', required: ['amenity'] },
          { type: 'object', required: ['tag_key'] },
        ]);
        const props = schema.properties as Record<string, { description?: string }>;
        expect(props.lat?.description).toContain('openstreetmap_search_places');
        expect(props.lon?.description).toContain('openstreetmap_search_places');
      });
    });

    it('propagates service errors', async () => {
      mockQuery.mockRejectedValue(new Error('Overpass unavailable'));
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryNearby.errors });
      const input = openstreetmapQueryNearby.input.parse({
        lat: 47.6,
        lon: -122.3,
        amenity: 'cafe',
      });
      await expect(openstreetmapQueryNearby.handler(input, ctx)).rejects.toThrow(
        'Overpass unavailable',
      );
    });

    it('remaps query_timeout service error to ctx.fail with recovery.hint populated', async () => {
      mockQuery.mockRejectedValue(
        new McpError(JsonRpcErrorCode.Timeout, 'Overpass query timed out: runtime error', {
          reason: 'query_timeout',
        }),
      );
      const err = await wireError(openstreetmapQueryNearby, CAFE_NEARBY, { tenantId: 'test' });
      expect(err.data.reason).toBe('query_timeout');
      expect(err.data.recovery?.hint).toBeDefined();
      expect(typeof err.data.recovery?.hint).toBe('string');
    });

    it('remaps rate_limited service error to ctx.fail with recovery.hint populated', async () => {
      mockQuery.mockRejectedValue(
        new McpError(
          JsonRpcErrorCode.ServiceUnavailable,
          'Overpass API returned HTTP 429 — all query slots occupied.',
          { reason: 'rate_limited' },
        ),
      );
      const err = await wireError(openstreetmapQueryNearby, CAFE_NEARBY, { tenantId: 'test' });
      expect(err.data.reason).toBe('rate_limited');
      expect(err.data.recovery?.hint).toBeDefined();
    });

    it('remaps result_too_large service error to ctx.fail with recovery.hint populated', async () => {
      mockQuery.mockRejectedValue(
        new McpError(
          JsonRpcErrorCode.ServiceUnavailable,
          'Overpass ran out of memory: runtime error',
          { reason: 'result_too_large' },
        ),
      );
      const err = await wireError(openstreetmapQueryNearby, CAFE_NEARBY, { tenantId: 'test' });
      expect(err.data.reason).toBe('result_too_large');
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
      const err = await wireError(openstreetmapQueryNearby, CAFE_NEARBY, { tenantId: 'test' });

      expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(err.data.reason).toBe('endpoints_unavailable');
      expect(err.message).toContain('connection refused');
      expect(err.data.recovery?.hint).toBe(
        openstreetmapQueryNearby.errors?.find((e) => e.reason === 'endpoints_unavailable')
          ?.recovery,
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
      const declared = openstreetmapQueryNearby.errors?.find(
        (e) => e.reason === 'endpoints_rejected',
      )?.recovery;
      expect(declared).toBeDefined();
      const err = await wireError(openstreetmapQueryNearby, CAFE_NEARBY, { tenantId: 'test' });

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
     * #90: a call whose wait for an Overpass slot ran out never left this server. The
     * framework's shed passes through untouched — `RateLimited` with `shedKind` and
     * `retryAfter` intact — and the declared hint reaches both surfaces.
     */
    it('passes a pacer_shed through as RateLimited with retryAfter and its declared hint', async () => {
      const shed = await pacerShed();
      mockQuery.mockRejectedValue(shed);
      const declared = openstreetmapQueryNearby.errors?.find(
        (e) => e.reason === 'pacer_shed',
      )?.recovery;
      expect(declared).toBeDefined();
      const err = await wireError(openstreetmapQueryNearby, CAFE_NEARBY, { tenantId: 'test' });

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

    it('remaps upstream_error service error to ctx.fail with recovery.hint populated', async () => {
      mockQuery.mockRejectedValue(
        new McpError(
          JsonRpcErrorCode.ServiceUnavailable,
          'Overpass reported an error: runtime error: Dispatcher_Client::request_read_and_idx::timeout',
          { reason: 'upstream_error' },
        ),
      );
      const err = await wireError(openstreetmapQueryNearby, CAFE_NEARBY, { tenantId: 'test' });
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
    const run = async (status: number, code: JsonRpcErrorCode, body?: string) => {
      mockQuery.mockRejectedValue(
        new McpError(code, `Overpass returned HTTP ${status}.`, {
          status,
          statusText: 'Error',
          ...(body === undefined ? {} : { body, responseBody: body }),
        }),
      );
      return wireError(openstreetmapQueryNearby, CAFE_NEARBY, { tenantId: 'test' });
    };

    it('maps 504 to overpass_gateway_timeout, keeping the Timeout code', async () => {
      const err = await run(504, JsonRpcErrorCode.Timeout);
      expect(err.data.reason).toBe('overpass_gateway_timeout');
      expect(err.code).toBe(JsonRpcErrorCode.Timeout);
      const hint = err.data.recovery?.hint;
      expect(hint).toContain('reduce radius_meters');
      expect(hint).toContain('timeout_seconds');
    });

    it('maps 502 to overpass_unavailable, keeping the ServiceUnavailable code', async () => {
      const err = await run(502, JsonRpcErrorCode.ServiceUnavailable);
      expect(err.data.reason).toBe('overpass_unavailable');
      expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      const hint = err.data.recovery?.hint;
      expect(hint).toContain('OSM_OVERPASS_BASE_URL');
      expect(hint).toContain('retry unchanged');
    });

    it('maps 503 to overpass_unavailable', async () => {
      expect((await run(503, JsonRpcErrorCode.ServiceUnavailable)).data?.reason).toBe(
        'overpass_unavailable',
      );
    });

    it('maps 500 to overpass_unavailable, keeping the ServiceUnavailable code', async () => {
      const err = await run(500, JsonRpcErrorCode.ServiceUnavailable);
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
        const declared = openstreetmapQueryNearby.errors?.find(
          (e) => e.reason === reason,
        )?.recovery;
        expect(declared).toBeDefined();
        const err = await run(status, code, 'upstream says later');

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
    // endpoints_rejected (#87). A reason-less status below 500 reaching the tool any
    // other way is not an availability problem, and is not relabelled as one.
    it('leaves a non-5xx status the contract does not cover untouched', async () => {
      const err = await run(403, JsonRpcErrorCode.Forbidden);
      expect(err.data?.reason).toBeUndefined();
      expect(err.code).toBe(JsonRpcErrorCode.Forbidden);
    });

    /**
     * Regression for #46: the cause Overpass states in the 5xx body reached the
     * agent only as unparsed XHTML under `error.data.body`, duplicated under the
     * legacy `responseBody` alias, while the raw-query tool put the same line in its
     * message.
     */
    it('appends the runtime-error cause Overpass states in the 5xx body', async () => {
      const err = await run(504, JsonRpcErrorCode.Timeout, OVERPASS_504_BODY);
      expect(err.message).toContain('Probably the server is overloaded.');
      expect(err.message).toContain('Dispatcher_Client');
      expect(err.message).not.toContain('<');
    });

    it('drops the captured body from the error data once the cause is in the message', async () => {
      const err = await run(504, JsonRpcErrorCode.Timeout, OVERPASS_504_BODY);
      const data = err.data as Record<string, unknown>;
      expect(data.body).toBeUndefined();
      expect(data.responseBody).toBeUndefined();
      // The status fields the agent classifies on are unaffected.
      expect(data.status).toBe(504);
      expect(data.statusText).toBe('Error');
    });

    it('keeps the bare status message when the 5xx body carries no error line', async () => {
      const err = await run(502, JsonRpcErrorCode.ServiceUnavailable, NON_OVERPASS_5XX_BODY);
      expect(err.message).toBe('Overpass returned HTTP 502.');
      expect((err.data as Record<string, unknown>).body).toBeUndefined();
    });
  });

  describe('metacharacter rejection (#14)', () => {
    const INJECTION = 'cafe"]["name"="Cafe Bee';

    it('rejects metacharacters supplied via tag_value with invalid_tag', async () => {
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryNearby.errors });
      const input = openstreetmapQueryNearby.input.parse({
        lat: 47.6205,
        lon: -122.3493,
        tag_key: 'amenity',
        tag_value: INJECTION,
      });
      await expect(openstreetmapQueryNearby.handler(input, ctx)).rejects.toMatchObject({
        data: { reason: 'invalid_tag' },
      });
      // The injection never reaches the Overpass service.
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('rejects metacharacters supplied via tag_key with invalid_tag', async () => {
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryNearby.errors });
      const input = openstreetmapQueryNearby.input.parse({
        lat: 47.6205,
        lon: -122.3493,
        tag_key: 'amenity"]["name',
        tag_value: 'cafe',
      });
      await expect(openstreetmapQueryNearby.handler(input, ctx)).rejects.toMatchObject({
        data: { reason: 'invalid_tag' },
      });
    });

    it('rejects metacharacters supplied via the amenity shortcut with invalid_tag', async () => {
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryNearby.errors });
      const input = openstreetmapQueryNearby.input.parse({
        lat: 47.6205,
        lon: -122.3493,
        amenity: INJECTION,
      });
      await expect(openstreetmapQueryNearby.handler(input, ctx)).rejects.toMatchObject({
        data: { reason: 'invalid_tag' },
      });
    });
  });

  describe('offset paging (#24)', () => {
    const center = { lat: 47.6, lon: -122.3 };
    // Cafes at strictly increasing distance: id N sits N*0.001° north of center,
    // so the distance sort yields ascending id order deterministically.
    const makePois = (n: number): OverpassPoi[] =>
      Array.from({ length: n }, (_, i) => ({
        osm_type: 'node' as const,
        osm_id: i + 1,
        lat: center.lat + (i + 1) * 0.001,
        lon: center.lon,
        distance_meters: (i + 1) * 111.19,
        tags: { amenity: 'cafe' },
      }));

    it('re-slices the distance-sorted set at the offset and sets nextOffset', async () => {
      mockNormalizeElements.mockReturnValue(makePois(30));
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryNearby.errors });
      const input = openstreetmapQueryNearby.input.parse({
        ...center,
        amenity: 'cafe',
        limit: 5,
        offset: 5,
      });
      const result = await openstreetmapQueryNearby.handler(input, ctx);

      // Nearest 5 (ids 1..5) skipped; page 2 = ids 6..10 by distance.
      expect(result.elements.map((e) => e.osm_id)).toEqual([6, 7, 8, 9, 10]);
      const enrichment = getEnrichment(ctx);
      expect(enrichment.totalFound).toBe(30);
      expect(enrichment.truncated).toBe(true);
      expect(enrichment.nextOffset).toBe(10);
    });

    it('clears truncated and omits nextOffset when the offset page is the last', async () => {
      mockNormalizeElements.mockReturnValue(makePois(8));
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryNearby.errors });
      const input = openstreetmapQueryNearby.input.parse({
        ...center,
        amenity: 'cafe',
        limit: 5,
        offset: 5,
      });
      const result = await openstreetmapQueryNearby.handler(input, ctx);

      // Only ids 6..8 remain past offset 5.
      expect(result.elements.map((e) => e.osm_id)).toEqual([6, 7, 8]);
      const enrichment = getEnrichment(ctx);
      expect(enrichment.truncated).toBe(false);
      expect(enrichment.nextOffset).toBeUndefined();
    });
  });

  describe('exhausted offset (#27)', () => {
    const center = { lat: 47.6, lon: -122.3 };
    const makePois = (n: number): OverpassPoi[] =>
      Array.from({ length: n }, (_, i) => ({
        osm_type: 'node' as const,
        osm_id: i + 1,
        lat: center.lat + (i + 1) * 0.001,
        lon: center.lon,
        distance_meters: (i + 1) * 111.19,
        tags: { amenity: 'cafe' },
      }));

    it('reports the offset as past the end instead of blaming the query', async () => {
      mockNormalizeElements.mockReturnValue(makePois(7));
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryNearby.errors });
      const input = openstreetmapQueryNearby.input.parse({
        ...center,
        amenity: 'cafe',
        radius_meters: 300,
        limit: 2,
        offset: 999,
      });
      const result = await openstreetmapQueryNearby.handler(input, ctx);

      expect(result.elements).toEqual([]);
      const enrichment = getEnrichment(ctx);
      expect(enrichment.totalFound).toBe(7);
      expect(enrichment.truncated).toBe(false);
      // Reports the real match count and a valid retry offset (7 matches, limit 2 → 5).
      expect(enrichment.notice).toContain('Offset 999 is past the end');
      expect(enrichment.notice).toContain('7 amenity=cafe features matched');
      expect(enrichment.notice).toContain('offset 5');
      expect(enrichment.notice).not.toContain('Try a larger radius_meters');
    });

    it('emits notice text distinct from the genuine zero-match case', async () => {
      const noticeFor = async (pois: OverpassPoi[], offset: number) => {
        mockNormalizeElements.mockReturnValue(pois);
        const ctx = createMockContext({
          tenantId: 'test',
          errors: openstreetmapQueryNearby.errors,
        });
        const input = openstreetmapQueryNearby.input.parse({
          ...center,
          amenity: 'cafe',
          limit: 2,
          offset,
        });
        await openstreetmapQueryNearby.handler(input, ctx);
        return getEnrichment(ctx).notice as string;
      };

      const exhausted = await noticeFor(makePois(7), 999);
      const zeroMatch = await noticeFor([], 0);

      expect(zeroMatch).toContain('No amenity=cafe features found');
      expect(exhausted).not.toBe(zeroMatch);
    });

    /**
     * #70: `total - limit` floors to 0 once the whole match set fits in one page,
     * so the notice offered the same offset twice as if the two were alternatives.
     * `total === limit` degenerates identically, one element short of the
     * two-offset regime the case above covers.
     */
    it.each([
      {
        label: 'total below the limit',
        total: 3,
        limit: 5,
        expected:
          'Offset 40 is past the end of the result set: 3 amenity=cafe features matched within 300m, which fit in one page of 5. Retry with offset 0.',
      },
      {
        label: 'total equal to the limit',
        total: 5,
        limit: 5,
        expected:
          'Offset 40 is past the end of the result set: 5 amenity=cafe features matched within 300m, which fit in one page of 5. Retry with offset 0.',
      },
    ])(
      'names one retry offset when the match set fits in one page ($label)',
      async ({ total, limit, expected }) => {
        mockNormalizeElements.mockReturnValue(makePois(total));
        const ctx = createMockContext({
          tenantId: 'test',
          errors: openstreetmapQueryNearby.errors,
        });
        const input = openstreetmapQueryNearby.input.parse({
          ...center,
          amenity: 'cafe',
          radius_meters: 300,
          limit,
          offset: 40,
        });
        const result = await openstreetmapQueryNearby.handler(input, ctx);

        expect(result.elements).toEqual([]);
        const enrichment = getEnrichment(ctx);
        expect(enrichment.totalFound).toBe(total);
        expect(enrichment.notice).toBe(expected);
        expect(enrichment.notice).not.toContain('Try a larger radius_meters');
        expect(enrichment.notice).not.toContain('for the nearest matches');
      },
    );
  });

  /**
   * #105: a limit above 500 lost the whole call to a schema error, and a numeric string
   * above it was refused as the wrong type. It is now clamped to 500, with limitNotice
   * saying so, and every value derived from limit uses the applied 500.
   */
  describe('limit clamp (#105)', () => {
    const center = { lat: 47.6, lon: -122.3 };
    const makePois = (n: number): OverpassPoi[] =>
      Array.from({ length: n }, (_, i) => ({
        osm_type: 'node' as const,
        osm_id: i + 1,
        lat: center.lat + (i + 1) * 0.0001,
        lon: center.lon,
        distance_meters: (i + 1) * 11.119,
        tags: { amenity: 'cafe' },
      }));
    const CLAMP = "Requested limit 600 exceeds this tool's maximum of 500, so 500 was applied.";
    const occurrences = (haystack: string, needle: string) => haystack.split(needle).length - 1;

    it('serves 500 of 700 and continues on the next page where the first stopped', async () => {
      mockNormalizeElements.mockReturnValue(makePois(700));
      const first = await runToolContract(openstreetmapQueryNearby, {
        ...center,
        amenity: 'cafe',
        limit: 600,
      });
      const page1 = first.structuredContent as {
        elements: { osm_id: number }[];
        limitNotice?: string;
        truncated: boolean;
        nextOffset?: number;
        totalFound: number;
      };
      expect(page1.elements.map((e) => e.osm_id)).toEqual(
        Array.from({ length: 500 }, (_, i) => i + 1),
      );
      expect(page1).toMatchObject({
        totalFound: 700,
        truncated: true,
        nextOffset: 500,
        limitNotice: CLAMP,
      });
      expect(markdownText(textOf(first.content))).toContain(`Limit Clamped: ${CLAMP}`);

      const second = await runToolContract(openstreetmapQueryNearby, {
        ...center,
        amenity: 'cafe',
        limit: 600,
        offset: page1.nextOffset,
      });
      const page2 = second.structuredContent as {
        elements: { osm_id: number }[];
        truncated: boolean;
        nextOffset?: number;
      };
      expect(page2.elements.map((e) => e.osm_id)).toEqual(
        Array.from({ length: 200 }, (_, i) => i + 501),
      );
      expect(page2.truncated).toBe(false);
      expect(page2).not.toHaveProperty('nextOffset');
    });

    it('computes the past-end retry offset from the applied limit, beside its own notice', async () => {
      mockNormalizeElements.mockReturnValue(makePois(700));
      const result = await runToolContract(openstreetmapQueryNearby, {
        ...center,
        amenity: 'cafe',
        limit: 600,
        offset: 900,
      });
      const notice =
        'Offset 900 is past the end of the result set: 700 amenity=cafe features matched within 1000m. Retry with offset 200 for the last page, or offset 0 for the nearest matches.';
      expect(result.structuredContent).toMatchObject({ notice, limitNotice: CLAMP });
      const text = textOf(result.content);
      expect(occurrences(text, notice)).toBe(1);
      expect(occurrences(text, CLAMP)).toBe(1);
      expect(text).toContain(`> ${notice}`);
    });

    it('names one page of the applied limit when the match set fits in it', async () => {
      mockNormalizeElements.mockReturnValue(makePois(400));
      const result = await runToolContract(openstreetmapQueryNearby, {
        ...center,
        amenity: 'cafe',
        limit: 600,
        offset: 900,
      });
      expect((result.structuredContent as { notice: string }).notice).toBe(
        'Offset 900 is past the end of the result set: 400 amenity=cafe features matched within 1000m, which fit in one page of 500. Retry with offset 0.',
      );
    });

    it('keeps the stray-amenity notice and the clamp on separate keys', async () => {
      mockNormalizeElements.mockReturnValue(makePois(3));
      const result = await runToolContract(openstreetmapQueryNearby, {
        ...center,
        amenity: 'museum',
        limit: 600,
      });
      const structured = result.structuredContent as { notice: string; limitNotice: string };
      expect(structured.notice).toContain('tourism=museum');
      expect(structured.notice).not.toContain('Requested limit');
      expect(structured.limitNotice).toBe(CLAMP);
    });

    it('accepts limit as the numeric string "600" and clamps it', async () => {
      mockNormalizeElements.mockReturnValue(makePois(700));
      const result = await runToolContract(openstreetmapQueryNearby, {
        ...center,
        amenity: 'cafe',
        limit: '600',
      } as never);
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({ limitNotice: CLAMP, nextOffset: 500 });
    });

    it('writes no limitNotice at or below 500', async () => {
      mockNormalizeElements.mockReturnValue(makePois(700));
      const result = await runToolContract(openstreetmapQueryNearby, {
        ...center,
        amenity: 'cafe',
        limit: 500,
      });
      expect(result.structuredContent).not.toHaveProperty('limitNotice');
      expect(textOf(result.content)).not.toContain('Limit Clamped');
    });
  });

  describe('format', () => {
    it('renders element with all key fields', () => {
      const output = {
        elements: [
          {
            osm_type: 'node' as const,
            osm_id: 111222333,
            lat: 47.6105,
            lon: -122.3442,
            name: 'Coffee House',
            tags: { amenity: 'cafe', name: 'Coffee House' },
          },
        ],
        data_timestamp: '2025-01-01T00:00:00Z',
        attribution: 'Data © OpenStreetMap contributors, ODbL 1.0',
      };
      const blocks = openstreetmapQueryNearby.format!(output);
      expect(blocks[0]!.type).toBe('text');
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('Coffee House');
      expect(text).toContain('N111222333');
      expect(text).toContain('47.6105');
      expect(text).toContain('-122.3442');
      expect(text).toContain('amenity=cafe');
      expect(text).toContain('OpenStreetMap');
    });

    it('renders the returned count in the header', () => {
      const output = {
        elements: [
          {
            osm_type: 'node' as const,
            osm_id: 1,
            tags: { amenity: 'cafe' },
          },
        ],
        data_timestamp: '2025-01-01T00:00:00Z',
        attribution: 'Data © OpenStreetMap contributors, ODbL 1.0',
      };
      const blocks = openstreetmapQueryNearby.format!(output);
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('1 feature returned');
    });

    it('renders the distance line when distance_meters is present', () => {
      const output = {
        elements: [
          {
            osm_type: 'node' as const,
            osm_id: 5,
            lat: 47.61,
            lon: -122.34,
            name: 'Nearby Cafe',
            distance_meters: 42.5,
            tags: { amenity: 'cafe' },
          },
        ],
        data_timestamp: '2025-01-01T00:00:00Z',
        attribution: 'Data © OpenStreetMap contributors, ODbL 1.0',
      };
      const blocks = openstreetmapQueryNearby.format!(output);
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('Distance');
      expect(text).toContain('42.5');
    });

    it('renders "Unnamed" for elements without a name', () => {
      const output = {
        elements: [
          {
            osm_type: 'node' as const,
            osm_id: 999,
            tags: { amenity: 'bench' },
          },
        ],
        data_timestamp: '2025-01-01T00:00:00Z',
        attribution: 'Data © OpenStreetMap contributors, ODbL 1.0',
      };
      const blocks = openstreetmapQueryNearby.format!(output);
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('Unnamed');
    });

    // #43: the fabricated timestamp reached content[] as well, so the guard has to
    // live in format() too.
    it('omits the "Data as of" line when no timestamp was reported', () => {
      const blocks = openstreetmapQueryNearby.format!({
        elements: [{ osm_type: 'node' as const, osm_id: 1, tags: { amenity: 'cafe' } }],
        attribution: 'Data © OpenStreetMap contributors, ODbL 1.0',
      });
      const text = (blocks[0] as { text: string }).text;
      expect(text).not.toContain('Data as of:');
      expect(text).toContain('1 feature returned');
    });
  });
});

/**
 * #103 end to end: the real service builds the around query, one request answers it, and the
 * ranking reaches both output surfaces. The response is overpass-api.de's answer to exactly
 * the query pinned below (Overpass API 0.7.62.11, data as of 2026-10-14T18:16:31Z): the
 * records, the circle-clipped ways and Discovery Park's member ways, and the strip print,
 * which holds only the one outer segment its northward ray crosses. It was recorded under one
 * `out center tags;` print; Discovery Park's center is replaced by the bounds `out bb` printed
 * for it on 2026-11-23, whose midpoint is that center, as the split print gives it (#139).
 */
describe('openstreetmapQueryNearby nearest-point distance (#103)', () => {
  const LIVE_BODY = readFileSync(
    new URL('../services/overpass/fixtures/discovery-park-nearby-live.json', import.meta.url),
    'utf8',
  );
  const REPRO = {
    lat: 47.6588,
    lon: -122.4056,
    radius_meters: 800,
    tag_key: 'leisure',
    tag_value: 'park',
    element_types: ['way' as const, 'relation' as const],
  };

  let http: ReturnType<typeof createFetchMock>;

  beforeEach(() => {
    serviceMode.real = true;
    initOverpassService({} as AppConfig, {} as StorageService);
    http = createFetchMock([
      {
        method: 'POST',
        match: (request) => new URL(request.url).origin === 'https://overpass.example',
        respond: () => new Response(LIVE_BODY, { status: 200 }),
      },
    ]);
    http.install();
  });

  afterEach(() => {
    http.restore();
    serviceMode.real = false;
  });

  it('ranks the park containing the point first at 0, every distance inside the radius', async () => {
    const result = await runToolContract(openstreetmapQueryNearby, REPRO);
    expect(result.isError).not.toBe(true);
    const elements = (result.structuredContent as { elements: Record<string, unknown>[] }).elements;
    expect(
      elements.map((el) => [`${el.osm_type}/${el.osm_id}`, el.name, el.distance_meters]),
    ).toEqual([
      ['relation/4874562', 'Discovery Park', 0],
      ['way/56178745', 'Kiwanis Ravine Overlook', 214.1],
      ['way/56178742', 'Kiwanis Memorial Preserve Park', 262.3],
      ['way/51475862', 'Commodore Park', 793.8],
    ]);
    /**
     * lat/lon stay the bounding-box center: a relation's from its `out bb` bounds (#139), a way's
     * as `out center` printed it.
     */
    expect(elements[0]).toMatchObject({ lat: 47.6617956, lon: -122.4197769 });
    for (const el of elements) {
      expect(Object.keys(el).sort()).toEqual([
        'distance_meters',
        'lat',
        'lon',
        'name',
        'osm_id',
        'osm_type',
        'tags',
      ]);
    }

    const text = textOf(result.content);
    expect(text).toContain(
      '## Discovery Park\n**OSM:** R4874562\n**Coordinates:** 47.6617956, -122.4197769\n**Distance:** 0 m',
    );
    expect(text).toContain(
      '## Commodore Park\n**OSM:** W51475862\n**Coordinates:** 47.6653357, -122.400074\n**Distance:** 793.8 m',
    );
    expect(text).not.toContain('geometry');
    expect(text).not.toContain('nearby_');
  });

  it('sends one request carrying the record print and both geometry prints', async () => {
    await runToolContract(openstreetmapQueryNearby, REPRO);
    expect(http.calls).toHaveLength(1);
    const ql = new URLSearchParams(await http.calls[0]!.request.text()).get('data');
    expect(ql).toBe(
      [
        '[out:json][timeout:25][maxsize:268435456];',
        'is_in(47.6588,-122.4056)->.inside;',
        '(',
        '  way["leisure"="park"](around:800,47.6588,-122.4056);',
        '  relation["leisure"="park"](around:800,47.6588,-122.4056);',
        '  way(pivot.inside)["leisure"="park"];',
        '  relation(pivot.inside)["leisure"="park"];',
        ')->.matched;',
        '(node.matched;way.matched;);',
        'out center tags;',
        'rel.matched;',
        'out bb tags;',
        'make nearby_nearest;',
        'out;',
        'way.matched;',
        'out ids geom(47.6515280,-122.4163981,47.6660720,-122.3948019);',
        'rel.matched->.rels;',
        'foreach.rels->.r(.r out ids;way(r.r)(47.6515280,-122.4163981,47.6660720,-122.3948019);out ids geom(47.6515280,-122.4163981,47.6660720,-122.3948019);node(r.r)(47.6515280,-122.4163981,47.6660720,-122.3948019);out skel;);',
        'make nearby_strip;',
        'out;',
        'way.matched(if:is_closed())["area"!="no"](47.6587999,-122.4056001,90.0000000,-122.4055999);',
        'out ids geom(47.6587999,-122.4056001,90.0000000,-122.4055999);',
        'rel.matched["type"~"^(multipolygon|boundary)$"](47.6587999,-122.4056001,90.0000000,-122.4055999)->.areas;',
        'foreach.areas->.r(.r out ids;way(r.r)(47.6587999,-122.4056001,90.0000000,-122.4055999);out ids geom(47.6587999,-122.4056001,90.0000000,-122.4055999););',
      ].join('\n'),
    );
  });
});

/**
 * #103 with #107: a way-heavy survey whose geometry response passes the 64 MiB read ceiling
 * was served by 0.6.0's center-only print. It is served that way again — ranked by center,
 * with a notice saying so — rather than ending as `result_too_large`.
 */
describe('openstreetmapQueryNearby past the read ceiling', () => {
  const SURVEY = {
    lat: 47.6062,
    lon: -122.3321,
    radius_meters: 7500,
    tag_key: 'highway',
    element_types: ['way' as const],
    timeout_seconds: 60,
  };
  const CENTER_QL = [
    '[out:json][timeout:60][maxsize:268435456];',
    'is_in(47.6062,-122.3321)->.inside;',
    '(',
    '  way["highway"](around:7500,47.6062,-122.3321);',
    '  way(pivot.inside)["highway"];',
    ');',
    'out center tags;',
  ].join('\n');
  const CENTER_BODY = JSON.stringify({
    version: 0.6,
    osm3s: { timestamp_osm_base: '2026-10-14T18:00:00Z' },
    elements: [
      {
        type: 'way',
        id: 3,
        center: { lat: 47.6162, lon: -122.3321 },
        tags: { highway: 'primary', name: 'Far' },
      },
      {
        type: 'way',
        id: 1,
        center: { lat: 47.6072, lon: -122.3321 },
        tags: { highway: 'residential', name: 'Near' },
      },
      {
        type: 'way',
        id: 2,
        center: { lat: 47.6062, lon: -122.3221 },
        tags: { highway: 'service' },
      },
    ],
  });
  const isOverpass = (request: Request) =>
    new URL(request.url).origin === 'https://overpass.example';
  const pastCeiling = () =>
    new Response('{"version":0.6,"elements":[]}', {
      status: 200,
      headers: { 'content-length': String(64 * 1024 * 1024 + 1) },
    });

  let http: ReturnType<typeof createFetchMock>;

  /** Answers the call's submissions in order, one route each. */
  function install(...responders: Array<() => Response>): void {
    http = createFetchMock(
      responders.map((respond) => ({ method: 'POST', match: isOverpass, once: true, respond })),
    );
    http.install();
  }

  async function submittedQl(): Promise<(string | null)[]> {
    return Promise.all(
      http.calls.map(async (call) => new URLSearchParams(await call.request.text()).get('data')),
    );
  }

  beforeEach(() => {
    serviceMode.real = true;
    initOverpassService({} as AppConfig, {} as StorageService);
  });

  afterEach(() => {
    http.restore();
    serviceMode.real = false;
  });

  it('serves the survey ranked by center, with a notice, after one center-only request', async () => {
    install(pastCeiling, () => new Response(CENTER_BODY, { status: 200 }));

    const result = await runToolContract(openstreetmapQueryNearby, SURVEY);

    expect(result.isError).not.toBe(true);
    const structured = result.structuredContent as {
      elements: Record<string, unknown>[];
      notice?: string;
      totalFound: number;
    };
    expect(structured.elements.map((el) => [el.osm_id, el.name, el.distance_meters])).toEqual([
      [1, 'Near', 111.2],
      [2, undefined, 749.7],
      [3, 'Far', 1111.9],
    ]);
    expect(structured.elements[0]).toMatchObject({ lat: 47.6072, lon: -122.3321 });
    expect(structured.totalFound).toBe(3);
    expect(structured.notice).toBe(CENTER_RANKED);
    const text = textOf(result.content);
    expect(text).toContain(`> ${CENTER_RANKED}`);
    expect(text).toContain(
      '## Near\n**OSM:** W1\n**Coordinates:** 47.6072, -122.3321\n**Distance:** 111.2 m',
    );

    expect(http.calls).toHaveLength(2);
    const [geometry, center] = await submittedQl();
    expect(geometry).toContain('make nearby_nearest;');
    expect(center).toBe(CENTER_QL);
  });

  it('ends result_too_large when the center-only response passes the ceiling too', async () => {
    install(pastCeiling, pastCeiling);

    const result = await runToolContract(openstreetmapQueryNearby, SURVEY);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: {
          reason: 'result_too_large',
          recovery: {
            hint: 'Narrow the query: reduce radius_meters, add more specific tag filters, limit element_types, or drop include_edit_info.',
          },
        },
      },
    });
    expect(http.calls).toHaveLength(2);
  });
});

/**
 * #113 end to end: an area containing the point matches at 0 m whatever the radius. Each
 * response is overpass-api.de's answer to exactly the query pinned beside it (Overpass API
 * 0.7.62.11, data as of 2026-11-05, area data as of 2026-11-05T01:38:07Z), recorded under
 * `out center tags;`: each record's center is replaced by the bounds `out bb` printed for it on
 * 2026-11-23 (#139). The United States relation's bounds wrap across the antimeridian.
 */
describe('openstreetmapQueryNearby containing areas (#113)', () => {
  const fixture = (name: string) =>
    readFileSync(new URL(`../services/overpass/fixtures/${name}`, import.meta.url), 'utf8');
  const isOverpass = (request: Request) =>
    new URL(request.url).origin === 'https://overpass.example';
  const OFF_DOCUMENT =
    '<?xml version="1.0" encoding="UTF-8"?>\n<html><body>\n<p><strong style="color:#FF0000">Error</strong>: runtime error: The dispatcher (i.e. the database management system) is turned off. </p>\n</body></html>';
  /** Discovery Park's #113 call: 100 m inside a park whose edges lie farther away. */
  const IN_THE_PARK = {
    lat: 47.6573,
    lon: -122.4057,
    radius_meters: 100,
    tag_key: 'leisure',
    tag_value: 'park',
    element_types: ['way' as const, 'relation' as const],
  };
  const IN_THE_PARK_QL = [
    '[out:json][timeout:25][maxsize:268435456];',
    'is_in(47.6573,-122.4057)->.inside;',
    '(',
    '  way["leisure"="park"](around:100,47.6573,-122.4057);',
    '  relation["leisure"="park"](around:100,47.6573,-122.4057);',
    '  way(pivot.inside)["leisure"="park"];',
    '  relation(pivot.inside)["leisure"="park"];',
    ')->.matched;',
    '(node.matched;way.matched;);',
    'out center tags;',
    'rel.matched;',
    'out bb tags;',
  ];

  let http: ReturnType<typeof createFetchMock>;

  /** Answers the call's submissions in order, one route each. */
  function install(...responders: Array<() => Response>): void {
    http = createFetchMock(
      responders.map((respond) => ({ method: 'POST', match: isOverpass, once: true, respond })),
    );
    http.install();
  }

  async function submittedQl(): Promise<(string | null)[]> {
    return Promise.all(
      http.calls.map(async (call) => new URLSearchParams(await call.request.text()).get('data')),
    );
  }

  beforeEach(() => {
    serviceMode.real = true;
    initOverpassService({} as AppConfig, {} as StorageService);
  });

  afterEach(() => {
    http.restore();
    serviceMode.real = false;
  });

  it('finds Welagi across 180° and removes box corners before paging (#145)', async () => {
    install(() =>
      Response.json({
        version: 0.6,
        elements: [
          {
            type: 'node',
            id: 1988920999,
            lat: -16.8048744,
            lon: 179.990617,
            tags: { name: 'Wairiki' },
          },
          { type: 'nearby_extra', id: 1 },
          {
            type: 'node',
            id: 9530936835,
            lat: -16.7349032,
            lon: -179.9411131,
            tags: { name: 'Welagi Village' },
          },
          { type: 'node', id: 2, lat: -16.68, lon: -179.87, tags: { name: 'Corner' } },
        ],
      }),
    );
    const result = await runToolContract(openstreetmapQueryNearby, {
      lat: -16.85,
      lon: 179.97,
      radius_meters: 20000,
      tag_key: 'place',
      element_types: ['node'],
      tag_keys: ['name'],
      offset: 1,
      limit: 1,
    });
    expect(result.structuredContent).toMatchObject({
      totalFound: 2,
      truncated: false,
      elements: [{ osm_id: 9530936835, name: 'Welagi Village', distance_meters: 15916.3 }],
    });
    expect(textOf(result.content)).toContain(
      '## Welagi Village\n**OSM:** N9530936835\n**Coordinates:** -16.7349032, -179.9411131\n**Distance:** 15916.3 m',
    );
    expect(textOf(result.content)).not.toContain('Corner');
    const [query] = await submittedQl();
    expect(query).toContain('make nearby_extra;');
    expect(query).not.toContain('is_in');
    expect(http.calls).toHaveLength(1);
  });

  it('discloses unmeasurable extra candidates instead of declaring an empty search (#145)', async () => {
    install(() =>
      Response.json({
        version: 0.6,
        elements: [
          { type: 'nearby_extra', id: 1 },
          { type: 'relation', id: 11 },
          { type: 'relation', id: 12 },
          { type: 'nearby_nearest', id: 2 },
        ],
      }),
    );
    const result = await runToolContract(openstreetmapQueryNearby, {
      lat: 0,
      lon: -180,
      tag_key: 'place',
      element_types: ['relation'],
    });
    const notice =
      'Results may be incomplete. Overpass returned too little location data to check 2 additional candidates across the antimeridian against radius_meters.';
    expect(result.structuredContent).toMatchObject({ totalFound: 0, elements: [], notice });
    expect(textOf(result.content)).toContain(notice);
    expect(textOf(result.content)).not.toContain('No place features');
  });

  it('returns the park around the point at 0 m from 100 m inside it', async () => {
    install(() => new Response(fixture('discovery-park-contained-nearby-live.json')));

    const result = await runToolContract(openstreetmapQueryNearby, IN_THE_PARK);

    expect(result.isError).not.toBe(true);
    const structured = result.structuredContent as {
      elements: Record<string, unknown>[];
      areasTimestamp?: string;
    };
    expect(
      structured.elements.map((el) => [`${el.osm_type}/${el.osm_id}`, el.name, el.distance_meters]),
    ).toEqual([['relation/4874562', 'Discovery Park', 0]]);
    expect(structured.areasTimestamp).toBe('2026-11-05T01:38:07Z');
    expect(result.structuredContent).not.toHaveProperty('notice');
    const text = textOf(result.content);
    expect(text).toContain(
      '## Discovery Park\n**OSM:** R4874562\n**Coordinates:** 47.6617956, -122.4197769\n**Distance:** 0 m',
    );
    expect(markdownText(text)).toContain('Areas Data As Of: 2026-11-05T01:38:07Z');
    const [ql] = await submittedQl();
    expect(ql?.split('\n').slice(0, IN_THE_PARK_QL.length)).toEqual(IN_THE_PARK_QL);
    expect(http.calls).toHaveLength(1);
  });

  it('returns every administrative area around the point at 0 m from 10 m', async () => {
    install(() => new Response(fixture('space-needle-boundaries-nearby-live.json')));

    const result = await runToolContract(openstreetmapQueryNearby, {
      lat: 47.6205,
      lon: -122.3493,
      radius_meters: 10,
      tag_key: 'boundary',
      tag_value: 'administrative',
      element_types: ['relation'],
    });

    expect(result.isError).not.toBe(true);
    const elements = (result.structuredContent as { elements: Record<string, unknown>[] }).elements;
    expect(elements.map((el) => [el.osm_id, el.name, el.distance_meters])).toEqual([
      [148838, 'United States', 0],
      [165479, 'Washington', 0],
      [237385, 'Seattle', 0],
      [1153346, 'King County', 0],
    ]);
    // The United States' bounds wrap; `out center` printed lon 40.0287143, 180° off (#139).
    expect(elements[0]).toMatchObject({ lat: 28.4140588, lon: -139.9712857 });
    const text = textOf(result.content);
    expect(text).toContain(
      '## United States\n**OSM:** R148838\n**Coordinates:** 28.4140588, -139.9712857\n**Distance:** 0 m',
    );
    expect(text).toContain(
      '## King County\n**OSM:** R1153346\n**Coordinates:** 47.4322088, -121.8043915\n**Distance:** 0 m',
    );
    const [ql] = await submittedQl();
    expect(ql?.split('\n').slice(0, 10)).toEqual([
      '[out:json][timeout:25][maxsize:268435456];',
      'is_in(47.6205,-122.3493)->.inside;',
      '(',
      '  relation["boundary"="administrative"](around:10,47.6205,-122.3493);',
      '  relation(pivot.inside)["boundary"="administrative"];',
      ')->.matched;',
      '(node.matched;way.matched;);',
      'out center tags;',
      'rel.matched;',
      'out bb tags;',
    ]);
  });

  it('answers an endpoint without an area dispatcher from the 0.7.0 query, and says so', async () => {
    install(
      () => new Response(OFF_DOCUMENT, { status: 504, statusText: 'Gateway Timeout' }),
      () =>
        Response.json({
          version: 0.6,
          osm3s: { timestamp_osm_base: '2026-11-05T08:19:20Z' },
          elements: [],
        }),
    );

    const result = await runToolContract(openstreetmapQueryNearby, IN_THE_PARK);

    expect(result.isError).not.toBe(true);
    const notice = `No leisure=park features found within 100m. Try a larger radius_meters, a different tag, or verify the coordinates. ${CONTAINMENT_UNCHECKED}`;
    expect(result.structuredContent).toMatchObject({ elements: [], totalFound: 0, notice });
    expect(result.structuredContent).not.toHaveProperty('areasTimestamp');
    expect(textOf(result.content)).toContain(`> ${notice}`);
    const [contained, uncontained] = await submittedQl();
    expect(contained?.split('\n').slice(0, IN_THE_PARK_QL.length)).toEqual(IN_THE_PARK_QL);
    expect(uncontained).not.toContain('is_in');
    expect(uncontained).not.toContain('pivot');
    expect(http.calls).toHaveLength(2);
  });

  it('ends overpass_unavailable when the re-run without the arm is refused too', async () => {
    const off = () => new Response(OFF_DOCUMENT, { status: 504, statusText: 'Gateway Timeout' });
    install(off, off);

    const result = await runToolContract(openstreetmapQueryNearby, IN_THE_PARK);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'overpass_unavailable', status: 504 },
      },
    });
    expect(http.calls).toHaveLength(2);
  });
});

/**
 * #125: `tag_keys` cuts each returned feature's tags to the listed keys as the handler's last
 * step — after the nearest-point ranking, the containment arm, and the cache — so the query,
 * the cache entry, and every computed field are those of the call without it. Run through the
 * real service on the containment response captured at the Space Needle, whose United States
 * relation alone carries 384 tags.
 */
describe('openstreetmapQueryNearby tag_keys (#125)', () => {
  const BOUNDARIES = readFileSync(
    new URL(
      '../services/overpass/fixtures/space-needle-boundaries-nearby-live.json',
      import.meta.url,
    ),
    'utf8',
  );
  const CONTAINMENT = {
    lat: 47.6205,
    lon: -122.3493,
    radius_meters: 10,
    tag_key: 'boundary',
    tag_value: 'administrative',
    element_types: ['relation' as const],
  };
  /** Tags per relation in the fixture: United States, Washington, Seattle, King County. */
  const FULL_TAG_COUNTS = [384, 65, 19, 14];

  type Feature = { name?: string; tags: Record<string, string> };
  type Result = Awaited<ReturnType<typeof runToolContract>>;
  const elementsOf = (result: Result) =>
    (result.structuredContent as { elements: Feature[] }).elements;
  const parse = (raw: Record<string, unknown>) => openstreetmapQueryNearby.input.parse(raw);
  const caller = () =>
    createMockContext({ tenantId: 'test', errors: openstreetmapQueryNearby.errors });

  let http: ReturnType<typeof createFetchMock>;

  beforeEach(() => {
    serviceMode.real = true;
    initOverpassService({} as AppConfig, {} as StorageService);
    http = createFetchMock([
      {
        method: 'POST',
        match: (request) => new URL(request.url).origin === 'https://overpass.example',
        respond: () => new Response(BOUNDARIES, { status: 200 }),
      },
    ]);
    http.install();
  });

  afterEach(() => {
    http.restore();
    serviceMode.real = false;
  });

  it('keeps only the listed keys on both surfaces and changes nothing else', async () => {
    const full = await runToolContract(openstreetmapQueryNearby, CONTAINMENT);
    const cut = await runToolContract(openstreetmapQueryNearby, {
      ...CONTAINMENT,
      tag_keys: ['admin_level', 'wikidata'],
    });

    expect(elementsOf(full).map((el) => Object.keys(el.tags).length)).toEqual(FULL_TAG_COUNTS);
    expect(elementsOf(cut).map((el) => el.tags)).toEqual([
      { admin_level: '2', wikidata: 'Q30' },
      { admin_level: '4', wikidata: 'Q1223' },
      { admin_level: '8', wikidata: 'Q5083' },
      { admin_level: '6', wikidata: 'Q108861' },
    ]);
    // Ids, names, coordinates, and the 0 m containing areas are the call without tag_keys.
    const untagged = (result: Result) => elementsOf(result).map((el) => ({ ...el, tags: null }));
    expect(untagged(cut)).toEqual(untagged(full));
    const {
      elements: _cutElements,
      effectiveTagKeys,
      ...cutCounts
    } = cut.structuredContent as Record<string, unknown>;
    const { elements: _fullElements, ...fullCounts } = full.structuredContent as Record<
      string,
      unknown
    >;
    expect(cutCounts).toEqual(fullCounts);
    expect(fullCounts).toMatchObject({ totalFound: 4, truncated: false });
    expect(effectiveTagKeys).toBe('admin_level, wikidata');
    expect(full.structuredContent).not.toHaveProperty('effectiveTagKeys');

    // The emitted query, and so the cache key, is the same text.
    const [fullQl, cutQl] = await Promise.all(
      http.calls.map(async ({ request }) => new URLSearchParams(await request.text()).get('data')),
    );
    expect(cutQl).toBe(fullQl);

    const cutText = textOf(cut.content);
    expect(cutText).toContain(
      '## United States\n**OSM:** R148838\n**Coordinates:** 28.4140588, -139.9712857\n**Distance:** 0 m\n**Tags:** admin_level=2, wikidata=Q30\n',
    );
    expect(cutText).toContain('**Tags:** admin_level=6, wikidata=Q108861\n');
    expect(cutText).not.toContain('name:fr');
    expect(markdownText(cutText)).toContain('Tags Returned: admin_level, wikidata');
    expect(textOf(full.content)).not.toContain('Tags Returned');
    // content[] differs from the full call in the tag lines and the echo alone.
    const withoutTagLines = (text: string) =>
      text
        .split('\n')
        .filter((line) => !line.startsWith('**Tags:**') && !line.startsWith('**Tags Returned:**'))
        .join('\n');
    expect(withoutTagLines(cutText)).toBe(withoutTagLines(textOf(full.content)));
  });

  it('returns the call without tag_keys byte for byte for [] and for blank entries', async () => {
    const full = await runToolContract(openstreetmapQueryNearby, CONTAINMENT);
    for (const tag_keys of [[], ['', '  ']]) {
      const same = await runToolContract(openstreetmapQueryNearby, { ...CONTAINMENT, tag_keys });
      expect(JSON.stringify(same.structuredContent)).toBe(JSON.stringify(full.structuredContent));
      expect(JSON.stringify(same.content)).toBe(JSON.stringify(full.content));
    }
  });

  it('leaves out a listed key a feature lacks and keeps the name field either way', async () => {
    const result = await runToolContract(openstreetmapQueryNearby, {
      ...CONTAINMENT,
      tag_keys: ['name:fr', ' border_type ', 'Name'],
    });
    expect(elementsOf(result).map((el) => [el.name, el.tags])).toEqual([
      ['United States', { 'name:fr': "États-Unis d'Amérique", border_type: 'national' }],
      ['Washington', { 'name:fr': 'Washington', border_type: 'state' }],
      ['Seattle', { border_type: 'city' }],
      ['King County', { border_type: 'county' }],
    ]);
    expect(result.structuredContent).toMatchObject({
      effectiveTagKeys: 'name:fr, border_type, Name',
    });

    const named = await runToolContract(openstreetmapQueryNearby, {
      ...CONTAINMENT,
      tag_keys: ['name'],
    });
    expect(elementsOf(named).map((el) => el.tags)).toEqual([
      { name: 'United States' },
      { name: 'Washington' },
      { name: 'Seattle' },
      { name: 'King County' },
    ]);
  });

  it('serves the full tag set from the cache after a projected call', async () => {
    const ctx = caller();
    const cut = await openstreetmapQueryNearby.handler(
      parse({ ...CONTAINMENT, tag_keys: ['wikidata'] }),
      ctx,
    );
    const full = await openstreetmapQueryNearby.handler(parse(CONTAINMENT), ctx);

    expect(http.calls).toHaveLength(1);
    expect(cut.elements.map((el) => Object.keys(el.tags))).toEqual(
      FULL_TAG_COUNTS.map(() => ['wikidata']),
    );
    expect(full.elements.map((el) => Object.keys(el.tags).length)).toEqual(FULL_TAG_COUNTS);
  });

  /**
   * #89: identical in-flight calls of a tenant share one result object, and the service hands
   * each feature's tags out by reference — a projection that cut those objects in place would
   * strip them from the caller that asked for every tag, whichever call finished first.
   */
  it.each([
    { first: 'the projected call', projectedFirst: true },
    { first: 'the full call', projectedFirst: false },
  ])(
    'leaves the full set to an identical call sharing the submission, $first first',
    async ({ projectedFirst }) => {
      const projected = () =>
        openstreetmapQueryNearby.handler(
          parse({ ...CONTAINMENT, tag_keys: ['wikidata'] }),
          caller(),
        );
      const whole = () => openstreetmapQueryNearby.handler(parse(CONTAINMENT), caller());
      const [cut, full] = projectedFirst
        ? await Promise.all([projected(), whole()])
        : await Promise.all([whole(), projected()]).then(([w, p]) => [p, w] as const);

      expect(http.calls).toHaveLength(1);
      expect(cut.elements.map((el) => el.tags)).toEqual([
        { wikidata: 'Q30' },
        { wikidata: 'Q1223' },
        { wikidata: 'Q5083' },
        { wikidata: 'Q108861' },
      ]);
      expect(full.elements.map((el) => Object.keys(el.tags).length)).toEqual(FULL_TAG_COUNTS);
    },
  );

  it('serves 50 keys and rejects 51 at the schema before any request', async () => {
    const keys = (n: number) => Array.from({ length: n }, (_, i) => `key${i}`);
    const over = await runToolContract(openstreetmapQueryNearby, {
      ...CONTAINMENT,
      tag_keys: keys(51),
    });
    expect(over.isError).toBe(true);
    expect(over.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams },
    });
    expect(textOf(over.content)).toContain('tag_keys');
    expect(http.calls).toHaveLength(0);

    const atCap = await runToolContract(openstreetmapQueryNearby, {
      ...CONTAINMENT,
      tag_keys: [...keys(49), 'wikidata'],
    });
    expect(atCap.isError).not.toBe(true);
    expect(elementsOf(atCap).map((el) => el.tags)).toEqual([
      { wikidata: 'Q30' },
      { wikidata: 'Q1223' },
      { wikidata: 'Q5083' },
      { wikidata: 'Q108861' },
    ]);
  });
});

describe('openstreetmapQueryNearby include_edit_info (#166)', () => {
  let http: ReturnType<typeof createFetchMock>;
  const QUERY = {
    lat: 47.6205,
    lon: -122.3493,
    radius_meters: 100,
    tag_key: 'leisure',
    tag_value: 'park',
    element_types: ['way' as const, 'relation' as const],
  };

  beforeEach(() => {
    serviceMode.real = true;
    initOverpassService({} as AppConfig, {} as StorageService);
  });

  afterEach(() => {
    http?.restore();
    serviceMode.real = false;
  });

  it('keeps include_edit_info false byte-identical to omitted and threads meta + stripping when true on is_in matches', async () => {
    const responseBody = {
      version: 0.6,
      osm3s: {
        timestamp_osm_base: '2026-12-20T00:00:00Z',
        timestamp_areas_base: '2026-12-19T12:00:00Z',
      },
      elements: [
        {
          type: 'way',
          id: 500,
          center: { lat: 47.621, lon: -122.35 },
          timestamp: '2023-11-23T11:28:19Z',
          version: 5,
          changeset: 144364939,
          user: 'mapper_a',
          uid: 101,
          nodes: [1, 2, 3, 4, 1],
          tags: { leisure: 'park', name: 'Contained Park' },
        },
        {
          type: 'relation',
          id: 600,
          bounds: { minlat: 47.619, minlon: -122.351, maxlat: 47.622, maxlon: -122.348 },
          timestamp: '2012-06-15T08:00:00Z',
          members: [{ type: 'way', ref: 500, role: 'outer' }],
          tags: { leisure: 'park', type: 'multipolygon', name: 'Sparse Relation Park' },
        },
        { type: 'nearby_nearest', id: 1 },
        {
          type: 'way',
          id: 500,
          geometry: [
            { lat: 47.6204, lon: -122.3494 },
            { lat: 47.6204, lon: -122.3492 },
            { lat: 47.6206, lon: -122.3492 },
            { lat: 47.6206, lon: -122.3494 },
            { lat: 47.6204, lon: -122.3494 },
          ],
        },
        { type: 'nearby_strip', id: 2 },
        {
          type: 'way',
          id: 500,
          geometry: [
            { lat: 47.6206, lon: -122.3494 },
            { lat: 47.6206, lon: -122.3492 },
          ],
        },
        { type: 'relation', id: 600 },
        {
          type: 'way',
          id: 601,
          geometry: [
            { lat: 47.622, lon: -122.351 },
            { lat: 47.622, lon: -122.348 },
          ],
        },
      ],
    };
    http = createFetchMock([
      {
        method: 'POST',
        match: (request) => new URL(request.url).origin === 'https://overpass.example',
        respond: () => Response.json(responseBody),
      },
    ]);
    http.install();

    const omitted = await runToolContract(openstreetmapQueryNearby, QUERY);
    const explicitFalse = await runToolContract(openstreetmapQueryNearby, {
      ...QUERY,
      include_edit_info: false,
    });
    const [omittedQl, falseQl] = await Promise.all(
      http.calls.map(async ({ request }) => new URLSearchParams(await request.text()).get('data')),
    );
    expect(falseQl).toBe(omittedQl);
    expect(omittedQl).toContain('out center tags;');
    expect(omittedQl).toContain('out bb tags;');

    const withMeta = await runToolContract(openstreetmapQueryNearby, {
      ...QUERY,
      include_edit_info: true,
    });
    const metaQl = new URLSearchParams(await http.calls[2]!.request.text()).get('data') ?? '';
    expect(metaQl).toContain('out center meta;');
    expect(metaQl).toContain('out bb meta;');
    expect(metaQl).toContain('out ids geom(');
    expect(metaQl).toContain('out skel;');

    const elements = (withMeta.structuredContent as { elements: Array<Record<string, unknown>> })
      .elements;
    expect(elements).toHaveLength(2);
    expect(elements[0]).toMatchObject({
      osm_type: 'way',
      osm_id: 500,
      distance_meters: 0,
      last_edited: '2023-11-23T11:28:19Z',
      version: 5,
      changeset: 144364939,
    });
    expect(elements[0]).not.toHaveProperty('user');
    expect(elements[0]).not.toHaveProperty('uid');
    expect(elements[0]).not.toHaveProperty('nodes');
    expect(elements[1]).toMatchObject({
      osm_type: 'relation',
      osm_id: 600,
      distance_meters: 0,
      last_edited: '2012-06-15T08:00:00Z',
    });
    expect(elements[1]).not.toHaveProperty('version');
    expect(elements[1]).not.toHaveProperty('changeset');
    expect(elements[1]).not.toHaveProperty('members');

    const text = textOf(withMeta.content);
    expect(text).toContain('**Distance:** 0 m');
    expect(text).toContain('**Last edited:** 2023-11-23T11:28:19Z');
    expect(text).toContain('**Version:** 5');
    expect(text).toContain('**Changeset:** 144364939');
    expect(text).toContain('**Last edited:** 2012-06-15T08:00:00Z');
    expect(text).not.toContain('mapper_a');
    expect(JSON.stringify(explicitFalse.content)).toBe(JSON.stringify(omitted.content));
  });

  it('remaps query_unsupported on an endpoint without metadata', async () => {
    const noMetaBody = JSON.stringify({
      version: 0.6,
      elements: [],
      remark:
        'runtime error: open64: 2 No such file or directory /db/nodes_meta.bin. Tried to use meta file but no meta files available on this instance.',
    });
    http = createFetchMock([
      {
        method: 'POST',
        match: (request) => new URL(request.url).origin === 'https://overpass.example',
        respond: () => new Response(noMetaBody, { status: 200 }),
      },
    ]);
    http.install();

    const err = await wireError(
      openstreetmapQueryNearby,
      { ...QUERY, include_edit_info: true },
      { tenantId: 'test' },
    );
    expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(err.data).toMatchObject({ reason: 'query_unsupported', retryable: false });
    expect(err.data.recovery?.hint).toContain('include_edit_info');
    expect(err.text).toContain('(reason query_unsupported · not retryable');
  });

  it('escapes hostile last_edited text in format()', () => {
    const hostile = '2024-01-01 # heading *emph* [x](https://evil.example)';
    const blocks = openstreetmapQueryNearby.format!({
      elements: [
        {
          osm_type: 'node',
          osm_id: 1,
          distance_meters: 10,
          last_edited: hostile,
          version: 1,
          changeset: 2,
          tags: { amenity: 'cafe' },
        },
      ],
      attribution: 'Data © OpenStreetMap contributors, ODbL 1.0',
    });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('\\*emph\\*');
    expect(text).not.toMatch(/(?<!\\)\]\(/);
    expect(markdownText(text)).toContain(`Last edited: ${hostile}`);
  });

  it('rejects non-boolean include_edit_info at the schema before hitting Overpass', async () => {
    http = createFetchMock([]);
    http.install();
    const result = await runToolContract(openstreetmapQueryNearby, {
      ...QUERY,
      include_edit_info: 'yes',
    } as never);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams },
    });
    expect(http.calls).toHaveLength(0);
  });

  it('keeps meta and stripping intact across center-only 64 MiB fallback, uncontained fallback, and antimeridian supplement', async () => {
    const READ_CEILING = 64 * 1024 * 1024;
    const OFF_BODY =
      '<p><strong>Error</strong>: runtime error: The dispatcher (i.e. the database management system) is turned off.</p>';
    const antimeridianQuery = {
      lat: 0,
      lon: 179.99,
      radius_meters: 5000,
      tag_key: 'leisure',
      tag_value: 'park',
      element_types: ['way' as const],
      include_edit_info: true,
    };
    const fallbackBody = {
      version: 0.6,
      osm3s: { timestamp_osm_base: '2026-12-20T00:00:00Z' },
      elements: [
        {
          type: 'way',
          id: 701,
          center: { lat: 0, lon: 179.995 },
          timestamp: '2025-01-02T03:04:05Z',
          version: 4,
          changeset: 200000001,
          user: 'alice',
          uid: 10,
          nodes: [1, 2, 3],
          tags: { leisure: 'park', name: 'Native Park' },
        },
        { type: 'nearby_extra', id: 1 },
        {
          type: 'way',
          id: 702,
          center: { lat: 0, lon: -179.995 },
          timestamp: '2020-07-08T09:10:11Z',
          version: 2,
          changeset: 100000002,
          user: 'bob',
          uid: 20,
          nodes: [4, 5, 6],
          tags: { leisure: 'park', name: 'Cross-Date-Line Park' },
        },
      ],
    };
    let step = 0;
    http = createFetchMock([
      {
        method: 'POST',
        match: (request) => new URL(request.url).origin === 'https://overpass.example',
        respond: () => {
          step++;
          if (step === 1) {
            // Geometry query exceeds 64 MiB -> falls back to center-only query.
            return new Response('{}', {
              status: 200,
              headers: { 'content-length': String(READ_CEILING + 1) },
            });
          }
          if (step === 2) {
            // Center-only query hits area dispatcher refusal -> falls back to uncontained center query.
            return new Response(OFF_BODY, { status: 504 });
          }
          return Response.json(fallbackBody);
        },
      },
    ]);
    http.install();

    const result = await runToolContract(openstreetmapQueryNearby, antimeridianQuery);
    expect(result.isError).not.toBe(true);
    expect(http.calls).toHaveLength(3);
    const qls = await Promise.all(
      http.calls.map(
        async ({ request }) => new URLSearchParams(await request.text()).get('data') ?? '',
      ),
    );
    // All three queries print meta on both native and extra halves.
    for (const ql of qls) {
      expect(ql.match(/out center meta;/g)).toHaveLength(2);
      expect(ql).not.toContain('out center tags;');
    }
    expect(qls[2]).not.toContain('is_in(');

    const structured = result.structuredContent as {
      elements: Array<Record<string, unknown>>;
      notice?: string;
    };
    expect(structured.elements).toHaveLength(2);
    expect(structured.elements[0]).toMatchObject({
      osm_id: 701,
      last_edited: '2025-01-02T03:04:05Z',
      version: 4,
      changeset: 200000001,
    });
    expect(structured.elements[1]).toMatchObject({
      osm_id: 702,
      last_edited: '2020-07-08T09:10:11Z',
      version: 2,
      changeset: 100000002,
    });
    for (const el of structured.elements) {
      expect(el).not.toHaveProperty('nodes');
      expect(el).not.toHaveProperty('user');
      expect(el).not.toHaveProperty('uid');
    }
    expect(structured.notice).toContain('bounding-box center');
    expect(structured.notice).toContain('Areas containing the point were not checked');
  });
});
