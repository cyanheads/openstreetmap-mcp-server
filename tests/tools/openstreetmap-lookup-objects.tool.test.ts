/**
 * @fileoverview Tests for the openstreetmap-lookup-objects tool.
 * @module tests/tools/openstreetmap-lookup-objects.tool.test
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openstreetmapLookupObjects } from '@/mcp-server/tools/definitions/openstreetmap-lookup-objects.tool.js';
import type { NominatimService } from '@/services/nominatim/nominatim-service.js';
import type { NominatimLookupParams, NominatimPlace } from '@/services/nominatim/types.js';
import { contentText as textOf } from '../helpers/content.js';
import { type ContractError, captureThrown, wireError } from '../helpers/handler-error.js';
import { commonmark, markdownText } from '../helpers/markdown.js';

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

const mockLookup =
  vi.fn<(params: NominatimLookupParams, ctx: Context) => Promise<NominatimPlace[]>>();

vi.mock('@/services/nominatim/nominatim-service.js', () => ({
  getNominatimService: () => ({ lookup: mockLookup }),
}));

// The #120 cases route mockLookup through the real service at the fetch seam, which reads
// its base URL here rather than from the developer's environment.
vi.mock('@/config/server-config.js', () => ({
  getServerConfig: () => ({
    nominatimBaseUrl: 'https://nominatim.openstreetmap.org',
    nominatimUserAgent: 'openstreetmap-mcp-server/test',
  }),
}));

// --- fixtures ------------------------------------------------------------

const nodePlace: NominatimPlace = {
  place_id: 1001,
  osm_type: 'node',
  osm_id: 240109189,
  lat: 47.6205,
  lon: -122.3493,
  display_name: 'Space Needle, 400 Broad Street, Seattle, WA',
  name: 'Space Needle',
  category: 'man_made',
  type: 'tower',
};

const wayPlace: NominatimPlace = {
  place_id: 2002,
  osm_type: 'way',
  osm_id: 50637691,
  lat: 47.6062,
  lon: -122.3321,
  display_name: '1600 Pennsylvania Ave, Washington, DC',
};

/** The not_found notice (#82), naming the existence-check query and its limit. */
const noticeFor = (recipe: string, limit: number) =>
  `not_found lists IDs with no Nominatim record: the object does not exist, or it exists and Nominatim does not index it (unnamed or non-place features such as street lamps or building parts). Check which exist with openstreetmap_query_raw, query ${recipe} and limit ${limit}; an ID missing from that result is not in the endpoint's OpenStreetMap data.`;

// -------------------------------------------------------------------------

