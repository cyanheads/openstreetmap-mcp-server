/**
 * @fileoverview Regression for #77 — the Nominatim tools emit `lat`, `lon` and
 * `boundingbox` as numbers, so a coordinate copied out of one validates against the
 * Overpass tools that consume it. Every fixture below is a verbatim Nominatim jsonv2
 * body, driven through the real service (only the HTTP call is faked), so the parse
 * under test actually runs instead of being stubbed out by a service-level mock.
 * @module tests/tools/openstreetmap-coordinate-numbers.tool.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { McpError } from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { fetchWithTimeout } from '@cyanheads/mcp-ts-core/utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openstreetmapLookupObjects } from '@/mcp-server/tools/definitions/openstreetmap-lookup-objects.tool.js';
import { openstreetmapQueryBbox } from '@/mcp-server/tools/definitions/openstreetmap-query-bbox.tool.js';
import { openstreetmapQueryNearby } from '@/mcp-server/tools/definitions/openstreetmap-query-nearby.tool.js';
import { openstreetmapReverseGeocode } from '@/mcp-server/tools/definitions/openstreetmap-reverse-geocode.tool.js';
import { openstreetmapSearchPlaces } from '@/mcp-server/tools/definitions/openstreetmap-search-places.tool.js';
import { initNominatimService } from '@/services/nominatim/nominatim-service.js';
import { contentText as formatText } from '../helpers/content.js';
import { type ContractError, captureThrown } from '../helpers/handler-error.js';
import { markdownText } from '../helpers/markdown.js';

vi.mock('@/config/server-config.js', () => ({
  getServerConfig: () => ({
    nominatimBaseUrl: 'https://nominatim.openstreetmap.org',
    overpassBaseUrl: 'https://overpass-api.de/api/interpreter',
    nominatimUserAgent: 'openstreetmap-mcp-server/test',
  }),
}));

vi.mock('@cyanheads/mcp-ts-core/utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cyanheads/mcp-ts-core/utils')>();
  return {
    ...actual,
    fetchWithTimeout: vi.fn(async () => new Response('[]', { status: 200 })),
  };
});

const mockFetch = vi.mocked(fetchWithTimeout);

// --- verbatim Nominatim jsonv2 bodies ------------------------------------

/** `/search?q=Tremp Lleida Spain&limit=1` — the chain #76 reported failing. */
const SEARCH_BODY = `[{"place_id":84433023,"licence":"Data © OpenStreetMap contributors, ODbL 1.0. http://osm.org/copyright","osm_type":"relation","osm_id":343014,"lat":"42.1669782","lon":"0.8950137","category":"boundary","type":"administrative","place_rank":16,"importance":0.5456084868702602,"addresstype":"town","name":"Tremp","display_name":"Tremp, Pallars Jussà, Lleida, Catalunya, España","address":{"town":"Tremp","county":"Pallars Jussà","state_district":"Lleida","ISO3166-2-lvl6":"ES-L","state":"Catalunya","ISO3166-2-lvl4":"ES-CT","country":"España","country_code":"es"},"boundingbox":["42.1099808","42.3758816","0.6953014","0.9717633"]}]`;

/** `/reverse?lat=42.1669782&lon=0.8950137&zoom=18` — a bare object, not an array. */
const REVERSE_BODY = `{"place_id":84346090,"licence":"Data © OpenStreetMap contributors, ODbL 1.0. http://osm.org/copyright","osm_type":"way","osm_id":320367256,"lat":"42.1669694","lon":"0.8950311","category":"highway","type":"pedestrian","place_rank":26,"importance":0.053394303044174835,"addresstype":"road","name":"Plaça de Francesc Pujol","display_name":"Plaça de Francesc Pujol, Tremp, Pallars Jussà, Lleida, Catalunya, 25620, España","address":{"road":"Plaça de Francesc Pujol","town":"Tremp","county":"Pallars Jussà","state_district":"Lleida","ISO3166-2-lvl6":"ES-L","state":"Catalunya","ISO3166-2-lvl4":"ES-CT","postcode":"25620","country":"España","country_code":"es"},"boundingbox":["42.1668933","42.1670342","0.8949175","0.8951315"]}`;

