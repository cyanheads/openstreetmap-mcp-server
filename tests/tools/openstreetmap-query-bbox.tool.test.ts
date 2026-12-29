/**
 * @fileoverview Tests for the openstreetmap-query-bbox tool.
 * @module tests/tools/openstreetmap-query-bbox.tool.test
 */

import { readFileSync } from 'node:fs';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openstreetmapQueryBbox } from '@/mcp-server/tools/definitions/openstreetmap-query-bbox.tool.js';
import { OverpassService } from '@/services/overpass/overpass-service.js';
import type {
  OverpassBboxParams,
  OverpassElement,
  OverpassPoi,
  OverpassResponse,
} from '@/services/overpass/types.js';
import { contentText as textOf } from '../helpers/content.js';
import { pacerShed, wireError } from '../helpers/handler-error.js';
import { markdownText, quotedCodeSpans, quotedNotice } from '../helpers/markdown.js';
import { DASH_SPACE_GROUP, DICKS_FOLDED } from '../helpers/name-hint.js';

// --- service mock --------------------------------------------------------

const mockBuildBboxQuery = vi.fn<(params: OverpassBboxParams) => string>(
  () =>
    '[out:json][timeout:25];(node["amenity"="pharmacy"](47.5,-122.5,47.7,-122.2););out center tags;',
);
const mockQuery = vi.fn<(ql: string, ctx: unknown) => Promise<OverpassResponse>>();
const mockNormalizeElements = vi.fn<(els: OverpassElement[]) => OverpassPoi[]>();

/** The service class stays the real one, so a block can build its QL with the real builder. */
vi.mock('@/services/overpass/overpass-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/overpass/overpass-service.js')>()),
  getOverpassService: () => ({
    buildBboxQuery: mockBuildBboxQuery,
    query: mockQuery,
    normalizeElements: mockNormalizeElements,
  }),
}));

// --- fixtures ------------------------------------------------------------

const mockElement: OverpassElement = {
  type: 'way',
  id: 444555666,
  center: { lat: 47.62, lon: -122.35 },
  tags: { amenity: 'pharmacy', name: 'Green Pharmacy' },
};

const mockPoi: OverpassPoi = {
  osm_type: 'way',
  osm_id: 444555666,
  lat: 47.62,
  lon: -122.35,
  name: 'Green Pharmacy',
  tags: { amenity: 'pharmacy', name: 'Green Pharmacy' },
};