describe('openstreetmapLookupObjects', () => {
  beforeEach(() => {
    mockLookup.mockReset();
  });

  describe('happy path', () => {
    it('returns results for a single-element ID array', async () => {
      mockLookup.mockResolvedValue([nodePlace]);
      const ctx = createMockContext({
        tenantId: 'test',
        errors: openstreetmapLookupObjects.errors,
      });
      const input = openstreetmapLookupObjects.input.parse({ osm_ids: ['N240109189'] });
      const result = await openstreetmapLookupObjects.handler(input, ctx);

      expect(result.total).toBe(1);
      expect(result.results[0]).toMatchObject({
        place_id: 1001,
        osm_type: 'node',
        osm_id: 240109189,
        name: 'Space Needle',
      });
      expect(result.not_found).toHaveLength(0);
      expect(result.attribution).toContain('OpenStreetMap');
    });

    it('returns results for multiple OSM IDs', async () => {
      mockLookup.mockResolvedValue([nodePlace, wayPlace]);
      const ctx = createMockContext({
        tenantId: 'test',
        errors: openstreetmapLookupObjects.errors,
      });
      const input = openstreetmapLookupObjects.input.parse({
        osm_ids: ['N240109189', 'W50637691'],
      });
      const result = await openstreetmapLookupObjects.handler(input, ctx);

      expect(result.total).toBe(2);
      expect(result.not_found).toHaveLength(0);
    });

    it('reports not_found IDs when service returns fewer results', async () => {
      mockLookup.mockResolvedValue([nodePlace]); // only one result for two requested IDs
      const ctx = createMockContext({
        tenantId: 'test',
        errors: openstreetmapLookupObjects.errors,
      });
      const input = openstreetmapLookupObjects.input.parse({
        osm_ids: ['N240109189', 'W99999999'],
      });
      const result = await openstreetmapLookupObjects.handler(input, ctx);

      expect(result.total).toBe(1);
      expect(result.not_found).toContain('W99999999');
    });

    it('normalizes IDs to uppercase before lookup', async () => {
      mockLookup.mockResolvedValue([nodePlace]);
      const ctx = createMockContext({
        tenantId: 'test',
        errors: openstreetmapLookupObjects.errors,
      });
      const input = openstreetmapLookupObjects.input.parse({ osm_ids: ['n240109189'] });
      await openstreetmapLookupObjects.handler(input, ctx);
      expect(mockLookup).toHaveBeenCalledWith(
        expect.objectContaining({ osm_ids: ['N240109189'] }),
        expect.anything(),
      );
    });

    it('passes extratags and language to the service', async () => {
      mockLookup.mockResolvedValue([nodePlace]);
      const ctx = createMockContext({
        tenantId: 'test',
        errors: openstreetmapLookupObjects.errors,
      });
      const input = openstreetmapLookupObjects.input.parse({
        osm_ids: ['N240109189'],
        extratags: true,
        language: 'de',
      });
      await openstreetmapLookupObjects.handler(input, ctx);
      expect(mockLookup).toHaveBeenCalledOnce();
    });

    // #132: the rendering rule is tabled in openstreetmap-format.test.ts; this is the wiring.
    it('returns addresstype as sent on both surfaces', async () => {
      mockLookup.mockResolvedValue([
        {
          place_id: 3003,
          osm_type: 'relation',
          osm_id: 165479,
          lat: 47.2868352,
          lon: -120.212613,
          display_name: 'Washington, United States',
          name: 'Washington',
          category: 'boundary',
          type: 'administrative',
          addresstype: 'state',
        },
      ]);
      const result = await runToolContract(openstreetmapLookupObjects, { osm_ids: ['R165479'] });
      expect((result.structuredContent as { results: object[] }).results[0]).toEqual(
        expect.objectContaining({ type: 'administrative', addresstype: 'state' }),
      );
      expect(textOf(result.content)).toContain(
        '**Category:** boundary / administrative\n**Address type:** state\n',
      );
    });
  });

  /**
   * Regression for #52: nothing in the response said that extratags decorates the
   * objects named in osm_ids rather than selecting them, leaving no signal that
   * "find the objects carrying this tag" is a question for the Overpass tools.
   */
  describe('tag-selection caveat (#52)', () => {
    it('reaches structuredContent and content[] when extratags was requested', async () => {
      mockLookup.mockResolvedValue([nodePlace]);
      const result = await runToolContract(openstreetmapLookupObjects, {
        osm_ids: ['N240109189'],
        extratags: true,
      });

      const structured = result.structuredContent as { tagSelectionCaveat?: string };
      expect(structured.tagSelectionCaveat).toContain('Overpass-only');
      expect(structured.tagSelectionCaveat).toContain('openstreetmap_query_raw');
      expect(
        (result.content as { type: string; text?: string }[])
          .map((block) => block.text ?? '')
          .join('\n'),
      ).toContain(structured.tagSelectionCaveat!);
    });

    it('fires when every requested ID came back not_found', async () => {
      mockLookup.mockResolvedValue([]);
      const ctx = createMockContext({
        tenantId: 'test',
        errors: openstreetmapLookupObjects.errors,
      });
      const input = openstreetmapLookupObjects.input.parse({
        osm_ids: ['W99999999'],
        extratags: true,
      });
      const result = await openstreetmapLookupObjects.handler(input, ctx);

      expect(result.not_found).toEqual(['W99999999']);
      expect(getEnrichment(ctx).tagSelectionCaveat).toContain('Overpass-only');
    });

    // This tool takes explicit OSM IDs, so no tag-selection mistake is available to
    // its callers. The live hazard is treating extratags or namedetails as the full OSM
    // tag set — a default call carries neither, so the caveat stays off.
    it('stays off when neither extratags nor namedetails was requested', async () => {
      mockLookup.mockResolvedValue([nodePlace]);
      const result = await runToolContract(openstreetmapLookupObjects, {
        osm_ids: ['N240109189'],
      });

      const structured = result.structuredContent as { tagSelectionCaveat?: string };
      expect(structured.tagSelectionCaveat).toBeUndefined();
      expect(
        (result.content as { type: string; text?: string }[])
          .map((block) => block.text ?? '')
          .join('\n'),
      ).not.toContain('Overpass-only');
    });

    it('reaches structuredContent and content[] when namedetails alone or with extratags was requested (#161)', async () => {
      for (const flags of [
        { extratags: false, namedetails: true },
        { extratags: true, namedetails: true },
      ]) {
        mockLookup.mockResolvedValue([]);
        const result = await runToolContract(openstreetmapLookupObjects, {
          osm_ids: ['W99999999'],
          ...flags,
        });
        const structured = result.structuredContent as {
          tagSelectionCaveat?: string;
          notice?: string;
        };
        expect(structured.notice).toBeDefined();
        expect(structured.tagSelectionCaveat).toContain('Overpass-only');
        expect(structured.tagSelectionCaveat).toContain('namedetails');
        expect(structured.tagSelectionCaveat).toContain('openstreetmap_query_raw');
        expect(structured.tagSelectionCaveat).not.toMatch(/an absent (attribute )?tag describes/i);
        expect(textOf(result.content)).toContain(structured.tagSelectionCaveat!);
      }
    });
  });

  describe('namedetails and empty tag-map parity (#161)', () => {
    const seaTacLookup: NominatimPlace = {
      place_id: 307433771,
      osm_type: 'way',
      osm_id: 50898115,
      lat: 47.448,
      lon: -122.309,
      display_name: 'Seattle-Tacoma International Airport, SeaTac, WA',
      name: 'Seattle-Tacoma International Airport',
      category: 'aeroway',
      type: 'aerodrome',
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

    it('forwards namedetails: true (alone or with extratags/language) and renders both surfaces', async () => {
      mockLookup.mockResolvedValue([seaTacLookup]);
      const result = await runToolContract(openstreetmapLookupObjects, {
        osm_ids: ['W50898115'],
        namedetails: true,
        language: 'de',
      });
      expect(result.isError).not.toBe(true);
      expect(mockLookup).toHaveBeenCalledWith(
        expect.objectContaining({
          osm_ids: ['W50898115'],
          extratags: false,
          namedetails: true,
          language: 'de',
        }),
        expect.anything(),
      );
      const structured = result.structuredContent as {
        results: Array<{ namedetails?: Record<string, string> }>;
      };
      expect(structured.results[0]?.namedetails).toEqual(seaTacLookup.namedetails);
      const text = textOf(result.content);
      expect(text).toContain('**Name details:**');
      expect(text).toContain('iata: SEA');
      expect(text).toContain('\\_place_name:ja: シアトル');
    });

    it('omits namedetails when namedetails is false even if upstream returned one', async () => {
      mockLookup.mockResolvedValue([seaTacLookup]);
      const result = await runToolContract(openstreetmapLookupObjects, {
        osm_ids: ['W50898115'],
      });
      const place = (result.structuredContent as { results: Record<string, unknown>[] })
        .results[0]!;
      expect(Object.hasOwn(place, 'namedetails')).toBe(false);
      expect(textOf(result.content)).not.toContain('**Name details:**');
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
        mockLookup.mockResolvedValue([
          {
            ...wayPlace,
            extratags: badValue as unknown as Record<string, string>,
            namedetails: badValue as unknown as Record<string, string>,
          },
        ]);
        const result = await runToolContract(openstreetmapLookupObjects, {
          osm_ids: ['W50637691'],
          extratags: true,
          namedetails: true,
        });
        expect(result.isError).not.toBe(true);
        const place = (result.structuredContent as { results: Record<string, unknown>[] })
          .results[0]!;
        expect(Object.hasOwn(place, 'extratags')).toBe(false);
        expect(Object.hasOwn(place, 'namedetails')).toBe(false);
        const text = textOf(result.content);
        expect(text).not.toContain('**Extra tags:**');
        expect(text).not.toContain('**Name details:**');
      },
    );

    it('uses honest extratags descriptions naming namedetails, address/primary fields, and openstreetmap_query_raw', () => {
      const inputDesc = openstreetmapLookupObjects.input.shape.extratags.description ?? '';
      const outputDesc =
        openstreetmapLookupObjects.output.shape.results.element.shape.extratags.description ?? '';
      for (const desc of [inputDesc, outputDesc]) {
        expect(desc).not.toMatch(/an absent (attribute )?tag describes/i);
        expect(desc).toContain('namedetails');
        expect(desc).toContain('openstreetmap_query_raw');
        expect(desc).toMatch(/address/i);
      }
    });
  });

  /**
   * Regression for #63: this tool declared no `enrichmentTrailer` at all, so its one
   * enrichment field rendered under the raw key `**tagSelectionCaveat:**`. The label
   * text matches the other two Nominatim tools, as the field name and text already do.
   */
  describe('enrichment trailer labels (#63)', () => {
    it('renders the caveat under a human heading, not the raw camelCase key', async () => {
      mockLookup.mockResolvedValue([nodePlace]);
      const result = await runToolContract(openstreetmapLookupObjects, {
        osm_ids: ['N240109189'],
        extratags: true,
      });
      const text = (result.content as { type: string; text?: string }[])
        .map((block) => block.text ?? '')
        .join('\n');

      expect(text).toContain('**Tag Selection Caveat:**');
      expect(text).not.toContain('**tagSelectionCaveat:**');
      expect(markdownText(text)).toContain(
        `Tag Selection Caveat: ${(result.structuredContent as { tagSelectionCaveat: string }).tagSelectionCaveat}`,
      );
    });

    it('leaves structuredContent unchanged', async () => {
      mockLookup.mockResolvedValue([nodePlace]);
      const result = await runToolContract(openstreetmapLookupObjects, {
        osm_ids: ['N240109189'],
        extratags: true,
      });
      expect(
        (result.structuredContent as { tagSelectionCaveat?: string }).tagSelectionCaveat,
      ).toContain('Overpass-only');
    });
  });

  /**
   * Regression for #82: `not_found` read as "this ID is gone", though Nominatim indexes
   * places and addresses rather than every OSM object, so live street lamps and unnamed
   * building parts landed there beside IDs that do not exist. The list also repeated
   * duplicates and listed a leading-zero ID whose record had come back. The recipe's
   * grouping and the canonical form are `existenceCheckQuery`'s and `parseOsmRef`'s
   * (openstreetmap-osm-ids.test.ts); these cases pin the tool's wiring of them.
   */
  describe('not_found semantics (#82)', () => {
    const space = (osm_id: number): NominatimPlace => ({
      place_id: 3003,
      osm_type: 'way',
      osm_id,
      lat: 47.6205,
      lon: -122.3493,
      display_name: 'Space Needle, Seattle, WA',
    });

    it('lists each missing ID once, canonicalized, and writes the existence-check recipe', async () => {
      mockLookup.mockResolvedValue([space(12903132)]);
      const result = await runToolContract(openstreetmapLookupObjects, {
        osm_ids: [
          'N8502074800',
          'N11988832939',
          'W12903132',
          'W241876407',
          'N99999999999',
          ' n8502074800 ',
          'N99999999999',
        ],
      });

      const structured = result.structuredContent as { not_found: string[]; notice?: string };
      expect(structured.not_found).toEqual([
        'N8502074800',
        'N11988832939',
        'W241876407',
        'N99999999999',
      ]);
      const notice = noticeFor(
        '[out:json];(node(id:8502074800,11988832939,99999999999);way(id:241876407););out tags;',
        4,
      );
      expect(structured.notice).toBe(notice);
      expect(textOf(result.content)).toContain(`> ${notice}`);
    });

    it('strips leading zeros, so a found record is never listed as missing', async () => {
      mockLookup.mockResolvedValue([space(12903132)]);
      const result = await runToolContract(openstreetmapLookupObjects, {
        osm_ids: ['W012903132'],
      });
      expect(mockLookup).toHaveBeenCalledWith(
        expect.objectContaining({ osm_ids: ['W12903132'] }),
        expect.anything(),
      );
      const structured = result.structuredContent as { not_found: string[]; notice?: string };
      expect(structured.not_found).toEqual([]);
      expect(structured.notice).toBeUndefined();
    });

    it('keeps the tag-selection caveat beside the notice on an extratags call', async () => {
      mockLookup.mockResolvedValue([]);
      const result = await runToolContract(openstreetmapLookupObjects, {
        osm_ids: ['W99999999'],
        extratags: true,
      });
      const structured = result.structuredContent as {
        notice?: string;
        tagSelectionCaveat?: string;
      };
      expect(structured.notice).toBe(noticeFor('[out:json];(way(id:99999999););out tags;', 1));
      expect(structured.tagSelectionCaveat).toContain('Overpass-only');
    });

    it('describes not_found as having no Nominatim record, never as a missing object', () => {
      const description = openstreetmapLookupObjects.output.shape.not_found.description ?? '';
      expect(description).toContain('no Nominatim record');
      expect(description).not.toContain('returned no result');
      expect(openstreetmapLookupObjects.description).toContain('no Nominatim record');
      expect(openstreetmapLookupObjects.description).not.toContain('resolve to nothing');
    });
  });

  /**
   * #105: 51 IDs — one more than Nominatim's /lookup batch — lost the whole call to a
   * schema error. The first 50 unique IDs are now looked up and the rest come back
   * under deferred_ids for the next call.
   */
  describe('ID cap (#105)', () => {
    /** Every requested node comes back, so not_found stays empty unless a test says so. */
    const echoNodes = (params: { osm_ids: string[] }, missing: string[] = []) =>
      Promise.resolve(
        params.osm_ids
          .filter((id) => !missing.includes(id))
          .map((id) => ({
            place_id: Number(id.slice(1)),
            osm_type: 'node' as const,
            osm_id: Number(id.slice(1)),
            lat: 47.6,
            lon: -122.3,
            display_name: `Node ${id}`,
          })),
      );
    const nodeIds = (n: number, from = 1) => Array.from({ length: n }, (_, i) => `N${from + i}`);

    it('looks up the first 50 unique IDs in one request and defers the 51st', async () => {
      mockLookup.mockImplementation((params) => echoNodes(params));
      const result = await runToolContract(openstreetmapLookupObjects, { osm_ids: nodeIds(51) });

      expect(mockLookup).toHaveBeenCalledOnce();
      expect(mockLookup.mock.calls[0]?.[0].osm_ids).toEqual(nodeIds(50));
      const structured = result.structuredContent as {
        total: number;
        not_found: string[];
        deferred_ids?: string[];
        notice?: string;
      };
      expect(structured.total).toBe(50);
      expect(structured.not_found).toEqual([]);
      expect(structured.deferred_ids).toEqual(['N51']);
      const notice =
        'Looked up the first 50 of 51 unique IDs; pass deferred_ids as osm_ids on the next call for the other 1.';
      expect(structured.notice).toBe(notice);
      const text = textOf(result.content);
      expect(text).toContain('**Deferred IDs:** N51');
      expect(text).toContain(`> ${notice}`);
    });

    it('defers nothing at exactly 50 IDs', async () => {
      mockLookup.mockImplementation((params) => echoNodes(params));
      const result = await runToolContract(openstreetmapLookupObjects, { osm_ids: nodeIds(50) });
      const structured = result.structuredContent as { deferred_ids?: string[]; notice?: string };
      expect(structured).not.toHaveProperty('deferred_ids');
      expect(structured.notice).toBeUndefined();
      expect(textOf(result.content)).not.toContain('Deferred IDs');
    });

    it('counts unique IDs, so 60 entries that canonicalize to 45 defer nothing', async () => {
      mockLookup.mockImplementation((params) => echoNodes(params));
      const entries = [...nodeIds(45), ...nodeIds(15).map((id) => ` ${id.toLowerCase()} `)];
      expect(entries).toHaveLength(60);
      const result = await runToolContract(openstreetmapLookupObjects, { osm_ids: entries });

      expect(mockLookup.mock.calls[0]?.[0].osm_ids).toEqual(nodeIds(45));
      expect(result.structuredContent).not.toHaveProperty('deferred_ids');
    });

    it('keeps duplicates out of deferred_ids', async () => {
      mockLookup.mockImplementation((params) => echoNodes(params));
      const result = await runToolContract(openstreetmapLookupObjects, {
        osm_ids: [...nodeIds(52), 'N51', 'n052', 'N1'],
      });
      expect((result.structuredContent as { deferred_ids?: string[] }).deferred_ids).toEqual([
        'N51',
        'N52',
      ]);
    });

    it('writes one notice, the deferral sentence first, when IDs are both deferred and missing', async () => {
      mockLookup.mockImplementation((params) => echoNodes(params, ['N7', 'N9']));
      const result = await runToolContract(openstreetmapLookupObjects, {
        osm_ids: [...nodeIds(50), 'W1', 'W2', 'W3'],
      });
      const structured = result.structuredContent as {
        not_found: string[];
        deferred_ids?: string[];
        notice?: string;
      };
      expect(structured.not_found).toEqual(['N7', 'N9']);
      expect(structured.deferred_ids).toEqual(['W1', 'W2', 'W3']);
      expect(structured.notice).toBe(
        `Looked up the first 50 of 53 unique IDs; pass deferred_ids as osm_ids on the next call for the other 3. ${noticeFor('[out:json];(node(id:7,9););out tags;', 2)}`,
      );
      expect(textOf(result.content).match(/^> /gm)).toHaveLength(1);
    });

    it('validates every entry, deferred ones included', async () => {
      const ctx = createMockContext({
        tenantId: 'test',
        errors: openstreetmapLookupObjects.errors,
      });
      const input = openstreetmapLookupObjects.input.parse({
        osm_ids: [...nodeIds(50), 'bad_id'],
      });
      await expect(openstreetmapLookupObjects.handler(input, ctx)).rejects.toMatchObject({
        data: { reason: 'invalid_id_format' },
      });
      expect(mockLookup).not.toHaveBeenCalled();
    });

    it('accepts 500 entries and rejects 501, naming 500', async () => {
      expect(openstreetmapLookupObjects.input.safeParse({ osm_ids: nodeIds(500) }).success).toBe(
        true,
      );
      const result = await runToolContract(openstreetmapLookupObjects, { osm_ids: nodeIds(501) });
      expect(result.isError).toBe(true);
      const error = (result.structuredContent as { error: { message: string } }).error;
      expect(error.message).toContain('osm_ids');
      expect(error.message).toContain('500');
      expect(mockLookup).not.toHaveBeenCalled();
    });
  });

  describe('schema boundary', () => {
    it('rejects a bare ID string — osm_ids is array-only', () => {
      expect(() => openstreetmapLookupObjects.input.parse({ osm_ids: 'N240109189' })).toThrow(
        /expected array/i,
      );
    });

    it('rejects a JSON-stringified array rather than treating it as one malformed ID', () => {
      expect(() =>
        openstreetmapLookupObjects.input.parse({ osm_ids: '["W50637691", "R146656"]' }),
      ).toThrow(/expected array/i);
    });

    it('rejects an empty array', () => {
      expect(() => openstreetmapLookupObjects.input.parse({ osm_ids: [] })).toThrow();
    });
  });

  /**
   * #134: the wiring of the shared `language` pattern. Its form table runs on the advertised
   * pattern (tool-surface.test.ts) and its rewrite in the service.
   */
  describe('language validation (#134)', () => {
    it('rejects a list with an unreadable part before any request', async () => {
      mockLookup.mockResolvedValue([nodePlace]);
      const error = await wireError(openstreetmapLookupObjects, {
        osm_ids: ['N240109189'],
        language: 'fr,Chinese',
      });
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.data.reason).toBe('invalid_arguments');
      expect(error.data.recovery?.hint).toBe(
        'language: Expected a language tag with a two- or three-letter primary subtag ("en", "zh-Hant", "en_US", "ja_rm"), or a comma-separated list of them, each optionally weighted ("fr;q=0.8"); a language name ("English") or an encoding or modifier suffix ("en_US.UTF-8", "sr_RS@latin") is not one.',
      );
      expect(mockLookup).not.toHaveBeenCalled();
    });

    it.each([
      ['EN', 'EN'],
      ['', undefined],
      ['sr_Latn', 'sr_Latn'],
      ['sr-Latn-RS', 'sr-Latn-RS'],
    ])('accepts %j and hands the service %j', async (language, sent) => {
      mockLookup.mockResolvedValue([nodePlace]);
      const result = await runToolContract(openstreetmapLookupObjects, {
        osm_ids: ['N240109189'],
        language,
      });
      expect(result.isError).not.toBe(true);
      expect(mockLookup.mock.calls[0]![0].language).toBe(sent);
    });
  });

  describe('error paths', () => {
    it('throws invalid_id_format for an ID without N/W/R prefix', async () => {
      const ctx = createMockContext({
        tenantId: 'test',
        errors: openstreetmapLookupObjects.errors,
      });
      const input = openstreetmapLookupObjects.input.parse({ osm_ids: ['240109189'] }); // missing prefix
      await expect(openstreetmapLookupObjects.handler(input, ctx)).rejects.toMatchObject({
        data: { reason: 'invalid_id_format' },
      });
    });

    it('throws invalid_id_format for a malformed ID in an array', async () => {
      const ctx = createMockContext({
        tenantId: 'test',
        errors: openstreetmapLookupObjects.errors,
      });
      const input = openstreetmapLookupObjects.input.parse({ osm_ids: ['N240109189', 'bad_id'] });
      await expect(openstreetmapLookupObjects.handler(input, ctx)).rejects.toMatchObject({
        data: { reason: 'invalid_id_format' },
      });
    });

    it('propagates service errors', async () => {
      mockLookup.mockRejectedValue(new Error('Nominatim unavailable'));
      const ctx = createMockContext({
        tenantId: 'test',
        errors: openstreetmapLookupObjects.errors,
      });
      const input = openstreetmapLookupObjects.input.parse({ osm_ids: ['N240109189'] });
      await expect(openstreetmapLookupObjects.handler(input, ctx)).rejects.toThrow(
        'Nominatim unavailable',
      );
    });
  });

  /**
   * #126: an object path or a pasted openstreetmap.org URL names exactly one N/W/R ref, so the
   * tool reduces it to that ref before the lookup — Nominatim itself answers
   * `osm_ids=node/240109189` with an empty list. Which forms parse is `parseOsmRef`'s table
   * (openstreetmap-osm-ids.test.ts); these cases pin the tool's wiring of it.
   */
  describe('ref forms (#126)', () => {
    it('looks up a path and the short ref naming the same node once', async () => {
      mockLookup.mockResolvedValue([nodePlace]);
      const result = await runToolContract(openstreetmapLookupObjects, {
        osm_ids: ['node/240109189', 'N240109189', 'https://www.openstreetmap.org/node/240109189'],
      });
      expect(mockLookup).toHaveBeenCalledOnce();
      expect(mockLookup.mock.calls[0]?.[0].osm_ids).toEqual(['N240109189']);
      expect(result.structuredContent).toMatchObject({ total: 1, not_found: [] });
    });

    it('lists an unindexed URL entry under not_found as its canonical ref, on both surfaces', async () => {
      mockLookup.mockResolvedValue([]);
      const result = await runToolContract(openstreetmapLookupObjects, {
        osm_ids: ['https://www.openstreetmap.org/way/0241876407#map=19/47.62/-122.35'],
      });
      expect(mockLookup.mock.calls[0]?.[0].osm_ids).toEqual(['W241876407']);
      const structured = result.structuredContent as { not_found: string[]; notice?: string };
      expect(structured.not_found).toEqual(['W241876407']);
      expect(structured.notice).toBe(noticeFor('[out:json];(way(id:241876407););out tags;', 1));
      expect(textOf(result.content)).toContain('**Not found in Nominatim:** W241876407');
    });

    it('defers a URL entry past the first 50 as its canonical ref', async () => {
      mockLookup.mockResolvedValue([]);
      const result = await runToolContract(openstreetmapLookupObjects, {
        osm_ids: [...Array.from({ length: 50 }, (_, i) => `N${i + 1}`), 'https://osm.org/way/7'],
      });
      expect(result.structuredContent).toMatchObject({ deferred_ids: ['W7'] });
      expect(textOf(result.content)).toContain('**Deferred IDs:** W7');
    });

    it('fails a call carrying one unaccepted form, naming the forms, with nothing looked up', async () => {
      const recovery = openstreetmapLookupObjects.errors?.find(
        (entry) => entry.reason === 'invalid_id_format',
      )?.recovery;
      const err = await wireError(openstreetmapLookupObjects, { osm_ids: ['N1', 'node:1'] });

      expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(err.data.reason).toBe('invalid_id_format');
      expect(err.message).toBe(
        'Invalid OSM ID format: "node:1". Send N, W, or R plus the id ("N12345"), the object path ("node/12345"), or its openstreetmap.org URL ("https://www.openstreetmap.org/node/12345").',
      );
      expect(err.data.recovery?.hint).toBe(recovery);
      for (const form of ['"N12345"', '"node/12345"', 'openstreetmap.org URL', 'nested list']) {
        expect(recovery).toContain(form);
      }
      expect(err.text).toContain(`Recovery: ${recovery}`);
      expect(mockLookup).not.toHaveBeenCalled();
    });
  });

  /**
   * Nominatim answers an id past 2^63 − 1 with HTTP 500, so `["N0", <that id>]` was retried to
   * four attempts and failed as a retryable upstream_error. The id is refused before the lookup.
   */
  describe('ids past the 64-bit range', () => {
    it('fails as invalid_id_format, not retryable, with nothing looked up', async () => {
      mockLookup.mockRejectedValue(
        new McpError(JsonRpcErrorCode.ServiceUnavailable, 'Status: 500', { status: 500 }),
      );
      const err = await wireError(openstreetmapLookupObjects, {
        osm_ids: ['N0', 'N99999999999999999999999999'],
      });

      expect(err.data.reason).toBe('invalid_id_format');
      expect(err.data.retryable).not.toBe(true);
      expect(err.message).toBe(
        'Invalid OSM ID: "N99999999999999999999999999" names an id above 9223372036854775807, the largest an OSM object can carry.',
      );
      expect(err.text).toContain('(reason invalid_id_format');
      expect(mockLookup).not.toHaveBeenCalled();
    });

    it('still looks up the largest id itself', async () => {
      mockLookup.mockResolvedValue([]);
      const result = await runToolContract(openstreetmapLookupObjects, {
        osm_ids: ['n09223372036854775807'],
      });
      expect(mockLookup.mock.calls[0]?.[0].osm_ids).toEqual(['N9223372036854775807']);
      expect(result.structuredContent).toMatchObject({ not_found: ['N9223372036854775807'] });
    });
  });

  /**
   * #129: `within` on openstreetmap_query_bbox refuses id 0 before any query, but `osm_ids`
   * keeps sending it, since Nominatim's empty answer, listed under not_found, is the right one.
   */
  describe('id 0 (#129)', () => {
    it('looks up id 0 in every form and lists it under not_found', async () => {
      mockLookup.mockResolvedValue([]);
      const result = await runToolContract(openstreetmapLookupObjects, {
        osm_ids: ['N0', 'w000', 'relation/0', 'https://www.openstreetmap.org/node/0'],
      });
      expect(mockLookup.mock.calls[0]?.[0].osm_ids).toEqual(['N0', 'W0', 'R0']);
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({ not_found: ['N0', 'W0', 'R0'] });
      expect(textOf(result.content)).toContain('**Not found in Nominatim:** N0, W0, R0');
    });
  });

  /**
   * Regression for #59: `parseOsmRef` stops a malformed ID at the boundary, but a
   * genuine Nominatim 400 — an unsupported `accept-language` value, say — still reached
   * the same catch block and was folded into the retryable `upstream_error` bucket.
   */
  describe('invalid parameters (#59)', () => {
    const failWith = (message: string) => {
      mockLookup.mockRejectedValue(nominatimBadRequest(message));
      return wireError(
        openstreetmapLookupObjects,
        { osm_ids: ['N240109189'] },
        { tenantId: 'test' },
      );
    };

    it('surfaces a Nominatim 400 as non-retryable invalid_parameters', async () => {
      const err = await failWith("Unsupported 'accept-language' value");
      expect(err.data.reason).toBe('invalid_parameters');
      expect(err.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(err.data.retryable).not.toBe(true);
    });

    it("preserves Nominatim's own message and drops the base-URL hint", async () => {
      const err = await failWith("Unsupported 'accept-language' value");
      expect(err.message).toContain("Unsupported 'accept-language' value");
      expect(err.data.recovery?.hint).toBeDefined();
      expect(err.data.recovery?.hint).not.toContain('OSM_NOMINATIM_BASE_URL');
    });

    it('still routes a 429 to rate_limited and a 503 to upstream_error', async () => {
      for (const [error, reason] of [
        [
          new McpError(JsonRpcErrorCode.RateLimited, 'Status: 429', { status: 429 }),
          'rate_limited',
        ],
        [
          new McpError(JsonRpcErrorCode.ServiceUnavailable, 'Status: 503', { status: 503 }),
          'upstream_error',
        ],
      ] as const) {
        mockLookup.mockRejectedValue(error);
        const ctx = createMockContext({
          tenantId: 'test',
          errors: openstreetmapLookupObjects.errors,
        });
        const input = openstreetmapLookupObjects.input.parse({ osm_ids: ['N240109189'] });
        const err = (await captureThrown(
          openstreetmapLookupObjects.handler(input, ctx),
        )) as ContractError;
        expect(err.data.reason).toBe(reason);
      }
    });
  });

  /**
   * #120: a request Nominatim never answered reached the caller with no reason or recovery.
   * The refused, unresolvable, and timed-out shapes are tabled on
   * openstreetmap_search_places; this proves this tool's catch maps one and leaves a caller
   * cancellation alone, through the real service with only `fetch` faked.
   */
  describe('unanswered requests (#120)', () => {
    const fetchStub = vi.fn<typeof fetch>();
    let service: NominatimService;

    beforeEach(async () => {
      const actual = await vi.importActual<
        typeof import('@/services/nominatim/nominatim-service.js')
      >('@/services/nominatim/nominatim-service.js');
      service = new actual.NominatimService({} as AppConfig, {} as StorageService);
      mockLookup.mockImplementation((params, ctx) => service.lookup(params, ctx));
      fetchStub.mockReset();
      vi.stubGlobal('fetch', fetchStub);
      vi.useFakeTimers();
    });

    afterEach(() => {
      service.dispose();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });

    /** Answers the Nominatim host with `respond(init)`; any other host fails the call. */
    const nominatimFetch = (respond: (init: RequestInit | undefined) => Promise<Response>) => {
      fetchStub.mockImplementation(async (url, init) => {
        const { hostname } = new URL(String(url));
        if (hostname === 'nominatim.openstreetmap.org') return respond(init);
        throw new Error(`Unmocked fetch to ${hostname}`);
      });
    };

    it('fails a refused connection as retryable upstream_error on both surfaces', async () => {
      nominatimFetch(async () => {
        throw new TypeError('fetch failed', {
          cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), {
            code: 'ECONNREFUSED',
          }),
        });
      });
      const recovery = openstreetmapLookupObjects.errors?.find(
        (entry) => entry.reason === 'upstream_error',
      )?.recovery;

      const pending = wireError(
        openstreetmapLookupObjects,
        { osm_ids: ['N240109189'] },
        { tenantId: 't' },
      );
      await vi.advanceTimersByTimeAsync(60_000);
      const err = await pending;

      expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(err.data).toMatchObject({ reason: 'upstream_error', retryable: true });
      expect(err.data.recovery?.hint).toBe(recovery);
      expect(err.message).toBe(
        'Network error during fetch GET https://nominatim.openstreetmap.org/…?…: fetch failed (failed after 4 attempts)',
      );
      expect(err.text).toContain(`Recovery: ${recovery}`);
      expect(err.text).toContain('(reason upstream_error · retryable');
      expect(fetchStub).toHaveBeenCalledTimes(4);
    });

    // #121: a hung instance ends at the call's 50 s budget, under a client's 60 s timeout.
    it('fails a hung instance at the 50 s call budget as retryable upstream_error', async () => {
      nominatimFetch(
        (init) =>
          new Promise<never>((_, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
              once: true,
            });
          }),
      );
      const recovery = openstreetmapLookupObjects.errors?.find(
        (entry) => entry.reason === 'upstream_error',
      )?.recovery;

      let settled = false;
      const pending = wireError(
        openstreetmapLookupObjects,
        { osm_ids: ['N240109189'] },
        { tenantId: 't' },
      ).finally(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(50_000);
      expect(settled).toBe(true);
      const err = await pending;

      expect(err.data).toMatchObject({ reason: 'upstream_error', retryable: true });
      expect(err.data.recovery?.hint).toBe(recovery);
      expect(err.message).toBe('Nominatim did not answer within the 50000ms budget for this call.');
      expect(err.text).toContain(`Recovery: ${recovery}`);
      expect(fetchStub).toHaveBeenCalledTimes(2);
    });

    // Read off the handler's throw: the envelope settles any post-abort failure as cancelled.
    it('passes a caller abort through untouched', async () => {
      nominatimFetch(
        (init) =>
          new Promise<never>((_, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
              once: true,
            });
          }),
      );
      const caller = new AbortController();
      const ctx = createMockContext({
        tenantId: 't',
        signal: caller.signal,
        errors: openstreetmapLookupObjects.errors,
      });
      const input = openstreetmapLookupObjects.input.parse({ osm_ids: ['N240109189'] });
      const pending = captureThrown(openstreetmapLookupObjects.handler(input, ctx));
      await vi.advanceTimersByTimeAsync(1_000);
      caller.abort();
      const thrown = (await pending) as ContractError;

      expect(thrown).toBeInstanceOf(McpError);
      expect(thrown.code).toBe(JsonRpcErrorCode.RequestCancelled);
      expect(thrown.data).toMatchObject({ errorSource: 'FetchAborted' });
      expect(thrown.data.reason).toBeUndefined();
    });
  });

  describe('sparse upstream payload', () => {
    it('handles results with minimal fields', async () => {
      const sparsePlace: NominatimPlace = {
        place_id: 777,
        lat: 47.0,
        lon: -122.0,
        display_name: 'Unnamed place',
      };
      mockLookup.mockResolvedValue([sparsePlace]);
      const ctx = createMockContext({
        tenantId: 'test',
        errors: openstreetmapLookupObjects.errors,
      });
      const input = openstreetmapLookupObjects.input.parse({ osm_ids: ['R777'] });
      const result = await openstreetmapLookupObjects.handler(input, ctx);

      // Sparse place has no osm_type/osm_id so it won't match the requested ID
      expect(result.total).toBe(1);
      expect(result.results[0]?.name).toBeUndefined();
      expect(result.results[0]?.category).toBeUndefined();
    });

    // #132: no addresstype upstream means no key and no line, and type is never copied in.
    it('omits addresstype and its line when the upstream record has none', async () => {
      mockLookup.mockResolvedValue([nodePlace]);
      const result = await runToolContract(openstreetmapLookupObjects, { osm_ids: ['N240109189'] });
      const place = (result.structuredContent as { results: Record<string, unknown>[] })
        .results[0]!;
      expect(place.type).toBe('tower');
      expect(Object.hasOwn(place, 'addresstype')).toBe(false);
      expect(textOf(result.content)).not.toContain('Address type');
    });

    // The upstream body is not validated, so a label that is not a string must not fail the call.
    it.each([[5], [true], [{}], [['state']]])(
      'omits an addresstype of %j instead of failing the call',
      async (addresstype) => {
        mockLookup.mockResolvedValue([
          { ...nodePlace, addresstype } as unknown as typeof nodePlace,
        ]);
        const result = await runToolContract(openstreetmapLookupObjects, {
          osm_ids: ['N240109189'],
        });
        expect(result.isError).toBeFalsy();
        const place = (result.structuredContent as { results: Record<string, unknown>[] })
          .results[0]!;
        expect(place.type).toBe('tower');
        expect(Object.hasOwn(place, 'addresstype')).toBe(false);
        expect(textOf(result.content)).not.toContain('Address type');
      },
    );

    // An empty label is no label: never an empty string on structuredContent.
    it('omits an empty addresstype rather than passing it through', async () => {
      mockLookup.mockResolvedValue([{ ...nodePlace, addresstype: '' }]);
      const result = await runToolContract(openstreetmapLookupObjects, { osm_ids: ['N240109189'] });
      expect(result.isError).toBeFalsy();
      const place = (result.structuredContent as { results: Record<string, unknown>[] })
        .results[0]!;
      expect(place.type).toBe('tower');
      expect(Object.hasOwn(place, 'addresstype')).toBe(false);
      expect(textOf(result.content)).not.toContain('Address type');
    });
  });

  describe('format', () => {
    it('renders results with key fields', () => {
      const output = {
        results: [
          {
            place_id: 1001,
            osm_type: 'node' as const,
            osm_id: 240109189,
            lat: 47.6205,
            lon: -122.3493,
            display_name: 'Space Needle, Seattle, WA',
            name: 'Space Needle',
            category: 'man_made',
            type: 'tower',
          },
        ],
        not_found: [],
        total: 1,
        attribution: 'Data © OpenStreetMap contributors, ODbL 1.0',
      };
      const blocks = openstreetmapLookupObjects.format!(output);
      expect(blocks[0]!.type).toBe('text');
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('Space Needle');
      expect(text).toContain('47.6205');
      expect(text).toContain('-122.3493');
      expect(text).toContain('N240109189');
      expect(text).toContain('man_made');
      expect(text).toContain('OpenStreetMap');
    });

    it('renders not_found IDs when present', () => {
      const output = {
        results: [],
        not_found: ['W99999999'],
        total: 0,
        attribution: 'Data © OpenStreetMap contributors, ODbL 1.0',
      };
      const blocks = openstreetmapLookupObjects.format!(output);
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('**Not found in Nominatim:** W99999999');
    });
  });

  describe('geometry_tolerance_meters (#165)', () => {
    const geometries = [
      ['Point', { type: 'Point', coordinates: [-122.3493, 47.6205] }],
      [
        'LineString',
        {
          type: 'LineString',
          coordinates: [
            [-122.35, 47.62],
            [-122.34, 47.62],
          ],
        },
      ],
      [
        'Polygon',
        {
          type: 'Polygon',
          coordinates: [
            [
              [-122.4, 47.55],
              [-122.3, 47.55],
              [-122.3, 47.65],
              [-122.4, 47.65],
              [-122.4, 47.55],
            ],
          ],
        },
      ],
      [
        'MultiPolygon',
        {
          type: 'MultiPolygon',
          coordinates: [
            [
              [
                [177, -19],
                [180, -19],
                [180, -16],
                [177, -16],
                [177, -19],
              ],
            ],
          ],
        },
      ],
      [
        'GeometryCollection',
        {
          type: 'GeometryCollection',
          geometries: [{ type: 'Point', coordinates: [-122.3493, 47.6205] }],
        },
      ],
    ] as const;

    it.each([0, 0.25, 10, 100])(
      'forwards geometry_tolerance_meters=%s to service.lookup',
      async (tolerance) => {
        mockLookup.mockResolvedValue([{ ...nodePlace, geojson: geometries[0][1] }]);
        const result = await runToolContract(openstreetmapLookupObjects, {
          osm_ids: ['N240109189'],
          geometry_tolerance_meters: tolerance,
        });
        expect(result.isError).not.toBe(true);
        expect(mockLookup).toHaveBeenCalledWith(
          expect.objectContaining({ geometryToleranceMeters: tolerance }),
          expect.anything(),
        );
      },
    );

    it.each([-1, -0.0001, 'ten', true, Number.NaN, Number.POSITIVE_INFINITY])(
      'rejects invalid geometry_tolerance_meters=%j at contract boundary before calling service',
      async (bad) => {
        const result = await runToolContract(openstreetmapLookupObjects, {
          osm_ids: ['N240109189'],
          geometry_tolerance_meters: bad,
        } as never);
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: { code: JsonRpcErrorCode.InvalidParams },
        });
        expect(mockLookup).not.toHaveBeenCalled();
      },
    );

    it('rejects stringified numbers on the Zod input schema directly', () => {
      expect(
        openstreetmapLookupObjects.input.safeParse({
          osm_ids: ['N240109189'],
          geometry_tolerance_meters: '10',
        }).success,
      ).toBe(false);
    });

    it.each(geometries)(
      'emits %s geometry on structuredContent and as a CommonMark code_inline span on content[]',
      async (_label, geojson) => {
        mockLookup.mockResolvedValue([{ ...wayPlace, geojson }]);
        const result = await runToolContract(openstreetmapLookupObjects, {
          osm_ids: ['W50637691'],
          geometry_tolerance_meters: 10,
        });
        expect(result.isError).not.toBe(true);
        const structured = result.structuredContent as {
          results: Array<{ geometry?: Record<string, unknown> }>;
        };
        expect(structured.results[0]?.geometry).toEqual(geojson);

        const text = textOf(result.content);
        expect(text).toContain(`**Geometry:** \`${JSON.stringify(geojson)}\``);
        const inlineCodes = commonmark
          .parse(text, {})
          .flatMap((token) => token.children ?? [])
          .filter((child) => child.type === 'code_inline')
          .map((child) => child.content);
        expect(inlineCodes).toContain(JSON.stringify(geojson));
        expect(JSON.parse(inlineCodes[0]!)).toEqual(geojson);
      },
    );

    it('omits geometry and **Geometry:** when geometry_tolerance_meters is omitted even if service returned geojson', async () => {
      mockLookup.mockResolvedValue([{ ...wayPlace, geojson: geometries[2][1] }]);
      const result = await runToolContract(openstreetmapLookupObjects, {
        osm_ids: ['W50637691'],
      });
      expect(mockLookup.mock.calls[0]![0]).not.toHaveProperty('geometryToleranceMeters');
      const place = (result.structuredContent as { results: Record<string, unknown>[] })
        .results[0]!;
      expect(Object.hasOwn(place, 'geometry')).toBe(false);
      expect(textOf(result.content)).not.toContain('**Geometry:**');
    });

    it.each([
      ['absent', undefined],
      ['null', null],
      ['array', []],
      ['string', 'bad'],
    ])(
      'omits geometry when geometry_tolerance_meters is set and service place carries %s geojson',
      async (_label, bad) => {
        mockLookup.mockResolvedValue([
          { ...wayPlace, geojson: bad as unknown as Record<string, unknown> },
        ]);
        const result = await runToolContract(openstreetmapLookupObjects, {
          osm_ids: ['W50637691'],
          geometry_tolerance_meters: 10,
        });
        expect(result.isError).not.toBe(true);
        const place = (result.structuredContent as { results: Record<string, unknown>[] })
          .results[0]!;
        expect(Object.hasOwn(place, 'geometry')).toBe(false);
        expect(textOf(result.content)).not.toContain('**Geometry:**');
      },
    );

    it('round-trips hostile upstream strings inside geometry verbatim as inert code_inline', async () => {
      const hostileGeo = {
        type: 'Point',
        coordinates: [-122.3493, 47.6205],
        note: '``` **bold** [evil](https://evil.example) <script>alert(1)</script>\n# Heading',
      };
      mockLookup.mockResolvedValue([{ ...nodePlace, geojson: hostileGeo }]);
      const result = await runToolContract(openstreetmapLookupObjects, {
        osm_ids: ['N240109189'],
        geometry_tolerance_meters: 0,
      });
      const text = textOf(result.content);
      const tokens = commonmark.parse(text, {});
      const inlineTokens = tokens.flatMap((t) => t.children ?? []);
      const codeSpans = inlineTokens.filter((t) => t.type === 'code_inline').map((t) => t.content);

      expect(codeSpans).toContain(JSON.stringify(hostileGeo));
      expect(inlineTokens.filter((t) => t.type === 'html_inline')).toEqual([]);
      expect(inlineTokens.filter((t) => t.type === 'link_open')).toEqual([]);
      expect(commonmark.render(text)).not.toContain('<script>');
    });

    it('combines geometry_tolerance_meters with extratags, namedetails, language, multiple IDs, and not_found', async () => {
      mockLookup.mockResolvedValue([
        {
          ...nodePlace,
          extratags: { wikidata: 'Q5317' },
          namedetails: { name: 'Space Needle', 'name:fr': 'Space Needle' },
          geojson: geometries[0][1],
        },
        {
          ...wayPlace,
          extratags: { building: 'yes' },
          geojson: geometries[2][1],
        },
      ]);
      const result = await runToolContract(openstreetmapLookupObjects, {
        osm_ids: ['N240109189', 'W50637691', 'R999999999'],
        geometry_tolerance_meters: 100,
        extratags: true,
        namedetails: true,
        language: 'fr',
      });
      expect(result.isError).not.toBe(true);
      expect(mockLookup).toHaveBeenCalledWith(
        {
          osm_ids: ['N240109189', 'W50637691', 'R999999999'],
          extratags: true,
          namedetails: true,
          language: 'fr',
          geometryToleranceMeters: 100,
        },
        expect.anything(),
      );
      const structured = result.structuredContent as {
        results: Array<{
          geometry?: Record<string, unknown>;
          extratags?: Record<string, string>;
          namedetails?: Record<string, string>;
        }>;
        not_found: string[];
        notice?: string;
        tagSelectionCaveat?: string;
      };
      expect(structured.results[0]?.geometry).toEqual(geometries[0][1]);
      expect(structured.results[0]?.extratags).toEqual({ wikidata: 'Q5317' });
      expect(structured.results[0]?.namedetails).toEqual({
        name: 'Space Needle',
        'name:fr': 'Space Needle',
      });
      expect(structured.results[1]?.geometry).toEqual(geometries[2][1]);
      expect(structured.not_found).toEqual(['R999999999']);
      expect(structured.notice).toBeDefined();
      expect(structured.tagSelectionCaveat).toBeDefined();

      const text = textOf(result.content);
      expect(text).toContain('**Geometry:**');
      expect(text).toContain('**Extra tags:**');
      expect(text).toContain('**Name details:**');
      expect(text).toContain('**Not found in Nominatim:** R999999999');
    });
  });
});