/** `/lookup?osm_ids=R343014` — the osm_type/osm_id the search result hands out. */
const LOOKUP_BODY = `[{"place_id":84183574,"licence":"Data © OpenStreetMap contributors, ODbL 1.0. http://osm.org/copyright","osm_type":"relation","osm_id":343014,"lat":"42.1669782","lon":"0.8950137","category":"boundary","type":"administrative","place_rank":16,"importance":0.5456084868702602,"addresstype":"town","name":"Tremp","display_name":"Tremp, Pallars Jussà, Lleida, Catalunya, España","address":{"town":"Tremp","county":"Pallars Jussà","state_district":"Lleida","ISO3166-2-lvl6":"ES-L","state":"Catalunya","ISO3166-2-lvl4":"ES-CT","country":"España","country_code":"es"},"boundingbox":["42.1099808","42.3758816","0.6953014","0.9717633"]}]`;

/**
 * `/search?q=Antarctica&limit=1` — Nominatim pads every coordinate to seven decimal
 * places, so a whole-degree bound arrives as `"-180.0000000"`. The one place the
 * rendered text is not byte-for-byte what it was before the parse landed.
 */
const PADDED_SEARCH_BODY = `[{"place_id":85003734,"licence":"Data © OpenStreetMap contributors, ODbL 1.0. http://osm.org/copyright","osm_type":"relation","osm_id":2186646,"lat":"-72.8438691","lon":"0.0000000","category":"boundary","type":"administrative","place_rank":4,"importance":0.6,"addresstype":"continent","name":"Antarctica","display_name":"Antarctica","boundingbox":["-85.0511289","-59.9999999","-180.0000000","180.0000000"]}]`;

/** `/reverse` over open ocean — HTTP 200 with an error body and no place fields. */
const NO_COVERAGE_BODY = `{"error":"Unable to geocode"}`;

/**
 * Compact verbatim Nominatim jsonv2 payloads captured from live `/lookup?osm_ids=W50898115,R62422&format=jsonv2&addressdetails=1&extratags=1&namedetails=1` (#161).
 */
const SEATAC_NAMEDETAILS_WIRE = `{"place_id":307433771,"osm_type":"way","osm_id":50898115,"lat":"47.4480000","lon":"-122.3090000","category":"aeroway","type":"aerodrome","place_rank":30,"importance":0.65,"addresstype":"aeroway","name":"Seattle-Tacoma International Airport","display_name":"Seattle-Tacoma International Airport, SeaTac, King County, Washington, United States","extratags":{"ele":"129","wikidata":"Q14295","operator":"Port of Seattle"},"namedetails":{"faa":"SEA","ref":"SEA","iata":"SEA","icao":"KSEA","name":"Seattle-Tacoma International Airport","name:ja":"シアトル・タコマ国際空港","alt_name":"Sea-Tac Airport;SEA Airport"}}`;

const BERLIN_NAMEDETAILS_WIRE = `{"place_id":298123456,"osm_type":"relation","osm_id":62422,"lat":"52.5170365","lon":"13.3888599","category":"boundary","type":"administrative","place_rank":8,"importance":0.79,"addresstype":"city","name":"Berlin","display_name":"Berlin, Deutschland","extratags":{"admin_level":"4","wikidata":"Q64"},"namedetails":{"ref":"BE","name":"Berlin","name:en":"Berlin","name:ja":"ベルリン州","alt_name":"Berlin","ISO3166-2":"DE-BE","official_name":"Berlin","_place_name:ja":"ベルリン","_place_name:vi":"Béc-lin"}}`;

const EMPTY_MAPS_WIRE = `{"place_id":990011,"osm_type":"node","osm_id":123456,"lat":"47.6000000","lon":"-122.3000000","display_name":"Unnamed corner, Seattle, WA","extratags":{},"namedetails":null}`;

function respondWith(body: string) {
  mockFetch.mockImplementation(async () => new Response(body, { status: 200 }));
}

/**
 * A fresh tenant per call: the service caches on `ctx.state`, so reusing one tenant
 * across fixtures would serve the first body to every later test.
 */
function tenant(): string {
  return `t-${Math.random().toString(36).slice(2)}`;
}

async function runSearch(body = SEARCH_BODY) {
  respondWith(body);
  const result = await openstreetmapSearchPlaces.handler(
    openstreetmapSearchPlaces.input.parse({ query: 'Tremp Lleida Spain', limit: 1 }),
    createMockContext({ tenantId: tenant(), errors: openstreetmapSearchPlaces.errors }),
  );
  // `structuredContent` is the schema-stripped result, not the raw handler return.
  return openstreetmapSearchPlaces.output.parse(result);
}