const mockResponse: OverpassResponse = {
  version: 0.6,
  osm3s: { timestamp_osm_base: '2025-02-01T00:00:00Z' },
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

/** A valid box query the error-path cases send, so only the service mock varies. */
const CAFE_BOX = { south: 47.5, west: -122.5, north: 47.7, east: -122.2, amenity: 'cafe' };

// -------------------------------------------------------------------------

describe('openstreetmapQueryBbox', () => {
  beforeEach(() => {
    mockBuildBboxQuery.mockReset().mockReturnValue('[out:json]');
    mockQuery.mockReset().mockResolvedValue(mockResponse);
    mockNormalizeElements.mockReset().mockReturnValue([mockPoi]);
  });

  describe('happy path — amenity shortcut', () => {
    it('returns features within the bounding box', async () => {
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryBbox.errors });
      const input = openstreetmapQueryBbox.input.parse({
        south: 47.5,
        west: -122.5,
        north: 47.7,
        east: -122.2,
        amenity: 'pharmacy',
      });
      const result = await openstreetmapQueryBbox.handler(input, ctx);

      expect(result.elements).toHaveLength(1);
      expect(result.elements[0]).toMatchObject({
        osm_type: 'way',
        osm_id: 444555666,
        name: 'Green Pharmacy',
      });
      expect(result.data_timestamp).toBe('2025-02-01T00:00:00Z');
      expect(result.attribution).toContain('OpenStreetMap');

      const enrichment = getEnrichment(ctx);
      expect(enrichment.totalFound).toBe(1);
      expect(enrichment.truncated).toBe(false);
    });

    it('passes correct bbox parameters to buildBboxQuery', async () => {
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryBbox.errors });
      const input = openstreetmapQueryBbox.input.parse({
        south: 47.5,
        west: -122.5,
        north: 47.7,
        east: -122.2,
        amenity: 'cafe',
        element_types: ['node'],
        timeout_seconds: 40,
      });
      await openstreetmapQueryBbox.handler(input, ctx);
      expect(mockBuildBboxQuery).toHaveBeenCalledWith({
        south: 47.5,
        west: -122.5,
        north: 47.7,
        east: -122.2,
        tagKey: 'amenity',
        tagValue: 'cafe',
        elementTypes: ['node'],
        timeoutSeconds: 40,
      });
    });
  });

  /**
   * #114: the default searched nodes and ways, so a park, lake, or reserve mapped as a
   * multipolygon relation never matched a call that left element_types out. The QL here is the
   * real builder's, so the default is checked in the query it reaches.
   */
  describe('element_types default (#114)', () => {
    const builder = new OverpassService({} as AppConfig, {} as StorageService);

    beforeEach(() => {
      mockBuildBboxQuery.mockImplementation((params) => builder.buildBboxQuery(params));
    });

    /** The QL of each call the tool made to the service, in order. */
    const sent = () => mockQuery.mock.calls.map(([ql]) => ql);

    it('builds the same query with element_types omitted as with all three types', async () => {
      await runToolContract(openstreetmapQueryBbox, CAFE_BOX);
      await runToolContract(openstreetmapQueryBbox, {
        ...CAFE_BOX,
        element_types: ['node', 'way', 'relation'],
      });

      const [omitted, explicit] = sent();
      expect(omitted).toBe(explicit);
      expect(omitted).toBe(
        [
          '[out:json][timeout:25][maxsize:268435456];',
          '(',
          '  node["amenity"="cafe"](47.5,-122.5,47.7,-122.2);',
          '  way["amenity"="cafe"](47.5,-122.5,47.7,-122.2);',
          '  relation["amenity"="cafe"](47.5,-122.5,47.7,-122.2);',
          ')->.matched;',
          '(node.matched;way.matched;);',
          'out center tags;',
          'rel.matched;',
          'out bb tags;',
        ].join('\n'),
      );
    });

    /** The text 0.7.0 sent for this call, with element_types omitted or explicit. */
    it('builds the 0.7.0 query for an explicit ["node", "way"]', async () => {
      await runToolContract(openstreetmapQueryBbox, {
        ...CAFE_BOX,
        element_types: ['node', 'way'],
      });

      expect(sent()).toEqual([
        [
          '[out:json][timeout:25][maxsize:268435456];',
          '(',
          '  node["amenity"="cafe"](47.5,-122.5,47.7,-122.2);',
          '  way["amenity"="cafe"](47.5,-122.5,47.7,-122.2);',
          ');',
          'out center tags;',
        ].join('\n'),
      ]);
    });
  });

  /**
   * #139 end to end: the islands a box across the antimeridian reaches, through the real builder
   * and the real normalizeElements. The response is Overpass's answer to the query pinned below
   * printed as one `out bb tags;` (Overpass API 0.7.62.9, data as of 2026-11-23T21:42:56Z); the
   * split print pinned below gives the same three points on the same endpoint. Taveuni's and
   * Vanua Levu's bounds wrap; `out center` printed their longitudes as 0.0305418 and -0.7379481.
   */
  describe('a box across the antimeridian (#139)', () => {
    const builder = new OverpassService({} as AppConfig, {} as StorageService);
    const ISLANDS = JSON.parse(
      readFileSync(
        new URL(
          '../services/overpass/fixtures/fiji-islands-crossing-bbox-live.json',
          import.meta.url,
        ),
        'utf8',
      ),
    ) as OverpassResponse;
    const CROSSING = {
      south: -17.1,
      west: 179.8,
      north: -16.6,
      east: -179.7,
      tag_key: 'place',
      tag_value: 'island',
      element_types: ['relation' as const],
      tag_keys: ['name'],
    };

    beforeEach(() => {
      mockBuildBboxQuery.mockImplementation((params) => builder.buildBboxQuery(params));
      mockQuery.mockResolvedValue(ISLANDS);
      mockNormalizeElements.mockImplementation((elements) => builder.normalizeElements(elements));
    });

    it('reports each island at the midpoint of its bounds on both surfaces', async () => {
      const result = await runToolContract(openstreetmapQueryBbox, CROSSING);

      expect(result.isError).not.toBe(true);
      const elements = (result.structuredContent as { elements: Record<string, unknown>[] })
        .elements;
      expect(elements.map((el) => [el.osm_id, el.name, el.lat])).toEqual([
        [3237101, 'Taveuni', -16.8487784],
        [4097003, 'Vanua Levu', -16.5701826],
        [15781833, 'Laucala Island', -16.7622862],
      ]);
      const lons = elements.map((el) => el.lon as number);
      expect(lons[0]).toBeCloseTo(-179.969458, 6);
      expect(lons[1]).toBeCloseTo(179.262052, 6);
      expect(lons[2]).toBe(-179.6834464);

      const text = textOf(result.content);
      for (const [i, el] of elements.entries()) {
        expect(text).toContain(`**Coordinates:** ${el.lat}, ${lons[i]}\n`);
      }
      expect(mockQuery.mock.calls.map(([ql]) => ql)).toEqual([
        [
          '[out:json][timeout:25][maxsize:268435456];',
          '(',
          '  relation["place"="island"](-17.1,179.8,-16.6,-179.7);',
          ')->.matched;',
          '(node.matched;way.matched;);',
          'out center tags;',
          'rel.matched;',
          'out bb tags;',
        ].join('\n'),
      ]);
    });
  });

  describe('happy path — tag_key/tag_value', () => {
    it('uses tag_key and tag_value when amenity is absent', async () => {
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryBbox.errors });
      const input = openstreetmapQueryBbox.input.parse({
        south: 47.5,
        west: -122.5,
        north: 47.7,
        east: -122.2,
        tag_key: 'natural',
        tag_value: 'peak',
      });
      await openstreetmapQueryBbox.handler(input, ctx);
      expect(mockBuildBboxQuery).toHaveBeenCalledWith(
        expect.objectContaining({ tagKey: 'natural', tagValue: 'peak' }),
      );
    });
  });

  describe('truncation', () => {
    it('marks result as truncated when more features exist than the limit', async () => {
      const pois: OverpassPoi[] = Array.from({ length: 30 }, (_, i) => ({
        osm_type: 'node' as const,
        osm_id: i + 1,
        tags: { amenity: 'cafe' },
      }));
      mockNormalizeElements.mockReturnValue(pois);

      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryBbox.errors });
      const input = openstreetmapQueryBbox.input.parse({
        south: 47.5,
        west: -122.5,
        north: 47.7,
        east: -122.2,
        amenity: 'cafe',
        limit: 20,
      });
      const result = await openstreetmapQueryBbox.handler(input, ctx);
      expect(result.elements).toHaveLength(20);
      const enrichment = getEnrichment(ctx);
      expect(enrichment.totalFound).toBe(30);
      expect(enrichment.truncated).toBe(true);
    });
  });

  describe('enrichment', () => {
    it('echoes effective tag via enrichment for amenity shortcut', async () => {
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryBbox.errors });
      const input = openstreetmapQueryBbox.input.parse({
        south: 47.5,
        west: -122.5,
        north: 47.7,
        east: -122.2,
        amenity: 'pharmacy',
      });
      await openstreetmapQueryBbox.handler(input, ctx);
      expect(getEnrichment(ctx).effectiveTag).toBe('amenity=pharmacy');
    });

    it('sets notice when no results are returned', async () => {
      mockNormalizeElements.mockReturnValue([]);
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryBbox.errors });
      const input = openstreetmapQueryBbox.input.parse({
        south: 47.5,
        west: -122.5,
        north: 47.7,
        east: -122.2,
        tag_key: 'natural',
        tag_value: 'volcano',
      });
      await openstreetmapQueryBbox.handler(input, ctx);
      const enrichment = getEnrichment(ctx);
      expect(enrichment.effectiveTag).toBe('natural=volcano');
      expect(enrichment.notice).toContain('No natural=volcano features found');
    });
  });

  /**
   * #124: a primary feature key or value sent capitalized or spaced names its conventional
   * spelling in `notice`, composed the way the stray-amenity hint is (#84). Which spellings
   * draw it is `tagRetryHint`'s table (openstreetmap-tag-hint.test.ts); these prove the wiring.
   */
  describe('primary-key spelling hint (#124)', () => {
    const box = { south: 47.58, west: -122.36, north: 47.63, east: -122.29 };
    const HOSPITAL_HINT =
      'OpenStreetMap writes primary feature keys and their values in lowercase with underscores, and tags match exactly; retry with amenity=hospital.';
    it('carries the hint alone on a page of matches, querying the spelling as sent', async () => {
      const result = await runToolContract(openstreetmapQueryBbox, { ...box, amenity: 'Hospital' });
      expect(result.structuredContent).toMatchObject({
        elements: [{ osm_id: 444555666 }],
        effectiveTag: 'amenity=Hospital',
        totalFound: 1,
        truncated: false,
        notice: HOSPITAL_HINT,
      });
      expect(textOf(result.content)).toContain(`> ${HOSPITAL_HINT}`);
      expect(markdownText(textOf(result.content))).toContain('Tag Filter: amenity=Hospital');
      expect(mockBuildBboxQuery).toHaveBeenCalledWith(
        expect.objectContaining({ tagKey: 'amenity', tagValue: 'Hospital' }),
      );
    });

    it('replaces the generic advice on an empty page', async () => {
      mockNormalizeElements.mockReturnValue([]);
      const result = await runToolContract(openstreetmapQueryBbox, {
        ...box,
        tag_key: 'Amenity',
        tag_value: 'hospital',
      });
      const notice = `No Amenity=hospital features found in the specified bounding box. ${HOSPITAL_HINT}`;
      expect(result.structuredContent).toMatchObject({ elements: [], totalFound: 0, notice });
      expect(textOf(result.content)).toContain(`> ${notice}`);
      expect(textOf(result.content)).not.toContain('Try a larger bbox');
    });

    it('follows the past-end paging notice, spelling a filter entry', async () => {
      const result = await runToolContract(openstreetmapQueryBbox, {
        ...box,
        tag_key: 'building',
        filters: [{ key: 'Shop', value: 'Bakery' }],
        offset: 5,
      });
      const notice =
        'Offset 5 is past the end of the result set: 1 building, Shop=Bakery feature matched in the specified bounding box, which fit in one page of 20. Retry with offset 0. OpenStreetMap writes primary feature keys and their values in lowercase with underscores, and tags match exactly; retry with building, shop=bakery.';
      expect(result.structuredContent).toMatchObject({ elements: [], totalFound: 1, notice });
      expect(textOf(result.content)).toContain(`> ${notice}`);
    });

    it('adds nothing for a free-text key, which is case-sensitive', async () => {
      const filters = [{ key: 'brand', value: 'Starbucks' }];
      const page = await runToolContract(openstreetmapQueryBbox, {
        ...box,
        amenity: 'cafe',
        filters,
      });
      expect(page.structuredContent).toMatchObject({
        effectiveTag: 'amenity=cafe, brand=Starbucks',
      });
      expect(page.structuredContent).not.toHaveProperty('notice');

      mockNormalizeElements.mockReturnValue([]);
      const empty = await runToolContract(openstreetmapQueryBbox, {
        ...box,
        amenity: 'cafe',
        filters,
      });
      const notice =
        'No amenity=cafe, brand=Starbucks features found in the specified bounding box. Try a larger bbox, a different tag, or verify the coordinates.';
      expect(empty.structuredContent).toMatchObject({ notice });
      expect(textOf(empty.content)).toContain(`> ${notice}`);
    });
  });

  /**
   * #136: an exact name that matched nothing gets a name search to run over the corners as
   * given, each route a line of its own that `content[]` prints as one code span. Which entries
   * draw it and which boxes a viewbox can carry are `nameSearchHint`'s table
   * (openstreetmap-name-hint.test.ts); these prove the wiring, one case per branch. The `within`
   * branches are in openstreetmap-within-scope.tool.test.ts.
   */
  describe('exact-name hint (#136, #154)', () => {
    const box = { south: 47.5935, west: -122.3894, north: 47.6475, east: -122.3092 };
    const NAME = { tag_key: 'name', tag_value: "Dick's Drive-In" };
    const SEARCH =
      '{"query":"Dick\'s Drive-In","viewbox":{"west":-122.3894,"south":47.5935,"east":-122.3092,"north":47.6475},"bounded":true}';
    const RAW = `[out:json][timeout:25];nwr["name"~"${DICKS_FOLDED}",i](47.5935,-122.3894,47.6475,-122.3092);out center tags;`;
    const HINT = `Exact equality on name compares the whole value, case-sensitively. Search by name with openstreetmap_search_places and these arguments, or match the value anywhere in name, in any case, with openstreetmap_query_raw and this query:\n${SEARCH}\n${RAW}`;

    /** Both surfaces carry `notice`, and each route reads back from `content[]` as one code span. */
    function expectNotice(
      result: Awaited<ReturnType<typeof runToolContract>>,
      notice: string,
      routes: string[],
    ) {
      expect((result.structuredContent as { notice?: string }).notice).toBe(notice);
      const text = textOf(result.content);
      expect(quotedNotice(text)).toBe(notice);
      expect(quotedCodeSpans(text)).toEqual(routes);
      for (const route of routes) {
        const fence = route.includes('`') ? '``' : '`';
        expect(text).toContain(`${fence}${route}${fence}`);
      }
    }

    it('replaces the generic advice with both routes over the corners', async () => {
      mockNormalizeElements.mockReturnValue([]);
      const result = await runToolContract(openstreetmapQueryBbox, { ...box, ...NAME });
      expect(result.structuredContent).toMatchObject({ elements: [], totalFound: 0 });
      expectNotice(
        result,
        `No name=Dick's Drive-In features found in the specified bounding box. ${HINT}`,
        [SEARCH, RAW],
      );
      expect(textOf(result.content)).not.toContain('Try a larger bbox');
    });

    it('prints the raw query alone for a box crossing the antimeridian, one box per side', async () => {
      mockNormalizeElements.mockReturnValue([]);
      const result = await runToolContract(openstreetmapQueryBbox, {
        south: -17,
        west: 179.5,
        north: -16,
        east: -179.5,
        ...NAME,
      });
      const raw = `[out:json][timeout:25];(nwr["name"~"${DICKS_FOLDED}",i](-17,179.5,-16,180);nwr["name"~"${DICKS_FOLDED}",i](-17,-180,-16,-179.5););out center tags;`;
      expectNotice(
        result,
        `No name=Dick's Drive-In features found in the specified bounding box. Exact equality on name compares the whole value, case-sensitively. Match the value anywhere in name, in any case, with openstreetmap_query_raw and this query:\n${raw}`,
        [raw],
      );
    });

    it('follows the spelling hint (#124)', async () => {
      mockNormalizeElements.mockReturnValue([]);
      const result = await runToolContract(openstreetmapQueryBbox, {
        ...box,
        amenity: 'Fast Food',
        filters: [{ key: 'name', value: "Dick's Drive-In" }],
      });
      expectNotice(
        result,
        `No amenity=Fast Food, name=Dick's Drive-In features found in the specified bounding box. OpenStreetMap writes primary feature keys and their values in lowercase with underscores, and tags match exactly; retry with amenity=fast_food, name=Dick's Drive-In. ${HINT}`,
        [SEARCH, RAW],
      );
    });

    it('adds nothing to a page past the end', async () => {
      const result = await runToolContract(openstreetmapQueryBbox, { ...box, ...NAME, offset: 5 });
      expect((result.structuredContent as { notice?: string }).notice).toBe(
        "Offset 5 is past the end of the result set: 1 name=Dick's Drive-In feature matched in the specified bounding box, which fit in one page of 20. Retry with offset 0.",
      );
    });

    it('adds nothing to a page of matches', async () => {
      const result = await runToolContract(openstreetmapQueryBbox, { ...box, ...NAME });
      expect(result.structuredContent).toMatchObject({ totalFound: 1 });
      expect(result.structuredContent).not.toHaveProperty('notice');
    });

    it('escapes parentheses and brackets while folding spaces in printed name-search raw queries (#153, #154)', async () => {
      mockNormalizeElements.mockReturnValue([]);
      const result = await runToolContract(openstreetmapQueryBbox, {
        ...box,
        tag_key: 'name',
        tag_value: 'HEYTEA (South Lake Union) [1]',
      });
      const expectedRaw = `[out:json][timeout:25];nwr["name"~"HEYTEA${DASH_SPACE_GROUP}\\\\(South${DASH_SPACE_GROUP}Lake${DASH_SPACE_GROUP}Union\\\\)${DASH_SPACE_GROUP}\\\\[1\\\\]",i](47.5935,-122.3894,47.6475,-122.3092);out center tags;`;
      expect((result.structuredContent as { notice?: string }).notice).toContain(expectedRaw);
      expect(quotedCodeSpans(textOf(result.content))).toContain(expectedRaw);
    });

    it('folds curly apostrophe on raw query while keeping search_places literal (#154)', async () => {
      mockNormalizeElements.mockReturnValue([]);
      const result = await runToolContract(openstreetmapQueryBbox, {
        ...box,
        tag_key: 'name',
        tag_value: 'Dick’s Drive-In',
      });
      const curlySearch =
        '{"query":"Dick’s Drive-In","viewbox":{"west":-122.3894,"south":47.5935,"east":-122.3092,"north":47.6475},"bounded":true}';
      expectNotice(
        result,
        `No name=Dick’s Drive-In features found in the specified bounding box. Exact equality on name compares the whole value, case-sensitively. Search by name with openstreetmap_search_places and these arguments, or match the value anywhere in name, in any case, with openstreetmap_query_raw and this query:\n${curlySearch}\n${RAW}`,
        [curlySearch, RAW],
      );
    });
  });

  describe('joined-value hint composition (#152)', () => {
    const box = { south: 47.5935, west: -122.3894, north: 47.6475, east: -122.3092 };

    it('composes tagHint, joinedHint, and nameHint in order on confirmed-empty bbox', async () => {
      mockNormalizeElements.mockReturnValue([]);
      const result = await runToolContract(openstreetmapQueryBbox, {
        ...box,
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
      expect(tagIdx).toBeGreaterThan(-1);
      expect(joinedIdx).toBeGreaterThan(tagIdx);
      expect(nameIdx).toBeGreaterThan(joinedIdx);
      expect(notice).not.toContain('cafe,_restaurant');
      expect(quotedNotice(textOf(result.content))).toBe(notice);
    });

    it('composes tagHint, joinedHint, literalWildcardHint, and nameHint in order on confirmed-empty bbox (#158)', async () => {
      mockNormalizeElements.mockReturnValue([]);
      const result = await runToolContract(openstreetmapQueryBbox, {
        ...box,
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
      expect(tagIdx).toBeGreaterThan(-1);
      expect(joinedIdx).toBeGreaterThan(tagIdx);
      expect(wildcardIdx).toBeGreaterThan(joinedIdx);
      expect(nameIdx).toBeGreaterThan(wildcardIdx);
      expect(quotedNotice(textOf(result.content))).toBe(notice);
    });
  });

  /**
   * #128: a notice quotes the caller's tag chain, and `content[]` renders it through
   * `renderNoticeMarkdown`, so the quote reads back exactly what `structuredContent.notice`
   * holds. The renderer's value table lives at its seam (openstreetmap-markdown-escape.test.ts);
   * these prove the wiring, one case per notice branch that carries caller text.
   */
  describe('caller text in the notice (#128)', () => {
    const box = { south: 47.58, west: -122.36, north: 47.63, east: -122.29 };

    it.each([
      {
        branch: 'the spelling hint alone on a page of matches',
        input: { amenity: '*Pub*' },
        pois: [mockPoi],
        notice:
          'OpenStreetMap writes primary feature keys and their values in lowercase with underscores, and tags match exactly; retry with amenity=*pub*.',
      },
      {
        branch: 'the empty-page notice and its spelling hint, across line breaks',
        input: { tag_key: 'shop', tag_value: 'x\n# heading\n- item' },
        pois: [],
        notice:
          'No shop=x\n# heading\n- item features found in the specified bounding box. OpenStreetMap writes primary feature keys and their values in lowercase with underscores, and tags match exactly; retry with shop=x_#_heading_-_item.',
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
          'Offset 5 is past the end of the result set: 1 leisure, name=<b>x</b> `y` feature matched in the specified bounding box, which fit in one page of 20. Retry with offset 0.',
      },
    ])('reads back $branch exactly', async ({ input, pois, notice }) => {
      mockNormalizeElements.mockReturnValue(pois);
      const result = await runToolContract(openstreetmapQueryBbox, { ...box, ...input });
      expect((result.structuredContent as { notice?: string }).notice).toBe(notice);
      expect(quotedNotice(textOf(result.content))).toBe(notice.replace(/\r\n?/g, '\n'));
    });

    /**
     * The notice is the last field the handler enriches, so it closes the trailer; a field
     * after a rendered notice opening its own block is pinned at the renderer's seam.
     */
    it('renders a notice with no Markdown-active character as before, closing the trailer', async () => {
      mockNormalizeElements.mockReturnValue([]);
      const result = await runToolContract(openstreetmapQueryBbox, { ...box, amenity: 'cafe' });
      const notice =
        'No amenity=cafe features found in the specified bounding box. Try a larger bbox, a different tag, or verify the coordinates.';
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
    const bbox = { south: 47.5, west: -122.5, north: 47.7, east: -122.2 };

    it('omits data_timestamp when the response carries no osm3s block', async () => {
      mockQuery.mockResolvedValue({ version: 0.6, elements: [mockElement] });
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryBbox.errors });
      const input = openstreetmapQueryBbox.input.parse({ ...bbox, amenity: 'cafe' });
      const result = await openstreetmapQueryBbox.handler(input, ctx);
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
      const input = openstreetmapQueryBbox.input.parse({ ...bbox, amenity: 'cafe' });
      const first = await openstreetmapQueryBbox.handler(
        input,
        createMockContext({ tenantId: 'test', errors: openstreetmapQueryBbox.errors }),
      );
      const second = await openstreetmapQueryBbox.handler(
        input,
        createMockContext({ tenantId: 'test', errors: openstreetmapQueryBbox.errors }),
      );
      expect(first.data_timestamp).toBeUndefined();
      expect(second.data_timestamp).toBe(first.data_timestamp);
    });
  });

  describe('error paths', () => {
    it('throws invalid_tag when amenity and tag_key are combined', async () => {
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryBbox.errors });
      const input = openstreetmapQueryBbox.input.parse({
        south: 47.5,
        west: -122.5,
        north: 47.7,
        east: -122.2,
        amenity: 'cafe',
        tag_key: 'leisure',
        tag_value: 'park',
      });
      await expect(openstreetmapQueryBbox.handler(input, ctx)).rejects.toMatchObject({
        data: { reason: 'invalid_tag' },
      });
    });

    it('treats a blank tag_value as key existence (#156)', async () => {
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryBbox.errors });
      const input = openstreetmapQueryBbox.input.parse({
        south: 47.5,
        west: -122.5,
        north: 47.7,
        east: -122.2,
        tag_key: 'leisure',
        tag_value: '',
      });
      await openstreetmapQueryBbox.handler(input, ctx);
      expect(getEnrichment(ctx).effectiveTag).toBe('leisure');
      expect(mockBuildBboxQuery).toHaveBeenCalledWith(
        expect.objectContaining({ tagKey: 'leisure' }),
      );
      expect(mockBuildBboxQuery.mock.calls[0]?.[0]).not.toHaveProperty('tagValue');
    });

    it('throws invalid_tag when neither amenity nor tag_key is provided', async () => {
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryBbox.errors });
      const input = openstreetmapQueryBbox.input.parse({
        south: 47.5,
        west: -122.5,
        north: 47.7,
        east: -122.2,
      });
      await expect(openstreetmapQueryBbox.handler(input, ctx)).rejects.toMatchObject({
        data: { reason: 'invalid_tag' },
      });
    });

    it('propagates service errors', async () => {
      mockQuery.mockRejectedValue(new Error('Overpass 503'));
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryBbox.errors });
      const input = openstreetmapQueryBbox.input.parse({
        south: 47.5,
        west: -122.5,
        north: 47.7,
        east: -122.2,
        amenity: 'cafe',
      });
      await expect(openstreetmapQueryBbox.handler(input, ctx)).rejects.toThrow('Overpass 503');
    });

    it('remaps query_timeout service error to ctx.fail with recovery.hint populated', async () => {
      mockQuery.mockRejectedValue(
        new McpError(JsonRpcErrorCode.Timeout, 'Overpass query timed out: runtime error', {
          reason: 'query_timeout',
        }),
      );
      const err = await wireError(openstreetmapQueryBbox, CAFE_BOX, { tenantId: 'test' });
      expect(err.data.reason).toBe('query_timeout');
      expect(err.data.recovery?.hint).toBeDefined();
      expect(typeof err.data.recovery?.hint).toBe('string');
    });

    it('remaps result_too_large service error to ctx.fail with recovery.hint populated', async () => {
      mockQuery.mockRejectedValue(
        new McpError(
          JsonRpcErrorCode.ServiceUnavailable,
          'Overpass ran out of memory: runtime error',
          { reason: 'result_too_large' },
        ),
      );
      const err = await wireError(openstreetmapQueryBbox, CAFE_BOX, { tenantId: 'test' });
      expect(err.data.reason).toBe('result_too_large');
      // #106: with a 256 MiB budget declared, a large within boundary is the likeliest
      // convenience call to run out of memory, so the hint names it beside the box.
      const declared =
        'Narrow the query: reduce the bounding box area or use a smaller within boundary, add more specific tag filters, limit element_types, or drop include_edit_info.';
      expect(err.data.recovery?.hint).toBe(declared);
      expect(err.text).toContain(`Recovery: ${declared}`);
    });

    it('remaps rate_limited service error to ctx.fail with recovery.hint populated', async () => {
      mockQuery.mockRejectedValue(
        new McpError(
          JsonRpcErrorCode.ServiceUnavailable,
          'Overpass returned an HTML page instead of JSON — likely rate-limited.',
          { reason: 'rate_limited' },
        ),
      );
      const err = await wireError(openstreetmapQueryBbox, CAFE_BOX, { tenantId: 'test' });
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
      const err = await wireError(openstreetmapQueryBbox, CAFE_BOX, { tenantId: 'test' });

      expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(err.data.reason).toBe('endpoints_unavailable');
      expect(err.message).toContain('connection refused');
      expect(err.data.recovery?.hint).toBe(
        openstreetmapQueryBbox.errors?.find((e) => e.reason === 'endpoints_unavailable')?.recovery,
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
      const declared = openstreetmapQueryBbox.errors?.find(
        (e) => e.reason === 'endpoints_rejected',
      )?.recovery;
      expect(declared).toBeDefined();
      const err = await wireError(openstreetmapQueryBbox, CAFE_BOX, { tenantId: 'test' });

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
      const declared = openstreetmapQueryBbox.errors?.find(
        (e) => e.reason === 'pacer_shed',
      )?.recovery;
      expect(declared).toBeDefined();
      const err = await wireError(openstreetmapQueryBbox, CAFE_BOX, { tenantId: 'test' });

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
      const err = await wireError(openstreetmapQueryBbox, CAFE_BOX, { tenantId: 'test' });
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
      return wireError(openstreetmapQueryBbox, CAFE_BOX, { tenantId: 'test' });
    };

    it('maps 504 to overpass_gateway_timeout, keeping the Timeout code', async () => {
      const err = await run(504, JsonRpcErrorCode.Timeout);
      expect(err.data.reason).toBe('overpass_gateway_timeout');
      expect(err.code).toBe(JsonRpcErrorCode.Timeout);
      const hint = err.data.recovery?.hint;
      expect(hint).toContain('reduce the bounding box area');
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
        const declared = openstreetmapQueryBbox.errors?.find((e) => e.reason === reason)?.recovery;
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
    const bbox = { south: 47.5, west: -122.5, north: 47.7, east: -122.2 };

    it('rejects metacharacters supplied via tag_value with invalid_tag', async () => {
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryBbox.errors });
      const input = openstreetmapQueryBbox.input.parse({
        ...bbox,
        tag_key: 'amenity',
        tag_value: INJECTION,
      });
      await expect(openstreetmapQueryBbox.handler(input, ctx)).rejects.toMatchObject({
        data: { reason: 'invalid_tag' },
      });
      // The injection never reaches the Overpass service.
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('rejects metacharacters supplied via tag_key with invalid_tag', async () => {
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryBbox.errors });
      const input = openstreetmapQueryBbox.input.parse({
        ...bbox,
        tag_key: 'amenity"]["name',
        tag_value: 'cafe',
      });
      await expect(openstreetmapQueryBbox.handler(input, ctx)).rejects.toMatchObject({
        data: { reason: 'invalid_tag' },
      });
    });

    it('rejects metacharacters supplied via the amenity shortcut with invalid_tag', async () => {
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryBbox.errors });
      const input = openstreetmapQueryBbox.input.parse({ ...bbox, amenity: INJECTION });
      await expect(openstreetmapQueryBbox.handler(input, ctx)).rejects.toMatchObject({
        data: { reason: 'invalid_tag' },
      });
    });
  });

  describe('invalid bbox geometry (#22)', () => {
    it('throws invalid_bbox when south exceeds north, before touching Overpass', async () => {
      const err = await wireError(
        openstreetmapQueryBbox,
        { south: 47.615, west: -122.335, north: 47.609, east: -122.325, amenity: 'cafe', limit: 3 },
        { tenantId: 'test' },
      );
      expect(err.data.reason).toBe('invalid_bbox');
      expect(err.data.recovery?.hint).toBeDefined();
      expect(typeof err.data.recovery?.hint).toBe('string');
      // Invalid geometry is rejected before building or sending the query.
      expect(mockBuildBboxQuery).not.toHaveBeenCalled();
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('passes an antimeridian box (west > east) through the guard to buildBboxQuery', async () => {
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryBbox.errors });
      // Bering Strait crossing: south < north is valid, but west (170) > east (-170).
      const input = openstreetmapQueryBbox.input.parse({
        south: 65,
        west: 170,
        north: 66,
        east: -170,
        tag_key: 'natural',
        tag_value: 'peak',
      });
      await openstreetmapQueryBbox.handler(input, ctx);
      expect(mockBuildBboxQuery).toHaveBeenCalledWith(
        expect.objectContaining({ south: 65, west: 170, north: 66, east: -170 }),
      );
    });

    /**
     * Regression for #40: a crossing box is accepted but nothing in the input schema
     * said so, so the semantics were discoverable only by triggering the latitude
     * error and reading its recovery hint. Overpass evaluates a west > east box as
     * the union of west..180 and -180..east — verified against the default endpoint,
     * where a crossing box returns exactly the elements its two halves return.
     */
    it('documents the crossing semantics on the longitude bounds', () => {
      const shape = openstreetmapQueryBbox.input.shape;
      expect(shape.west.description).toContain('antimeridian-crossing box');
      expect(shape.west.description).toContain('union of west..180 and -180..east');
      expect(shape.east.description).toContain('antimeridian crossing');
    });
  });

  describe('offset paging (#24)', () => {
    const bbox = { south: 47.5, west: -122.5, north: 47.7, east: -122.2 };
    const makePois = (n: number): OverpassPoi[] =>
      Array.from({ length: n }, (_, i) => ({
        osm_type: 'node' as const,
        osm_id: i + 1,
        tags: { amenity: 'cafe' },
      }));

    it('re-slices at the offset and recomputes truncated + nextOffset', async () => {
      mockNormalizeElements.mockReturnValue(makePois(30));
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryBbox.errors });
      const input = openstreetmapQueryBbox.input.parse({
        ...bbox,
        amenity: 'cafe',
        limit: 10,
        offset: 10,
      });
      const result = await openstreetmapQueryBbox.handler(input, ctx);

      // Page 2 = element IDs 11..20 (offset 10, limit 10), NOT the offset-0 page.
      expect(result.elements.map((e) => e.osm_id)).toEqual([
        11, 12, 13, 14, 15, 16, 17, 18, 19, 20,
      ]);
      const enrichment = getEnrichment(ctx);
      expect(enrichment.totalFound).toBe(30);
      expect(enrichment.truncated).toBe(true);
      expect(enrichment.nextOffset).toBe(20);
    });

    it('clears truncated and omits nextOffset on the final page', async () => {
      mockNormalizeElements.mockReturnValue(makePois(15));
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryBbox.errors });
      const input = openstreetmapQueryBbox.input.parse({
        ...bbox,
        amenity: 'cafe',
        limit: 10,
        offset: 10,
      });
      const result = await openstreetmapQueryBbox.handler(input, ctx);

      // Only IDs 11..15 remain past offset 10.
      expect(result.elements.map((e) => e.osm_id)).toEqual([11, 12, 13, 14, 15]);
      const enrichment = getEnrichment(ctx);
      expect(enrichment.truncated).toBe(false);
      expect(enrichment.nextOffset).toBeUndefined();
    });

    it('offset=0 (default) reproduces the pre-offset slice and truncation', async () => {
      mockNormalizeElements.mockReturnValue(makePois(30));
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryBbox.errors });
      const input = openstreetmapQueryBbox.input.parse({ ...bbox, amenity: 'cafe', limit: 20 });
      const result = await openstreetmapQueryBbox.handler(input, ctx);

      expect(result.elements.map((e) => e.osm_id)[0]).toBe(1);
      expect(result.elements).toHaveLength(20);
      const enrichment = getEnrichment(ctx);
      expect(enrichment.truncated).toBe(true);
      expect(enrichment.nextOffset).toBe(20);
    });
  });

  describe('exhausted offset (#27)', () => {
    const exhaustedBbox = { south: 47.618, west: -122.352, north: 47.623, east: -122.346 };
    const makePois = (n: number): OverpassPoi[] =>
      Array.from({ length: n }, (_, i) => ({
        osm_type: 'node' as const,
        osm_id: i + 1,
        tags: { amenity: 'cafe' },
      }));

    it('reports the offset as past the end instead of blaming the bounding box', async () => {
      mockNormalizeElements.mockReturnValue(makePois(7));
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryBbox.errors });
      const input = openstreetmapQueryBbox.input.parse({
        ...exhaustedBbox,
        amenity: 'cafe',
        limit: 2,
        offset: 999,
      });
      const result = await openstreetmapQueryBbox.handler(input, ctx);

      expect(result.elements).toEqual([]);
      const enrichment = getEnrichment(ctx);
      expect(enrichment.totalFound).toBe(7);
      expect(enrichment.truncated).toBe(false);
      // Reports the real match count and a valid retry offset (7 matches, limit 2 → 5).
      expect(enrichment.notice).toContain('Offset 999 is past the end');
      expect(enrichment.notice).toContain('7 amenity=cafe features matched');
      expect(enrichment.notice).toContain('offset 5');
      expect(enrichment.notice).not.toContain('Try a larger bbox');
    });

    it('emits notice text distinct from the genuine zero-match case', async () => {
      const noticeFor = async (pois: OverpassPoi[], offset: number) => {
        mockNormalizeElements.mockReturnValue(pois);
        const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryBbox.errors });
        const input = openstreetmapQueryBbox.input.parse({
          ...exhaustedBbox,
          amenity: 'cafe',
          limit: 2,
          offset,
        });
        await openstreetmapQueryBbox.handler(input, ctx);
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
          'Offset 40 is past the end of the result set: 3 amenity=cafe features matched in the specified bounding box, which fit in one page of 5. Retry with offset 0.',
      },
      {
        label: 'total equal to the limit',
        total: 5,
        limit: 5,
        expected:
          'Offset 40 is past the end of the result set: 5 amenity=cafe features matched in the specified bounding box, which fit in one page of 5. Retry with offset 0.',
      },
    ])(
      'names one retry offset when the match set fits in one page ($label)',
      async ({ total, limit, expected }) => {
        mockNormalizeElements.mockReturnValue(makePois(total));
        const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryBbox.errors });
        const input = openstreetmapQueryBbox.input.parse({
          ...exhaustedBbox,
          amenity: 'cafe',
          limit,
          offset: 40,
        });
        const result = await openstreetmapQueryBbox.handler(input, ctx);

        expect(result.elements).toEqual([]);
        const enrichment = getEnrichment(ctx);
        expect(enrichment.totalFound).toBe(total);
        expect(enrichment.notice).toBe(expected);
        expect(enrichment.notice).not.toContain('Try a larger bbox');
        expect(enrichment.notice).not.toContain('for the first');
      },
    );
  });

  /** #105: a limit above 500 is clamped to 500 rather than rejected. */
  describe('limit clamp (#105)', () => {
    const bbox = { south: 47.5, west: -122.5, north: 47.7, east: -122.2 };
    const makePois = (n: number): OverpassPoi[] =>
      Array.from({ length: n }, (_, i) => ({
        osm_type: 'node' as const,
        osm_id: i + 1,
        tags: { amenity: 'cafe' },
      }));
    const CLAMP = "Requested limit 600 exceeds this tool's maximum of 500, so 500 was applied.";
    it('serves 500 of 700, then the remaining 200 at the nextOffset it returned', async () => {
      mockNormalizeElements.mockReturnValue(makePois(700));
      const first = await runToolContract(openstreetmapQueryBbox, {
        ...bbox,
        amenity: 'cafe',
        limit: 600,
      });
      const page1 = first.structuredContent as {
        elements: { osm_id: number }[];
        nextOffset?: number;
      };
      expect(page1.elements).toHaveLength(500);
      expect(page1.elements.at(-1)?.osm_id).toBe(500);
      expect(first.structuredContent).toMatchObject({
        totalFound: 700,
        truncated: true,
        nextOffset: 500,
        limitNotice: CLAMP,
      });
      expect(markdownText(textOf(first.content))).toContain(`Limit Clamped: ${CLAMP}`);

      const second = await runToolContract(openstreetmapQueryBbox, {
        ...bbox,
        amenity: 'cafe',
        limit: 600,
        offset: page1.nextOffset,
      });
      const page2 = second.structuredContent as { elements: { osm_id: number }[] };
      expect(page2.elements.map((e) => e.osm_id)).toEqual(
        Array.from({ length: 200 }, (_, i) => i + 501),
      );
      expect(second.structuredContent).toMatchObject({ truncated: false, limitNotice: CLAMP });
      expect(second.structuredContent).not.toHaveProperty('nextOffset');
    });

    it('computes the past-end retry offset from the applied limit', async () => {
      mockNormalizeElements.mockReturnValue(makePois(700));
      const result = await runToolContract(openstreetmapQueryBbox, {
        ...bbox,
        amenity: 'cafe',
        limit: 600,
        offset: 900,
      });
      const notice =
        'Offset 900 is past the end of the result set: 700 amenity=cafe features matched in the specified bounding box. Retry with offset 200 for the last page, or offset 0 for the first.';
      expect(result.structuredContent).toMatchObject({ notice, limitNotice: CLAMP });
      const text = textOf(result.content);
      expect(text.split(notice)).toHaveLength(2);
      expect(text.split(CLAMP)).toHaveLength(2);
    });

    /** The schema sets no ceiling above the clamp; tool-surface.test.ts pins its maximum. */
    it('accepts the numeric string "600" and writes nothing at 500', async () => {
      mockNormalizeElements.mockReturnValue(makePois(700));
      const stringLimit = await runToolContract(openstreetmapQueryBbox, {
        ...bbox,
        amenity: 'cafe',
        limit: '600',
      } as never);
      expect(stringLimit.structuredContent).toMatchObject({ limitNotice: CLAMP, nextOffset: 500 });

      const atCap = await runToolContract(openstreetmapQueryBbox, {
        ...bbox,
        amenity: 'cafe',
        limit: 500,
      });
      expect(atCap.structuredContent).not.toHaveProperty('limitNotice');
    });
  });

  describe('format', () => {
    it('renders element with all key fields', () => {
      const output = {
        elements: [
          {
            osm_type: 'way' as const,
            osm_id: 444555666,
            lat: 47.62,
            lon: -122.35,
            name: 'Green Pharmacy',
            tags: { amenity: 'pharmacy', name: 'Green Pharmacy' },
          },
        ],
        data_timestamp: '2025-02-01T00:00:00Z',
        attribution: 'Data © OpenStreetMap contributors, ODbL 1.0',
      };
      const blocks = openstreetmapQueryBbox.format!(output);
      expect(blocks[0]!.type).toBe('text');
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('Green Pharmacy');
      expect(text).toContain('W444555666');
      expect(text).toContain('47.62');
      expect(text).toContain('-122.35');
      expect(text).toContain('amenity=pharmacy');
      expect(text).toContain('OpenStreetMap');
    });

    it('renders the returned count in the header', () => {
      const output = {
        elements: [{ osm_type: 'node' as const, osm_id: 1, tags: { amenity: 'cafe' } }],
        data_timestamp: '2025-02-01T00:00:00Z',
        attribution: 'Data © OpenStreetMap contributors, ODbL 1.0',
      };
      const blocks = openstreetmapQueryBbox.format!(output);
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('1 feature returned');
    });

    // #43: the fabricated timestamp reached content[] as well, so the guard has to
    // live in format() too.
    it('omits the "Data as of" line when no timestamp was reported', () => {
      const blocks = openstreetmapQueryBbox.format!({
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
 * #127: `sort_by` ranks the whole match set by a numeric tag before `offset` and `limit` cut the
 * page; #125: `tag_keys` cuts the page's tags last, after that ranking. The 158 peaks are what
 * openstreetmap_query_bbox returned for `within: "R1399219"` (Mount Rainier National Park),
 * natural=peak, `filters: [{ key: "ele" }]`, `limit: 500` from overpass.nextgis.com on 2026-11-11
 * (data as of 2026-11-11T13:49:05Z), rebuilt into the body that call parses: the count sentinel
 * and the scope print, then the nodes in Overpass's id order. Every call here is served that one
 * parsed object, as an identical in-flight call shares it (#89), through the real
 * normalizeElements, which hands each feature's tags out by reference.
 */
describe('openstreetmapQueryBbox sort_by (#127) and tag_keys (#125)', () => {
  const RAINIER = JSON.parse(
    readFileSync(
      new URL('../services/overpass/fixtures/rainier-peaks-within-live.json', import.meta.url),
      'utf8',
    ),
  ) as OverpassResponse;
  const builder = new OverpassService({} as AppConfig, {} as StorageService);
  const PEAKS = {
    south: 46.7,
    west: -122,
    north: 47,
    east: -121.4,
    tag_key: 'natural',
    tag_value: 'peak',
    filters: [{ key: 'ele' }],
  };
  /** The five highest and five lowest `ele` values of the 158, read off the capture. */
  const HIGHEST = [
    ['Columbia Crest', '4392'],
    ['Point Success', '4302'],
    ['Liberty Cap', '4297'],
    ['Gibraltar Rock', '3863'],
    ['Tahoma Cleaver', '3533'],
  ];
  const LOWEST = [
    ['Cougar Rock', '1148'],
    ['Pigeon Peak', '1297'],
    ['Sweet Peak', '1355'],
    ['August Peak', '1416'],
    ['Tumtum Peak', '1425.9'],
  ];

  type Peak = { osm_id: number; name?: string; tags: Record<string, string> };
  type Result = Awaited<ReturnType<typeof runToolContract>>;
  const peaksOf = (result: Result) => (result.structuredContent as { elements: Peak[] }).elements;
  const named = (result: Result) => peaksOf(result).map((peak) => [peak.name, peak.tags.ele]);
  const run = (extra: Record<string, unknown> = {}) =>
    runToolContract(openstreetmapQueryBbox, { ...PEAKS, ...extra });

  let response: OverpassResponse;

  beforeEach(() => {
    response = structuredClone(RAINIER);
    mockBuildBboxQuery.mockReset().mockReturnValue('[out:json];natural=peak, ele');
    mockQuery.mockReset().mockImplementation(async () => response);
    mockNormalizeElements
      .mockReset()
      .mockImplementation((elements) => builder.normalizeElements(elements));
  });

  it('serves Overpass id order without sort_by, with nothing counted unranked', async () => {
    const result = await run({ limit: 5 });
    expect(named(result)).toEqual([
      ['Three Way Peak', '2071.4'],
      ['Paul Peak', '1454'],
      ['Florence Peak', '1650'],
      ['Copper Mountain', '1921'],
      ['Hessong Rock', '1946'],
    ]);
    expect(result.structuredContent).toMatchObject({
      totalFound: 158,
      truncated: true,
      nextOffset: 5,
    });
    expect(result.structuredContent).not.toHaveProperty('unrankedCount');
    expect(textOf(result.content)).not.toContain('Unranked');
  });

  it('ranks the whole set by ele before the page is cut, largest first by default', async () => {
    const plain = await run({ limit: 5 });
    const ranked = await run({ limit: 5, sort_by: { key: 'ele' } });

    expect(named(ranked)).toEqual(HIGHEST);
    expect(ranked.structuredContent).toMatchObject({
      totalFound: 158,
      truncated: true,
      nextOffset: 5,
      unrankedCount: 0,
    });
    const {
      elements: _ranked,
      unrankedCount: _count,
      ...rankedRest
    } = ranked.structuredContent as Record<string, unknown>;
    const { elements: _plain, ...plainRest } = plain.structuredContent as Record<string, unknown>;
    expect(rankedRest).toEqual(plainRest);
    // One query text for both calls, so one cache entry serves either.
    expect(mockBuildBboxQuery.mock.calls[1]).toEqual(mockBuildBboxQuery.mock.calls[0]);
    expect(mockQuery.mock.calls[1]?.[0]).toBe(mockQuery.mock.calls[0]?.[0]);

    const text = textOf(ranked.content);
    expect(text).toContain('**5 features returned**');
    expect(text.indexOf('## Columbia Crest\n**OSM:** N7677147230')).toBeLessThan(
      text.indexOf('## Point Success'),
    );
    expect(markdownText(text)).toContain('Unranked by sort_by: 0');
  });

  it('puts the smallest values first under order "asc"', async () => {
    const result = await run({ limit: 5, sort_by: { key: 'ele', order: 'asc' } });
    expect(named(result)).toEqual(LOWEST);
    expect(result.structuredContent).toMatchObject({ unrankedCount: 0, nextOffset: 5 });
  });

  it('pages the ranking deterministically over one shared result, leaving its order alone', async () => {
    const whole = await run({ limit: 500, sort_by: { key: 'ele' } });
    expect(peaksOf(whole)).toHaveLength(158);
    const pages: Peak[] = [];
    let offset: number | undefined = 0;
    const nextOffsets: (number | undefined)[] = [];
    while (offset !== undefined) {
      const page = await run({ limit: 50, offset, sort_by: { key: 'ele' } });
      pages.push(...peaksOf(page));
      offset = (page.structuredContent as { nextOffset?: number }).nextOffset;
      nextOffsets.push(offset);
    }
    expect(nextOffsets).toEqual([50, 100, 150, undefined]);
    expect(pages.map((peak) => peak.osm_id)).toEqual(peaksOf(whole).map((peak) => peak.osm_id));
    const values = pages.map((peak) => Number(peak.tags.ele));
    expect(values).toEqual(values.toSorted((a, b) => b - a));

    // The shared result keeps Overpass's order, so the next unsorted call reads it unchanged.
    const featureIds = response.elements.slice(2).map((element) => element.id);
    expect(featureIds).toEqual(featureIds.toSorted((a, b) => a - b));
    expect(named(await run({ limit: 5 }))[0]).toEqual(['Three Way Peak', '2071.4']);
  });

  it('keeps tied values in Overpass id order under both orders', async () => {
    for (const order of ['desc', 'asc'] as const) {
      const result = await run({ limit: 500, sort_by: { key: 'ele', order } });
      const tied = peaksOf(result).filter((peak) => peak.tags.ele === '1917');
      expect(tied).toHaveLength(3);
      const ids = tied.map((peak) => peak.osm_id);
      expect(ids).toEqual(ids.toSorted((a, b) => a - b));
      const at = peaksOf(result).findIndex((peak) => peak.tags.ele === '1917');
      expect(peaksOf(result).slice(at, at + 3)).toEqual(tied);
    }
  });

  it('follows the ranked peaks with the unparseable and missing values, in id order, and counts them', async () => {
    const edit = (name: string, ele: string | undefined) => {
      const element = response.elements.find((el) => el.tags?.name === name);
      if (!element?.tags) throw new Error(`no ${name} in the capture`);
      if (ele === undefined) delete element.tags.ele;
      else element.tags.ele = ele;
    };
    edit('Columbia Crest', '14411ft');
    edit('Point Success', '4,302');
    edit('Liberty Cap', undefined);
    // Liberty Cap (348178708), Point Success (356546139), Columbia Crest (7677147230).
    const tail = [
      ['Liberty Cap', undefined],
      ['Point Success', '4,302'],
      ['Columbia Crest', '14411ft'],
    ];

    const desc = await run({ limit: 500, sort_by: { key: 'ele' } });
    expect(named(desc).slice(0, 3)).toEqual([
      ['Gibraltar Rock', '3863'],
      ['Tahoma Cleaver', '3533'],
      ['Saint Andrews Rock', '3520'],
    ]);
    expect(named(desc).slice(-3)).toEqual(tail);
    expect(desc.structuredContent).toMatchObject({ totalFound: 158, unrankedCount: 3 });
    expect(markdownText(textOf(desc.content))).toContain('Unranked by sort_by: 3');

    const ascLastPage = await run({ limit: 5, offset: 155, sort_by: { key: 'ele', order: 'asc' } });
    expect(named(ascLastPage)).toEqual(tail);
    expect(ascLastPage.structuredContent).toMatchObject({ truncated: false, unrankedCount: 3 });
    expect(ascLastPage.structuredContent).not.toHaveProperty('nextOffset');
  });

  it('serves the call without sort_by, byte for byte, when sort_by carries a blank key', async () => {
    const plain = await run({ limit: 5 });
    const blank = await run({ limit: 5, sort_by: { key: '  ', order: 'asc' } });
    expect(JSON.stringify(blank.structuredContent)).toBe(JSON.stringify(plain.structuredContent));
    expect(JSON.stringify(blank.content)).toBe(JSON.stringify(plain.content));
  });

  it('ranks on the full tags when tag_keys leaves the sort key out', async () => {
    const result = await run({ limit: 5, sort_by: { key: 'ele' }, tag_keys: ['name'] });
    expect(peaksOf(result).map((peak) => [peak.name, peak.tags])).toEqual(
      HIGHEST.map(([name]) => [name, { name }]),
    );
    expect(result.structuredContent).toMatchObject({ unrankedCount: 0, effectiveTagKeys: 'name' });
    expect(markdownText(textOf(result.content))).toContain('Tags Returned: name');
  });

  it('ranks and cuts by the keys as resolved: trimmed, blanks and repeats dropped', async () => {
    const result = await run({
      limit: 5,
      sort_by: { key: ' ele ' },
      tag_keys: [' ele ', '', 'ele', 'name'],
    });
    expect(peaksOf(result).map((peak) => peak.tags)).toEqual(
      HIGHEST.map(([name, ele]) => ({ ele, name })),
    );
    expect(result.structuredContent).toMatchObject({
      unrankedCount: 0,
      effectiveTagKeys: 'ele, name',
    });
    expect(markdownText(textOf(result.content))).toContain('Tags Returned: ele, name');
  });

  it('cuts each page to tag_keys on both surfaces and leaves the shared tags whole', async () => {
    const full = await run({ limit: 5 });
    const cut = await run({ limit: 5, tag_keys: ['ele', 'wikipedia'] });
    expect(peaksOf(cut).map((peak) => peak.tags)).toEqual([
      { ele: '2071.4', wikipedia: 'en:Three Way Peak' },
      { ele: '1454' },
      { ele: '1650' },
      { ele: '1921', wikipedia: 'en:Copper Mountain (Pierce County, Washington)' },
      { ele: '1946' },
    ]);
    expect(peaksOf(cut).map((peak) => peak.name)).toEqual(peaksOf(full).map((peak) => peak.name));
    const text = textOf(cut.content);
    expect(text).toContain('## Three Way Peak\n**OSM:** N285762963\n');
    expect(text).toContain('**Tags:** ele=2071.4, wikipedia=en:Three Way Peak\n');
    expect(text).toContain('**Tags:** ele=1454\n');
    expect(text).not.toContain('wikidata');
    expect(text).not.toContain('gnis');
    expect(markdownText(text)).toContain('Tags Returned: ele, wikipedia');

    // The parsed object both calls read still holds every tag, so the next call gets them all.
    const again = await run({ limit: 5 });
    expect(JSON.stringify(again.structuredContent)).toBe(JSON.stringify(full.structuredContent));
    expect(peaksOf(again)[0]?.tags).toEqual({
      ele: '2071.4',
      name: 'Three Way Peak',
      natural: 'peak',
      wikidata: 'Q56277907',
      wikipedia: 'en:Three Way Peak',
    });

    const empty = await run({ limit: 5, tag_keys: [] });
    expect(JSON.stringify(empty.content)).toBe(JSON.stringify(full.content));
  });

  it('rejects 51 tag keys and a malformed sort_by at the schema, before any query', async () => {
    const keys = (n: number) => Array.from({ length: n }, (_, i) => `key${i}`);
    for (const extra of [
      { tag_keys: keys(51) },
      { sort_by: { key: 'ele', direction: 'asc' } },
      { sort_by: { key: 'ele', order: 'descending' } },
      { sort_by: { order: 'asc' } },
    ]) {
      const result = await run(extra);
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.InvalidParams },
      });
    }
    expect(mockQuery).not.toHaveBeenCalled();

    const atCap = await run({
      limit: 1,
      tag_keys: [...keys(49), 'ele'],
      sort_by: { key: 'ele', order: 'asc' },
    });
    expect(atCap.isError).not.toBe(true);
    expect(peaksOf(atCap).map((peak) => peak.tags)).toEqual([{ ele: '1148' }]);
  });
});

describe('openstreetmapQueryBbox include_edit_info (#166)', () => {
  const builder = new OverpassService({} as AppConfig, {} as StorageService);
  const BOX = {
    south: 45.45,
    west: -122.75,
    north: 45.58,
    east: -122.55,
    tag_key: 'leisure',
    tag_value: 'park',
  };

  beforeEach(() => {
    mockBuildBboxQuery.mockReset().mockImplementation((params) => builder.buildBboxQuery(params));
    mockNormalizeElements
      .mockReset()
      .mockImplementation((elements) => builder.normalizeElements(elements));
    mockQuery.mockReset().mockResolvedValue({
      version: 0.6,
      osm3s: { timestamp_osm_base: '2026-12-20T00:00:00Z' },
      elements: [
        {
          type: 'way',
          id: 42,
          center: { lat: 45.52, lon: -122.62 },
          timestamp: '2023-11-23T11:28:19Z',
          version: 7,
          changeset: 144364939,
          tags: { leisure: 'park', name: 'Laurelhurst Park' },
        },
        {
          type: 'node',
          id: 43,
          lat: 45.51,
          lon: -122.63,
          timestamp: '2009-03-01T00:00:00Z',
          tags: { leisure: 'park' },
        },
      ] as OverpassElement[],
    });
  });

  it('threads includeEditInfo and stripEditExtras, surfaces edit metadata sparsely on both surfaces, and keeps false identical to omitted', async () => {
    const omitted = await runToolContract(openstreetmapQueryBbox, BOX);
    const explicitFalse = await runToolContract(openstreetmapQueryBbox, {
      ...BOX,
      include_edit_info: false,
    });
    expect(mockBuildBboxQuery.mock.calls[1]).toEqual(mockBuildBboxQuery.mock.calls[0]);
    expect(JSON.stringify(explicitFalse.structuredContent)).toBe(
      JSON.stringify(omitted.structuredContent),
    );
    expect(JSON.stringify(explicitFalse.content)).toBe(JSON.stringify(omitted.content));

    mockBuildBboxQuery.mockClear();
    mockQuery.mockClear();
    const withMeta = await runToolContract(openstreetmapQueryBbox, {
      ...BOX,
      include_edit_info: true,
    });

    expect(withMeta.isError).not.toBe(true);
    expect(mockBuildBboxQuery.mock.calls[0]?.[0]).toMatchObject({ includeEditInfo: true });
    expect(mockQuery.mock.calls[0]?.[0]).toContain('out center meta;');
    expect((mockQuery.mock.calls[0] as unknown[])[3]).toEqual({ stripEditExtras: true });

    const elements = (withMeta.structuredContent as { elements: Array<Record<string, unknown>> })
      .elements;
    expect(elements[0]).toMatchObject({
      osm_id: 42,
      last_edited: '2023-11-23T11:28:19Z',
      version: 7,
      changeset: 144364939,
    });
    // Sparse: node 43 carried only timestamp.
    expect(elements[1]).toMatchObject({ osm_id: 43, last_edited: '2009-03-01T00:00:00Z' });
    expect(elements[1]).not.toHaveProperty('version');
    expect(elements[1]).not.toHaveProperty('changeset');

    const text = textOf(withMeta.content);
    expect(text).toContain('**Last edited:** 2023-11-23T11:28:19Z');
    expect(text).toContain('**Version:** 7');
    expect(text).toContain('**Changeset:** 144364939');
    expect(text).toContain('**Last edited:** 2009-03-01T00:00:00Z');
  });

  it('escapes hostile last_edited text in format() while keeping raw value in structuredContent', () => {
    const hostile = '2024-01-01 *bold* [link](https://evil.example)';
    const blocks = openstreetmapQueryBbox.format!({
      elements: [
        {
          osm_type: 'way',
          osm_id: 1,
          last_edited: hostile,
          version: 3,
          changeset: 99,
          tags: { leisure: 'park' },
        },
      ],
      attribution: 'Data © OpenStreetMap contributors, ODbL 1.0',
    });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('\\*bold\\*');
    expect(text).not.toMatch(/(?<!\\)\]\(/);
    expect(markdownText(text)).toContain(`Last edited: ${hostile}`);
  });

  it('remaps query_unsupported with non-retryable notice severity and drop-include_edit_info recovery', async () => {
    mockQuery.mockRejectedValue(
      new McpError(
        JsonRpcErrorCode.ServiceUnavailable,
        'No configured Overpass endpoint holds the data this query reads — https://overpass.example: no meta data.',
        {
          reason: 'query_unsupported',
          retryable: false,
          errorSource: 'OverpassEndpointsUnsupported',
        },
      ),
    );
    const err = await wireError(
      openstreetmapQueryBbox,
      { ...BOX, include_edit_info: true },
      { tenantId: 'test' },
    );
    expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(err.data).toMatchObject({ reason: 'query_unsupported', retryable: false });
    expect(err.data.recovery?.hint).toContain('include_edit_info');
    expect(err.text).toContain('(reason query_unsupported · not retryable');
  });

  it('rejects non-boolean include_edit_info at the schema before hitting Overpass', async () => {
    const result = await runToolContract(openstreetmapQueryBbox, {
      ...BOX,
      include_edit_info: 'invalid',
    } as never);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams },
    });
    expect(mockQuery).not.toHaveBeenCalled();
  });
});