async function runReverse(body = REVERSE_BODY) {
  respondWith(body);
  const result = await openstreetmapReverseGeocode.handler(
    openstreetmapReverseGeocode.input.parse({ lat: 42.1669782, lon: 0.8950137 }),
    createMockContext({ tenantId: tenant(), errors: openstreetmapReverseGeocode.errors }),
  );
  return openstreetmapReverseGeocode.output.parse(result);
}

async function runLookup(body = LOOKUP_BODY) {
  respondWith(body);
  const result = await openstreetmapLookupObjects.handler(
    openstreetmapLookupObjects.input.parse({ osm_ids: ['R343014'] }),
    createMockContext({ tenantId: tenant(), errors: openstreetmapLookupObjects.errors }),
  );
  return openstreetmapLookupObjects.output.parse(result);
}

describe('Nominatim coordinates are numbers end to end (#77)', () => {
  beforeEach(() => {
    mockFetch.mockReset();
    initNominatimService({} as unknown as AppConfig, {} as unknown as StorageService);
  });

  /**
   * `toEqual` reads `42.1669782` and `"42.1669782"` as different values but reports
   * them almost identically, so every type assertion here goes through the serialized
   * frame — the bytes a client actually parses.
   */
  describe('structuredContent carries JSON numbers', () => {
    it('openstreetmap_search_places emits numeric lat, lon and boundingbox', async () => {
      const parsed = await runSearch();
      const place = parsed.results[0]!;

      expect(typeof place.lat).toBe('number');
      expect(typeof place.lon).toBe('number');
      expect(JSON.stringify(place.lat)).toBe('42.1669782');
      expect(JSON.stringify(place.lon)).toBe('0.8950137');
      expect(JSON.stringify(place.boundingbox)).toBe('[42.1099808,42.3758816,0.6953014,0.9717633]');
    });

    it('openstreetmap_reverse_geocode emits numeric lat, lon and boundingbox', async () => {
      const parsed = await runReverse();
      const place = parsed.result;

      expect(JSON.stringify(place.lat)).toBe('42.1669694');
      expect(JSON.stringify(place.lon)).toBe('0.8950311');
      expect(JSON.stringify(place.boundingbox)).toBe('[42.1668933,42.1670342,0.8949175,0.8951315]');
    });

    it('openstreetmap_lookup_objects emits numeric lat, lon and boundingbox', async () => {
      const parsed = await runLookup();
      const place = parsed.results[0]!;

      expect(JSON.stringify(place.lat)).toBe('42.1669782');
      expect(JSON.stringify(place.lon)).toBe('0.8950137');
      expect(JSON.stringify(place.boundingbox)).toBe('[42.1099808,42.3758816,0.6953014,0.9717633]');
    });
  });

  /** The chain #76 reported: geocode a place, then ask what is near it. */
  describe('round trip into the Overpass tools', () => {
    it("feeds a search result's lat and lon straight into openstreetmap_query_nearby", async () => {
      const place = (await runSearch()).results[0]!;

      const input = openstreetmapQueryNearby.input.parse({
        lat: place.lat,
        lon: place.lon,
        amenity: 'pharmacy',
      });

      expect(input.lat).toBe(42.1669782);
      expect(input.lon).toBe(0.8950137);
    });

    it("maps a search result's boundingbox onto openstreetmap_query_bbox", async () => {
      const box = (await runSearch()).results[0]!.boundingbox!;
      const [south, north, west, east] = box;

      const input = openstreetmapQueryBbox.input.parse({
        south,
        north,
        west,
        east,
        amenity: 'pharmacy',
      });

      expect([input.south, input.north, input.west, input.east]).toEqual([
        42.1099808, 42.3758816, 0.6953014, 0.9717633,
      ]);
    });

    it("feeds a search result's lat and lon back into openstreetmap_reverse_geocode", async () => {
      const place = (await runSearch()).results[0]!;
      const input = openstreetmapReverseGeocode.input.parse({ lat: place.lat, lon: place.lon });
      expect([input.lat, input.lon]).toEqual([42.1669782, 0.8950137]);
    });

    it("feeds a lookup result's lat and lon into openstreetmap_query_nearby", async () => {
      const place = (await runLookup()).results[0]!;
      const input = openstreetmapQueryNearby.input.parse({
        lat: place.lat,
        lon: place.lon,
        amenity: 'pharmacy',
      });
      expect([input.lat, input.lon]).toEqual([42.1669782, 0.8950137]);
    });

    it("feeds a reverse result's lat and lon into openstreetmap_query_nearby", async () => {
      const place = (await runReverse()).result;
      const input = openstreetmapQueryNearby.input.parse({
        lat: place.lat,
        lon: place.lon,
        amenity: 'pharmacy',
      });
      expect([input.lat, input.lon]).toEqual([42.1669694, 0.8950311]);
    });
  });

  /**
   * Characterization: a coordinate Nominatim writes in canonical decimal form renders
   * byte-for-byte as it did while the field was a string, on all three tools.
   */
  describe('content[] rendering', () => {
    it('renders the search coordinate and bounding box unchanged', async () => {
      const text = formatText(openstreetmapSearchPlaces.format!(await runSearch()));
      expect(text).toContain('**Coordinates:** 42.1669782, 0.8950137');
      expect(text).toContain('**Bounding box:** S:42.1099808 N:42.3758816 W:0.6953014 E:0.9717633');
    });

    it('renders the reverse coordinate and bounding box unchanged', async () => {
      const text = formatText(openstreetmapReverseGeocode.format!(await runReverse()));
      expect(text).toContain('**Coordinates:** 42.1669694, 0.8950311');
      expect(text).toContain('**Bounding box:** S:42.1668933 N:42.1670342 W:0.8949175 E:0.8951315');
    });

    it('renders the lookup coordinate and bounding box unchanged', async () => {
      const text = formatText(openstreetmapLookupObjects.format!(await runLookup()));
      expect(text).toContain('**Coordinates:** 42.1669782, 0.8950137');
      expect(text).toContain('**Bounding box:** S:42.1099808 N:42.3758816 W:0.6953014 E:0.9717633');
    });

    /**
     * The single rendering delta the parse introduces, pinned rather than left to
     * drift: Nominatim pads coordinates to seven decimals, and a number drops the
     * padding. `0.0000000` renders `0` and `-180.0000000` renders `-180` — the same
     * coordinate, written the way every other numeric field on these tools is.
     */
    it('drops the upstream zero padding from a whole-degree coordinate', async () => {
      const parsed = await runSearch(PADDED_SEARCH_BODY);
      expect(JSON.stringify(parsed.results[0]!.boundingbox)).toBe(
        '[-85.0511289,-59.9999999,-180,180]',
      );

      const text = formatText(openstreetmapSearchPlaces.format!(parsed));
      expect(text).toContain('**Coordinates:** -72.8438691, 0');
      expect(text).toContain('**Bounding box:** S:-85.0511289 N:-59.9999999 W:-180 E:180');
    });
  });

  /**
   * #132: the service parse keeps `addresstype`, and the output schema must too — the
   * schema-stripped `structuredContent` drops any key it does not declare. Verbatim bodies,
   * so the value is byte for byte what Nominatim sent.
   */
  describe('addresstype through the real parse (#132)', () => {
    it('openstreetmap_search_places returns addresstype on both surfaces', async () => {
      const parsed = await runSearch(PADDED_SEARCH_BODY);
      expect(parsed.results[0]!.addresstype).toBe('continent');
      expect(formatText(openstreetmapSearchPlaces.format!(parsed))).toContain(
        '**Category:** boundary / administrative\n**Address type:** continent\n',
      );
    });

    it('openstreetmap_lookup_objects returns addresstype on both surfaces', async () => {
      const parsed = await runLookup();
      expect(parsed.results[0]!.addresstype).toBe('town');
      expect(formatText(openstreetmapLookupObjects.format!(parsed))).toContain(
        '**Category:** boundary / administrative\n**Address type:** town\n',
      );
    });

    it('openstreetmap_reverse_geocode returns addresstype on both surfaces', async () => {
      const parsed = await runReverse();
      expect(parsed.result.addresstype).toBe('road');
      expect(formatText(openstreetmapReverseGeocode.format!(parsed))).toContain(
        '**Category:** highway / pedestrian\n**Address type:** road\n',
      );
    });

    it('keeps an addresstype holding Markdown raw in structuredContent and literal in content[]', async () => {
      const addresstype = '*x* [y](z) `w`';
      const parsed = await runReverse(
        REVERSE_BODY.replace(
          '"addresstype":"road"',
          `"addresstype":${JSON.stringify(addresstype)}`,
        ),
      );
      expect(parsed.result.addresstype).toBe(addresstype);
      const text = formatText(openstreetmapReverseGeocode.format!(parsed));
      expect(markdownText(text)).toContain(`\nAddress type: ${addresstype}\n`);
    });
  });

  /**
   * #161 + empty extratags fold-in: real NominatimService + real handlers + output schemas +
   * format() using live-captured W50898115 and R62422 wire payloads.
   */
  describe('namedetails and empty tag-map parity through the real service (#161)', () => {
    it('forwards namedetails=1 on lookup, search, and reverse in 1 upstream request each and renders both surfaces', async () => {
      respondWith(`[${SEATAC_NAMEDETAILS_WIRE},${BERLIN_NAMEDETAILS_WIRE}]`);
      const lookupCtx = createMockContext({
        tenantId: tenant(),
        errors: openstreetmapLookupObjects.errors,
      });
      const lookupResult = openstreetmapLookupObjects.output.parse(
        await openstreetmapLookupObjects.handler(
          openstreetmapLookupObjects.input.parse({
            osm_ids: ['W50898115', 'R62422'],
            extratags: true,
            namedetails: true,
          }),
          lookupCtx,
        ),
      );
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(new URL(mockFetch.mock.calls[0]![0] as string).searchParams.get('namedetails')).toBe(
        '1',
      );
      expect(lookupResult.results[0]!.namedetails).toMatchObject({
        iata: 'SEA',
        icao: 'KSEA',
        faa: 'SEA',
        alt_name: 'Sea-Tac Airport;SEA Airport',
      });
      expect(lookupResult.results[1]!.namedetails).toMatchObject({
        'ISO3166-2': 'DE-BE',
        '_place_name:ja': 'ベルリン',
      });
      const lookupText = formatText(openstreetmapLookupObjects.format!(lookupResult));
      expect(lookupText).toContain('**Name details:**');
      expect(lookupText).toContain('iata: SEA');
      expect(lookupText).toContain('\\_place_name:ja: ベルリン');
      expect(markdownText(lookupText)).toContain('_place_name:ja: ベルリン');

      // Repeated identical lookup uses cache (0 new upstream requests).
      await openstreetmapLookupObjects.handler(
        openstreetmapLookupObjects.input.parse({
          osm_ids: ['W50898115', 'R62422'],
          extratags: true,
          namedetails: true,
        }),
        lookupCtx,
      );
      expect(mockFetch).toHaveBeenCalledTimes(1);

      // Search with namedetails=true (fresh service so no pacer delay).
      initNominatimService({} as unknown as AppConfig, {} as unknown as StorageService);
      mockFetch.mockClear();
      respondWith(`[${SEATAC_NAMEDETAILS_WIRE}]`);
      const searchResult = openstreetmapSearchPlaces.output.parse(
        await openstreetmapSearchPlaces.handler(
          openstreetmapSearchPlaces.input.parse({ query: 'Sea-Tac', limit: 1, namedetails: true }),
          createMockContext({ tenantId: tenant(), errors: openstreetmapSearchPlaces.errors }),
        ),
      );
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(new URL(mockFetch.mock.calls[0]![0] as string).searchParams.get('namedetails')).toBe(
        '1',
      );
      expect(searchResult.results[0]!.namedetails?.iata).toBe('SEA');
      expect(formatText(openstreetmapSearchPlaces.format!(searchResult))).toContain(
        '**Name details:**',
      );

      // Reverse with namedetails=true.
      initNominatimService({} as unknown as AppConfig, {} as unknown as StorageService);
      mockFetch.mockClear();
      respondWith(SEATAC_NAMEDETAILS_WIRE);
      const reverseResult = openstreetmapReverseGeocode.output.parse(
        await openstreetmapReverseGeocode.handler(
          openstreetmapReverseGeocode.input.parse({
            lat: 47.448,
            lon: -122.309,
            namedetails: true,
          }),
          createMockContext({ tenantId: tenant(), errors: openstreetmapReverseGeocode.errors }),
        ),
      );
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(new URL(mockFetch.mock.calls[0]![0] as string).searchParams.get('namedetails')).toBe(
        '1',
      );
      expect(reverseResult.result.namedetails?.icao).toBe('KSEA');
      expect(formatText(openstreetmapReverseGeocode.format!(reverseResult))).toContain(
        '**Name details:**',
      );
    });

    it('omits empty extratags: {} and null/empty namedetails on structuredContent and content[] alike', async () => {
      respondWith(`[${EMPTY_MAPS_WIRE}]`);
      const searchResult = openstreetmapSearchPlaces.output.parse(
        await openstreetmapSearchPlaces.handler(
          openstreetmapSearchPlaces.input.parse({
            query: 'Unnamed corner',
            limit: 1,
            extratags: true,
            namedetails: true,
          }),
          createMockContext({ tenantId: tenant(), errors: openstreetmapSearchPlaces.errors }),
        ),
      );
      const searchPlace = searchResult.results[0]!;
      expect(Object.hasOwn(searchPlace, 'extratags')).toBe(false);
      expect(Object.hasOwn(searchPlace, 'namedetails')).toBe(false);
      const searchText = formatText(openstreetmapSearchPlaces.format!(searchResult));
      expect(searchText).not.toContain('**Extra tags:**');
      expect(searchText).not.toContain('**Name details:**');

      initNominatimService({} as unknown as AppConfig, {} as unknown as StorageService);
      respondWith(EMPTY_MAPS_WIRE);
      const reverseResult = openstreetmapReverseGeocode.output.parse(
        await openstreetmapReverseGeocode.handler(
          openstreetmapReverseGeocode.input.parse({
            lat: 47.6,
            lon: -122.3,
            extratags: true,
            namedetails: true,
          }),
          createMockContext({ tenantId: tenant(), errors: openstreetmapReverseGeocode.errors }),
        ),
      );
      expect(Object.hasOwn(reverseResult.result, 'extratags')).toBe(false);
      expect(Object.hasOwn(reverseResult.result, 'namedetails')).toBe(false);
      const reverseText = formatText(openstreetmapReverseGeocode.format!(reverseResult));
      expect(reverseText).not.toContain('**Extra tags:**');
      expect(reverseText).not.toContain('**Name details:**');

      initNominatimService({} as unknown as AppConfig, {} as unknown as StorageService);
      respondWith(`[${EMPTY_MAPS_WIRE.replace('"namedetails":null', '"namedetails":{}')}]`);
      const lookupResult = openstreetmapLookupObjects.output.parse(
        await openstreetmapLookupObjects.handler(
          openstreetmapLookupObjects.input.parse({
            osm_ids: ['N123456'],
            extratags: true,
            namedetails: true,
          }),
          createMockContext({ tenantId: tenant(), errors: openstreetmapLookupObjects.errors }),
        ),
      );
      const lookupPlace = lookupResult.results[0]!;
      expect(Object.hasOwn(lookupPlace, 'extratags')).toBe(false);
      expect(Object.hasOwn(lookupPlace, 'namedetails')).toBe(false);
      const lookupText = formatText(openstreetmapLookupObjects.format!(lookupResult));
      expect(lookupText).not.toContain('**Extra tags:**');
      expect(lookupText).not.toContain('**Name details:**');
    });
  });

  /**
   * #164 and #165 end-to-end through the real NominatimService, tool handlers,
   * output schemas, and format() — asserting 1 upstream request per uncached call
   * and 0 on cache hits.
   */
  describe('reverse distance_meters and lookup geometry end to end (#164, #165)', () => {
    const REVERSE_POLYGON_WIRE = `{"place_id":307433771,"osm_type":"relation","osm_id":237385,"lat":"47.6038321","lon":"-122.3300624","category":"boundary","type":"administrative","addresstype":"city","name":"Seattle","display_name":"Seattle, King County, Washington, United States","geojson":{"type":"Polygon","coordinates":[[[-122.4359,47.4955],[-122.2361,47.4955],[-122.2361,47.7341],[-122.4359,47.7341],[-122.4359,47.4955]]]}}`;

    const LOOKUP_MULTI_GEOM_WIRE = `[${JSON.stringify({
      place_id: 298123456,
      osm_type: 'node',
      osm_id: 240109189,
      lat: '52.5170365',
      lon: '13.3888599',
      display_name: 'Berlin, Deutschland',
      name: 'Berlin',
      geojson: { type: 'Point', coordinates: [13.3888599, 52.5170365] },
    })},${JSON.stringify({
      place_id: 324761213,
      osm_type: 'way',
      osm_id: 12903132,
      lat: '47.6205131',
      lon: '-122.3493036',
      display_name: 'Space Needle, 400, Broad Street, Seattle, Washington, 98109, United States',
      name: 'Space Needle',
      geojson: {
        type: 'Polygon',
        coordinates: [
          [
            [-122.3495, 47.6204],
            [-122.3491, 47.6204],
            [-122.3491, 47.6206],
            [-122.3495, 47.6206],
            [-122.3495, 47.6204],
          ],
        ],
      },
    })},${JSON.stringify({
      place_id: 308519901,
      osm_type: 'relation',
      osm_id: 9533,
      lat: '48.8594154',
      lon: '2.3787410',
      display_name: 'Paris 11e Arrondissement, Paris, Île-de-France, France',
      name: 'Paris 11e Arrondissement',
      geojson: {
        type: 'Polygon',
        coordinates: [
          [
            [2.363, 48.849],
            [2.399, 48.849],
            [2.399, 48.872],
            [2.363, 48.872],
            [2.363, 48.849],
          ],
        ],
      },
    })}]`;

    it('computes distance_meters on reverse_geocode in 1 upstream request, strips geojson, and serves cache hits in 0 requests', async () => {
      respondWith(REVERSE_POLYGON_WIRE);
      const ctx = createMockContext({
        tenantId: tenant(),
        errors: openstreetmapReverseGeocode.errors,
      });
      const first = openstreetmapReverseGeocode.output.parse(
        await openstreetmapReverseGeocode.handler(
          openstreetmapReverseGeocode.input.parse({ lat: 47.6205, lon: -122.3493, zoom: 10 }),
          ctx,
        ),
      );
      expect(mockFetch).toHaveBeenCalledTimes(1);
      const url = new URL(mockFetch.mock.calls[0]![0] as string);
      expect(url.searchParams.get('polygon_geojson')).toBe('1');
      expect(url.searchParams.get('polygon_threshold')).toBe('0.0001');
      expect(first.result.distance_meters).toBe(0);
      expect(Object.hasOwn(first.result, 'geojson')).toBe(false);
      expect(formatText(openstreetmapReverseGeocode.format!(first))).toContain(
        '**Coordinates:** 47.6038321, -122.3300624\n**Distance:** 0 m\n',
      );

      // Repeat uses cache (0 extra upstream requests).
      const second = openstreetmapReverseGeocode.output.parse(
        await openstreetmapReverseGeocode.handler(
          openstreetmapReverseGeocode.input.parse({ lat: 47.6205, lon: -122.3493, zoom: 10 }),
          ctx,
        ),
      );
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(second.result.distance_meters).toBe(0);
    });

    it('omits distance_meters on both surfaces when reverse_geocode receives no geojson', async () => {
      const parsed = await runReverse(REVERSE_BODY);
      expect(Object.hasOwn(parsed.result, 'distance_meters')).toBe(false);
      expect(formatText(openstreetmapReverseGeocode.format!(parsed))).not.toContain(
        '**Distance:**',
      );
    });

    it('returns Point and Polygon geometries on lookup_objects in 1 upstream request and hits cache on repeat', async () => {
      respondWith(LOOKUP_MULTI_GEOM_WIRE);
      const ctx = createMockContext({
        tenantId: tenant(),
        errors: openstreetmapLookupObjects.errors,
      });
      const args = {
        osm_ids: ['N240109189', 'W12903132', 'R9533'],
        geometry_tolerance_meters: 10,
      };
      const first = openstreetmapLookupObjects.output.parse(
        await openstreetmapLookupObjects.handler(openstreetmapLookupObjects.input.parse(args), ctx),
      );
      expect(mockFetch).toHaveBeenCalledTimes(1);
      const url = new URL(mockFetch.mock.calls[0]![0] as string);
      expect(url.searchParams.get('polygon_geojson')).toBe('1');
      expect(url.searchParams.get('polygon_threshold')).toBe(String(10 / 111_320));
      expect(first.results.map((r) => r.geometry?.type)).toEqual(['Point', 'Polygon', 'Polygon']);
      const text = formatText(openstreetmapLookupObjects.format!(first));
      expect(text).toContain(
        '**Geometry:** `{"type":"Point","coordinates":[13.3888599,52.5170365]}`',
      );

      // Repeat uses cache (0 extra upstream requests).
      await openstreetmapLookupObjects.handler(openstreetmapLookupObjects.input.parse(args), ctx);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });
  });

  describe('malformed and absent coordinates', () => {
    it('fails the call as upstream_error when Nominatim sends a non-numeric lat', async () => {
      respondWith(`[{"place_id":1,"lat":"north","lon":"0.8950137","display_name":"Nowhere"}]`);
      const err = await captureThrown(
        openstreetmapSearchPlaces.handler(
          openstreetmapSearchPlaces.input.parse({ query: 'Tremp', limit: 1 }),
          createMockContext({ tenantId: tenant(), errors: openstreetmapSearchPlaces.errors }),
        ),
      );

      expect(err).toBeInstanceOf(McpError);
      expect((err as ContractError).data).toMatchObject({ reason: 'upstream_error' });
    });

    it('fails the call as upstream_error when a boundingbox entry is not a number', async () => {
      respondWith(
        `[{"place_id":1,"lat":"42.1","lon":"0.8","display_name":"Nowhere","boundingbox":["42.1","","0.6","0.9"]}]`,
      );
      const err = await captureThrown(
        openstreetmapSearchPlaces.handler(
          openstreetmapSearchPlaces.input.parse({ query: 'Tremp', limit: 1 }),
          createMockContext({ tenantId: tenant(), errors: openstreetmapSearchPlaces.errors }),
        ),
      );

      expect((err as ContractError).data).toMatchObject({ reason: 'upstream_error' });
    });

    it('still reports no_coverage for the error body Nominatim serves over open ocean', async () => {
      respondWith(NO_COVERAGE_BODY);
      const err = await captureThrown(
        openstreetmapReverseGeocode.handler(
          openstreetmapReverseGeocode.input.parse({ lat: 0, lon: -40 }),
          createMockContext({ tenantId: tenant(), errors: openstreetmapReverseGeocode.errors }),
        ),
      );

      expect((err as ContractError).data).toMatchObject({ reason: 'no_coverage' });
    });

    it('omits boundingbox entirely when the upstream record carries none', async () => {
      const parsed = await runSearch(
        `[{"place_id":1,"lat":"42.1669782","lon":"0.8950137","display_name":"Tremp"}]`,
      );
      expect(parsed.results[0]!.boundingbox).toBeUndefined();
      expect(JSON.stringify(parsed.results[0]!.lat)).toBe('42.1669782');
    });

    it('reports every requested id as not found when lookup returns an empty array', async () => {
      respondWith('[]');
      const result = await openstreetmapLookupObjects.handler(
        openstreetmapLookupObjects.input.parse({ osm_ids: ['R343014'] }),
        createMockContext({ tenantId: tenant(), errors: openstreetmapLookupObjects.errors }),
      );
      const parsed = openstreetmapLookupObjects.output.parse(result);
      expect(parsed.results).toHaveLength(0);
      expect(parsed.not_found).toEqual(['R343014']);
    });
  });

  /**
   * The advertised `outputSchema` is what a client reads to decide whether a value it
   * just received can be handed to the next tool — asserting on the Zod object alone
   * would pass even if the declaration never reached the wire.
   */
  describe('advertised output schema', () => {
    const cases = [
      { definition: openstreetmapSearchPlaces, place: ['results', 'items'] },
      { definition: openstreetmapLookupObjects, place: ['results', 'items'] },
      { definition: openstreetmapReverseGeocode, place: ['result'] },
    ] as const;

    for (const { definition, place } of cases) {
      it(`${definition.name} advertises lat, lon and boundingbox as numbers`, () => {
        const schema = z.toJSONSchema(definition.output as unknown as z.ZodType, {
          target: 'draft-2020-12',
          io: 'output',
        }) as Record<string, unknown>;

        let node = schema;
        for (const step of place) {
          node = (
            step === 'items' ? node.items : (node.properties as Record<string, unknown>)[step]
          ) as Record<string, unknown>;
        }

        const properties = node.properties as Record<string, Record<string, unknown>>;
        expect(properties.lat?.type).toBe('number');
        expect(properties.lon?.type).toBe('number');

        // Zod emits a fixed-length tuple as `prefixItems` under draft-2020-12.
        const box = properties.boundingbox as Record<string, unknown>;
        const items = (box.prefixItems ?? box.items) as { type?: string }[];
        expect(items).toHaveLength(4);
        for (const item of items) expect(item.type).toBe('number');
      });
    }
  });
});
