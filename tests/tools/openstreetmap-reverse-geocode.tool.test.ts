/**
 * @fileoverview Tests for the openstreetmap-reverse-geocode tool.
 * @module tests/tools/openstreetmap-reverse-geocode.tool.test
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openstreetmapReverseGeocode } from '@/mcp-server/tools/definitions/openstreetmap-reverse-geocode.tool.js';
import type { NominatimService } from '@/services/nominatim/nominatim-service.js';
import type {
  NominatimErrorBody,
  NominatimPlace,
  NominatimReverseParams,
} from '@/services/nominatim/types.js';
import { contentText } from '../helpers/content.js';
import { type ContractError, captureThrown, wireError } from '../helpers/handler-error.js';
import { markdownText } from '../helpers/markdown.js';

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

const mockReverse =
  vi.fn<
    (params: NominatimReverseParams, ctx: Context) => Promise<NominatimPlace | NominatimErrorBody>
  >();

vi.mock('@/services/nominatim/nominatim-service.js', () => ({
  getNominatimService: () => ({ reverse: mockReverse }),
}));

// The #120 cases route mockReverse through the real service at the fetch seam, which reads
// its base URL here rather than from the developer's environment.
vi.mock('@/config/server-config.js', () => ({
  getServerConfig: () => ({
    nominatimBaseUrl: 'https://nominatim.openstreetmap.org',
    nominatimUserAgent: 'openstreetmap-mcp-server/test',
  }),
}));

// --- fixtures ------------------------------------------------------------

const validPlace: NominatimPlace = {
  place_id: 5678,
  osm_type: 'way',
  osm_id: 50637691,
  lat: 47.6062,
  lon: -122.3321,
  display_name: '400 Broad Street, Seattle, Washington, 98109, United States',
  name: 'Space Needle',
  category: 'man_made',
  type: 'tower',
  address: {
    house_number: '400',
    road: 'Broad Street',
    city: 'Seattle',
    state: 'Washington',
    postcode: '98109',
    country: 'United States',
    country_code: 'us',
  },
  boundingbox: [47.619, 47.622, -122.352, -122.347],
};

/** What /reverse serves over open ocean — an error string and no place fields at all. */
const noDataBody: NominatimErrorBody = { error: 'Unable to geocode' };

const sparsePlace: NominatimPlace = {
  place_id: 1111,
  lat: 47.6,
  lon: -122.3,
  display_name: 'Some unnamed road, Seattle, WA',
};

// -------------------------------------------------------------------------

describe('openstreetmapReverseGeocode', () => {
  beforeEach(() => {
    mockReverse.mockReset();
  });

  describe('argument aliases (#110)', () => {
    it('maps latitude and longitude with canonical defaults and both output surfaces', async () => {
      mockReverse.mockResolvedValue(validPlace);
      const result = await runToolContract(openstreetmapReverseGeocode, {
        latitude: 47.6205,
        longitude: -122.3493,
      } as never);
      expect(result.isError).not.toBe(true);
      expect(mockReverse).toHaveBeenCalledWith(
        { lat: 47.6205, lon: -122.3493, zoom: 18, extratags: false, namedetails: false },
        expect.anything(),
      );
      expect(result.structuredContent).toMatchObject({ result: { place_id: 5678 } });
      expect(
        result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n'),
      ).toContain('Space Needle');
    });

    it('keeps no_coverage recovery on both surfaces after alias parsing', async () => {
      mockReverse.mockResolvedValue(noDataBody);
      const result = await runToolContract(openstreetmapReverseGeocode, {
        latitude: 0,
        longitude: 0,
      } as never);
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason: 'no_coverage' } },
      });
      expect(
        result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n'),
      ).toContain('No OSM data at coordinates (0, 0)');
    });
  });

  describe('happy path', () => {
    it('returns the closest OSM object for valid coordinates', async () => {
      mockReverse.mockResolvedValue(validPlace);
      const ctx = createMockContext({
        tenantId: 'test',
        errors: openstreetmapReverseGeocode.errors,
      });
      const input = openstreetmapReverseGeocode.input.parse({ lat: 47.6205, lon: -122.3493 });
      const result = await openstreetmapReverseGeocode.handler(input, ctx);

      expect(result.result).toMatchObject({
        place_id: 5678,
        osm_type: 'way',
        osm_id: 50637691,
        lat: 47.6062,
        lon: -122.3321,
        display_name: expect.stringContaining('Broad Street'),
        name: 'Space Needle',
        category: 'man_made',
        type: 'tower',
      });
      expect(result.attribution).toContain('OpenStreetMap');
    });

    it('accepts optional parameters (zoom, layer, extratags, language)', async () => {
      mockReverse.mockResolvedValue(validPlace);
      const ctx = createMockContext({
        tenantId: 'test',
        errors: openstreetmapReverseGeocode.errors,
      });
      const input = openstreetmapReverseGeocode.input.parse({
        lat: 47.6062,
        lon: -122.3321,
        zoom: 16,
        extratags: true,
        language: 'en',
      });
      const result = await openstreetmapReverseGeocode.handler(input, ctx);
      expect(result.result.place_id).toBe(5678);
      expect(mockReverse).toHaveBeenCalledOnce();
    });

    // #132: the rendering rule is tabled in openstreetmap-format.test.ts; this is the wiring.
    it('returns addresstype as sent on both surfaces', async () => {
      mockReverse.mockResolvedValue({ ...validPlace, addresstype: 'man_made' });
      const result = await runToolContract(openstreetmapReverseGeocode, {
        lat: 47.6205,
        lon: -122.3493,
      });
      expect((result.structuredContent as { result: { addresstype?: string } }).result).toEqual(
        expect.objectContaining({ category: 'man_made', type: 'tower', addresstype: 'man_made' }),
      );
      expect(
        result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n'),
      ).toContain('**Category:** man_made / tower\n**Address type:** man_made\n');
    });
  });

  describe('sparse upstream payload', () => {
    it('handles a result missing all optional fields', async () => {
      mockReverse.mockResolvedValue(sparsePlace);
      const ctx = createMockContext({
        tenantId: 'test',
        errors: openstreetmapReverseGeocode.errors,
      });
      const input = openstreetmapReverseGeocode.input.parse({ lat: 47.6, lon: -122.3 });
      const result = await openstreetmapReverseGeocode.handler(input, ctx);

      expect(result.result.place_id).toBe(1111);
      expect(result.result.name).toBeUndefined();
      expect(result.result.category).toBeUndefined();
      expect(result.result.address).toBeUndefined();
    });

    // #132: no addresstype upstream means no key and no line, and type is never copied in.
    it('omits addresstype and its line when the upstream record has none', async () => {
      mockReverse.mockResolvedValue(validPlace);
      const result = await runToolContract(openstreetmapReverseGeocode, {
        lat: 47.6205,
        lon: -122.3493,
      });
      const structured = result.structuredContent as { result: Record<string, unknown> };
      expect(structured.result.type).toBe('tower');
      expect(Object.hasOwn(structured.result, 'addresstype')).toBe(false);
      expect(
        result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n'),
      ).not.toContain('Address type');
    });

    // The upstream body is not validated, so a label that is not a string must not fail the call.
    it.each([[5], [true], [{}], [['state']]])(
      'omits an addresstype of %j instead of failing the call',
      async (addresstype) => {
        mockReverse.mockResolvedValue({
          ...validPlace,
          addresstype,
        } as unknown as typeof validPlace);
        const result = await runToolContract(openstreetmapReverseGeocode, {
          lat: 47.6205,
          lon: -122.3493,
        });
        expect(result.isError).toBeFalsy();
        const structured = result.structuredContent as { result: Record<string, unknown> };
        expect(structured.result.type).toBe('tower');
        expect(Object.hasOwn(structured.result, 'addresstype')).toBe(false);
        expect(
          result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n'),
        ).not.toContain('Address type');
      },
    );
  });

  /**
   * Regression for #52 / #161: the tool matched on proximity and never disclosed that
   * extratags/namedetails decorate whatever object it matched rather than selecting one,
   * and omit other OSM tags (use openstreetmap_query_raw for the full OSM tag set).
   */
  describe('tag-selection caveat (#52)', () => {
    it('reaches structuredContent and content[] when extratags was requested', async () => {
      mockReverse.mockResolvedValue(validPlace);
      const result = await runToolContract(openstreetmapReverseGeocode, {
        lat: 47.6205,
        lon: -122.3493,
        extratags: true,
      });

      const structured = result.structuredContent as { tagSelectionCaveat?: string };
      expect(structured.tagSelectionCaveat).toContain('Overpass-only');
      expect(structured.tagSelectionCaveat).toContain('openstreetmap_query_nearby');
      expect(
        (result.content as { type: string; text?: string }[])
          .map((block) => block.text ?? '')
          .join('\n'),
      ).toContain(structured.tagSelectionCaveat!);
    });

    // The case the caveat exists for: tags were asked for and the matched object
    // carries none, which says nothing about OpenStreetMap.
    it('fires on a sparse result carrying no tags at all', async () => {
      mockReverse.mockResolvedValue(sparsePlace);
      const ctx = createMockContext({
        tenantId: 'test',
        errors: openstreetmapReverseGeocode.errors,
      });
      const input = openstreetmapReverseGeocode.input.parse({
        lat: 47.6,
        lon: -122.3,
        extratags: true,
      });
      await openstreetmapReverseGeocode.handler(input, ctx);

      expect(getEnrichment(ctx).tagSelectionCaveat).toContain('Overpass-only');
    });

    // Coordinates pick the object here, so no tag-selection mistake is available. The
    // live hazard needs extratags or namedetails, neither of which a default call carries.
    it('stays off when neither extratags nor namedetails was requested', async () => {
      mockReverse.mockResolvedValue(validPlace);
      const result = await runToolContract(openstreetmapReverseGeocode, {
        lat: 47.6205,
        lon: -122.3493,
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
      mockReverse.mockResolvedValue(sparsePlace);
      for (const flags of [
        { extratags: false, namedetails: true },
        { extratags: true, namedetails: true },
      ]) {
        const result = await runToolContract(openstreetmapReverseGeocode, {
          lat: 47.6205,
          lon: -122.3493,
          ...flags,
        });
        const structured = result.structuredContent as { tagSelectionCaveat?: string };
        expect(structured.tagSelectionCaveat).toContain('Overpass-only');
        expect(structured.tagSelectionCaveat).toContain('namedetails');
        expect(structured.tagSelectionCaveat).toContain('openstreetmap_query_raw');
        expect(structured.tagSelectionCaveat).not.toMatch(/an absent (attribute )?tag describes/i);
        expect(contentText(result.content)).toContain(structured.tagSelectionCaveat!);
      }
    });
  });

  describe('namedetails and empty tag-map parity (#161)', () => {
    const placeWithNames: NominatimPlace = {
      ...validPlace,
      extratags: { wikidata: 'Q14295' },
      namedetails: {
        iata: 'SEA',
        icao: 'KSEA',
        alt_name: 'Sea-Tac Airport;SEA Airport',
        '_place_name:ja': 'シアトル',
      },
    };

    it('forwards namedetails: true (alone or with extratags/language) and renders both surfaces', async () => {
      mockReverse.mockResolvedValue(placeWithNames);
      const result = await runToolContract(openstreetmapReverseGeocode, {
        lat: 47.448,
        lon: -122.309,
        namedetails: true,
        language: 'en',
      });
      expect(result.isError).not.toBe(true);
      expect(mockReverse).toHaveBeenCalledWith(
        expect.objectContaining({
          lat: 47.448,
          lon: -122.309,
          extratags: false,
          namedetails: true,
          language: 'en',
        }),
        expect.anything(),
      );
      const structured = result.structuredContent as {
        result: { namedetails?: Record<string, string> };
      };
      expect(structured.result.namedetails).toEqual(placeWithNames.namedetails);
      const text = contentText(result.content);
      expect(text).toContain('**Name details:**');
      expect(text).toContain('iata: SEA');
      expect(text).toContain('\\_place_name:ja: シアトル');
    });

    it('omits namedetails when namedetails is false even if upstream returned one', async () => {
      mockReverse.mockResolvedValue(placeWithNames);
      const result = await runToolContract(openstreetmapReverseGeocode, {
        lat: 47.448,
        lon: -122.309,
      });
      const place = (result.structuredContent as { result: Record<string, unknown> }).result;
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
        mockReverse.mockResolvedValue({
          ...sparsePlace,
          extratags: badValue as unknown as Record<string, string>,
          namedetails: badValue as unknown as Record<string, string>,
        });
        const result = await runToolContract(openstreetmapReverseGeocode, {
          lat: 47.6,
          lon: -122.3,
          extratags: true,
          namedetails: true,
        });
        expect(result.isError).not.toBe(true);
        const place = (result.structuredContent as { result: Record<string, unknown> }).result;
        expect(Object.hasOwn(place, 'extratags')).toBe(false);
        expect(Object.hasOwn(place, 'namedetails')).toBe(false);
        const text = contentText(result.content);
        expect(text).not.toContain('**Extra tags:**');
        expect(text).not.toContain('**Name details:**');
      },
    );

    it('uses honest extratags descriptions naming namedetails, address/primary fields, and openstreetmap_query_raw', () => {
      const inputDesc = openstreetmapReverseGeocode.input.shape.extratags.description ?? '';
      const outputDesc =
        openstreetmapReverseGeocode.output.shape.result.shape.extratags.description ?? '';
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
   * enrichment field rendered under the raw key `**tagSelectionCaveat:**` while the
   * three Overpass tools showed prose headings.
   */
  describe('enrichment trailer labels (#63)', () => {
    it('renders the caveat under a human heading, not the raw camelCase key', async () => {
      mockReverse.mockResolvedValue(validPlace);
      const result = await runToolContract(openstreetmapReverseGeocode, {
        lat: 47.6205,
        lon: -122.3493,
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
      mockReverse.mockResolvedValue(validPlace);
      const result = await runToolContract(openstreetmapReverseGeocode, {
        lat: 47.6205,
        lon: -122.3493,
        extratags: true,
      });
      expect(
        (result.structuredContent as { tagSelectionCaveat?: string }).tagSelectionCaveat,
      ).toContain('Overpass-only');
    });
  });

  describe('error paths', () => {
    it('throws no_coverage when Nominatim returns an error field', async () => {
      mockReverse.mockResolvedValue(noDataBody);
      const ctx = createMockContext({
        tenantId: 'test',
        errors: openstreetmapReverseGeocode.errors,
      });
      const input = openstreetmapReverseGeocode.input.parse({ lat: 0, lon: 0 });
      await expect(openstreetmapReverseGeocode.handler(input, ctx)).rejects.toMatchObject({
        data: { reason: 'no_coverage' },
      });
    });

    it('propagates service errors', async () => {
      mockReverse.mockRejectedValue(new Error('ServiceUnavailable'));
      const ctx = createMockContext({
        tenantId: 'test',
        errors: openstreetmapReverseGeocode.errors,
      });
      const input = openstreetmapReverseGeocode.input.parse({ lat: 47.6, lon: -122.3 });
      await expect(openstreetmapReverseGeocode.handler(input, ctx)).rejects.toThrow(
        'ServiceUnavailable',
      );
    });
  });

  /**
   * #137: the no_coverage hint was one fixed string advising a lower zoom (`zoom=10`). A lower
   * zoom searches a subset of what a higher one does with the same layers, so it never finds a
   * result a higher zoom missed. The hint is built from the zoom and layer the call sent.
   */
  describe('no_coverage recovery hint (#137)', () => {
    const NOT_MAPPED =
      'A point with no result at zoom 18 is open water or unmapped territory; verify the coordinates.';
    const AT_18 = 'Zoom 18 already searches every level, so no other zoom finds a result here.';

    it('keeps the code, reason, and message on both surfaces', async () => {
      mockReverse.mockResolvedValue(noDataBody);
      const err = await wireError(openstreetmapReverseGeocode, { lat: 0, lon: -150, zoom: 3 });
      expect(err.code).toBe(JsonRpcErrorCode.NotFound);
      expect(err.data.reason).toBe('no_coverage');
      expect(err.message).toBe('No OSM data at coordinates (0, -150): Unable to geocode');
      expect(err.text).toContain('No OSM data at coordinates (0, -150): Unable to geocode');
    });

    it.each([
      [
        'zoom 3',
        { zoom: 3 },
        `Retry at zoom 18, which searches every level zoom 3 does and finer ones; a lower zoom never finds a result where a higher one found none. ${NOT_MAPPED}`,
      ],
      [
        'zoom 10',
        { zoom: 10 },
        `Retry at zoom 18, which searches every level zoom 10 does and finer ones; a lower zoom never finds a result where a higher one found none. ${NOT_MAPPED}`,
      ],
      [
        'zoom 17',
        { zoom: 17 },
        `Retry at zoom 18, which searches every level zoom 17 does and finer ones; a lower zoom never finds a result where a higher one found none. ${NOT_MAPPED}`,
      ],
      ['zoom 18', { zoom: 18 }, `${AT_18} ${NOT_MAPPED}`],
      ['zoom omitted (sent as 18)', {}, `${AT_18} ${NOT_MAPPED}`],
      [
        'layer=poi at zoom 16',
        { zoom: 16, layer: 'poi' },
        'Retry at zoom 18, which searches every level zoom 16 does and finer ones; a lower zoom never finds a result where a higher one found none. layer=poi leaves out the address layer, which supplies the boundary and country containing the point; add address to layer or omit layer.',
      ],
      [
        'layer=poi at zoom 18',
        { zoom: 18, layer: 'poi' },
        `${AT_18} layer=poi leaves out the address layer, which supplies the boundary and country containing the point; add address to layer or omit layer.`,
      ],
      [
        'a padded list without address',
        { zoom: 12, layer: ' natural,manmade ' },
        'Retry at zoom 18, which searches every level zoom 12 does and finer ones; a lower zoom never finds a result where a higher one found none. layer=natural,manmade leaves out the address layer, which supplies the boundary and country containing the point; add address to layer or omit layer.',
      ],
      [
        'layer=Address,poi (address in any casing)',
        { zoom: 16, layer: 'Address,poi' },
        `Retry at zoom 18, which searches every level zoom 16 does and finer ones; a lower zoom never finds a result where a higher one found none. ${NOT_MAPPED}`,
      ],
      [
        'layer=poi, address (a space after the comma)',
        { zoom: 16, layer: 'poi, address' },
        `Retry at zoom 18, which searches every level zoom 16 does and finer ones; a lower zoom never finds a result where a higher one found none. ${NOT_MAPPED}`,
      ],
      [
        'layer="" (treated as omitted)',
        { zoom: 3, layer: '' },
        `Retry at zoom 18, which searches every level zoom 3 does and finer ones; a lower zoom never finds a result where a higher one found none. ${NOT_MAPPED}`,
      ],
      ['a blank layer (treated as omitted)', { zoom: 18, layer: '   ' }, `${AT_18} ${NOT_MAPPED}`],
    ])('builds the hint for %s on both surfaces', async (_label, args, hint) => {
      mockReverse.mockResolvedValue(noDataBody);
      const err = await wireError(openstreetmapReverseGeocode, { lat: 0, lon: -150, ...args });
      expect(err.data.reason).toBe('no_coverage');
      expect(err.data.recovery?.hint).toBe(hint);
      expect(err.text).toContain(`Recovery: ${hint}`);
      expect(err.data.recovery?.hint).not.toMatch(/lower zoom value|zoom=10/);
    });

    it('declares a zoom-agnostic contract recovery and a when that covers the zoom and layers sent', () => {
      const entry = openstreetmapReverseGeocode.errors?.find((e) => e.reason === 'no_coverage');
      expect(entry?.recovery).toBe(
        'Verify the coordinates (latitude, longitude in WGS84 decimal degrees). A lower zoom never finds a result where a higher one found none; zoom 18 searches every level.',
      );
      expect(entry?.recovery).not.toMatch(/lower zoom value|zoom=10/);
      expect(entry?.when).toBe(
        'Nominatim reported no OSM data at the coordinates for the zoom and layers sent — open ocean, unmapped territory, or no object in the requested layers.',
      );
    });
  });

  /**
   * Regression for #59: a 400 arrived with no `reason` and the catch block's bare
   * non-429 branch folded it into the retryable `upstream_error` bucket, handing back
   * a "verify OSM_NOMINATIM_BASE_URL" hint that cannot fix a rejected parameter.
   */
  describe('invalid parameters (#59)', () => {
    const failWith = (message: string) => {
      mockReverse.mockRejectedValue(nominatimBadRequest(message));
      return wireError(
        openstreetmapReverseGeocode,
        { lat: 47.6, lon: -122.3 },
        { tenantId: 'test' },
      );
    };

    it('surfaces a Nominatim 400 as non-retryable invalid_parameters', async () => {
      const err = await failWith("Parameter 'layer' must be a comma-separated list of: address");
      expect(err.data.reason).toBe('invalid_parameters');
      expect(err.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(err.data.retryable).not.toBe(true);
    });

    it("preserves Nominatim's own message and drops the base-URL hint", async () => {
      const err = await failWith("Parameter 'layer' must be a comma-separated list of: address");
      expect(err.message).toContain("Parameter 'layer'");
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
        mockReverse.mockRejectedValue(error);
        const ctx = createMockContext({
          tenantId: 'test',
          errors: openstreetmapReverseGeocode.errors,
        });
        const input = openstreetmapReverseGeocode.input.parse({ lat: 47.6, lon: -122.3 });
        const err = (await captureThrown(
          openstreetmapReverseGeocode.handler(input, ctx),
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
      mockReverse.mockImplementation((params, ctx) => service.reverse(params, ctx));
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
      const recovery = openstreetmapReverseGeocode.errors?.find(
        (entry) => entry.reason === 'upstream_error',
      )?.recovery;

      const pending = wireError(
        openstreetmapReverseGeocode,
        { lat: 47.6, lon: -122.3 },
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
      const recovery = openstreetmapReverseGeocode.errors?.find(
        (entry) => entry.reason === 'upstream_error',
      )?.recovery;

      let settled = false;
      const pending = wireError(
        openstreetmapReverseGeocode,
        { lat: 47.6, lon: -122.3 },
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
        errors: openstreetmapReverseGeocode.errors,
      });
      const input = openstreetmapReverseGeocode.input.parse({ lat: 47.6, lon: -122.3 });
      const pending = captureThrown(openstreetmapReverseGeocode.handler(input, ctx));
      await vi.advanceTimersByTimeAsync(1_000);
      caller.abort();
      const thrown = (await pending) as ContractError;

      expect(thrown).toBeInstanceOf(McpError);
      expect(thrown.code).toBe(JsonRpcErrorCode.RequestCancelled);
      expect(thrown.data).toMatchObject({ errorSource: 'FetchAborted' });
      expect(thrown.data.reason).toBeUndefined();
    });
  });

  describe('schema-level layer validation (#59)', () => {
    const reverseParams = () => mockReverse.mock.calls[0]![0];

    it('accepts every documented layer value and a comma-separated list', () => {
      for (const layer of ['address', 'poi', 'railway', 'natural', 'manmade', 'address,poi']) {
        expect(
          openstreetmapReverseGeocode.input.parse({ lat: 47.6, lon: -122.3, layer }).layer,
        ).toBe(layer);
      }
    });

    it('rejects an undocumented layer value, naming the field', () => {
      const parsed = openstreetmapReverseGeocode.input.safeParse({
        lat: 47.6,
        lon: -122.3,
        layer: 'bogus',
      });
      expect(parsed.success).toBe(false);
      expect(parsed.error!.issues.map((issue) => issue.path.join('.'))).toContain('layer');
    });

    /**
     * `layer` was a bare `z.string()` before the documented set became a published
     * `pattern`, so an empty value parsed and the handler dropped it. Nominatim itself
     * accepts any casing of a documented layer name, so neither form may be newly refused.
     */
    it('accepts an empty layer and forwards none', async () => {
      mockReverse.mockResolvedValue(validPlace);
      const ctx = createMockContext({
        tenantId: 'test',
        errors: openstreetmapReverseGeocode.errors,
      });
      const input = openstreetmapReverseGeocode.input.parse({ lat: 47.6, lon: -122.3, layer: '' });
      await openstreetmapReverseGeocode.handler(input, ctx);
      expect(reverseParams().layer).toBeUndefined();
    });

    it('accepts an uppercase layer and forwards it as given', async () => {
      mockReverse.mockResolvedValue(validPlace);
      const ctx = createMockContext({
        tenantId: 'test',
        errors: openstreetmapReverseGeocode.errors,
      });
      const input = openstreetmapReverseGeocode.input.parse({
        lat: 47.6,
        lon: -122.3,
        layer: 'ADDRESS',
      });
      await openstreetmapReverseGeocode.handler(input, ctx);
      expect(reverseParams().layer).toBe('ADDRESS');
    });

    it('accepts a mixed-case list and forwards the spacing as given', async () => {
      mockReverse.mockResolvedValue(validPlace);
      const ctx = createMockContext({
        tenantId: 'test',
        errors: openstreetmapReverseGeocode.errors,
      });
      const input = openstreetmapReverseGeocode.input.parse({
        lat: 47.6,
        lon: -122.3,
        layer: 'Address, poi',
      });
      await openstreetmapReverseGeocode.handler(input, ctx);
      expect(reverseParams().layer).toBe('Address, poi');
    });

    // #133: the rejection names the five layers rather than echoing the pattern source.
    it('rejects a semicolon list with the accepted forms, not the pattern (#133)', async () => {
      const hint =
        'layer: Expected one or more of address, poi, railway, natural, manmade, comma-separated, in any casing.';
      const error = await wireError(openstreetmapReverseGeocode, {
        lat: 47.6,
        lon: -122.3,
        layer: 'address;poi',
      });
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.data.reason).toBe('invalid_arguments');
      expect(error.data.recovery?.hint).toBe(hint);
      expect(error.message).not.toContain('must match pattern');
      expect(error.text).not.toContain('must match pattern');
      expect(error.text).toContain(hint);
      expect(mockReverse).not.toHaveBeenCalled();
    });
  });

  /**
   * #134: the wiring of the shared `language` pattern. Its form table runs on the advertised
   * pattern (tool-surface.test.ts) and its rewrite in the service.
   */
  describe('language validation (#134)', () => {
    it('rejects a language name before any request', async () => {
      mockReverse.mockResolvedValue(validPlace);
      const error = await wireError(openstreetmapReverseGeocode, {
        lat: 35.6586,
        lon: 139.7454,
        language: 'English',
      });
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.data.reason).toBe('invalid_arguments');
      expect(error.data.recovery?.hint).toBe(
        'language: Expected a language tag with a two- or three-letter primary subtag ("en", "zh-Hant", "en_US", "ja_rm"), or a comma-separated list of them, each optionally weighted ("fr;q=0.8"); a language name ("English") or an encoding or modifier suffix ("en_US.UTF-8", "sr_RS@latin") is not one.',
      );
      expect(mockReverse).not.toHaveBeenCalled();
    });

    it.each([
      ['EN', 'EN'],
      ['   ', undefined],
      ['zh_Hant_TW', 'zh_Hant_TW'],
      ['sr-Latn-RS;q=0.5', 'sr-Latn-RS;q=0.5'],
    ])('accepts %j and hands the service %j', async (language, sent) => {
      mockReverse.mockResolvedValue(validPlace);
      const result = await runToolContract(openstreetmapReverseGeocode, {
        lat: 35.6586,
        lon: 139.7454,
        language,
      });
      expect(result.isError).not.toBe(true);
      expect(mockReverse.mock.calls[0]![0].language).toBe(sent);
    });
  });

  describe('format', () => {
    it('renders all key fields', () => {
      const output = {
        result: {
          place_id: 5678,
          osm_type: 'way' as const,
          osm_id: 50637691,
          lat: 47.6062,
          lon: -122.3321,
          display_name: '400 Broad Street, Seattle, WA',
          name: 'Space Needle',
          category: 'man_made',
          type: 'tower',
          address: { road: 'Broad Street', city: 'Seattle' },
          boundingbox: [47.619, 47.622, -122.352, -122.347] as [number, number, number, number],
        },
        attribution: 'Data © OpenStreetMap contributors, ODbL 1.0',
      };
      const blocks = openstreetmapReverseGeocode.format!(output);
      expect(blocks[0]!.type).toBe('text');
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('Space Needle');
      expect(text).toContain('47.6062');
      expect(text).toContain('-122.3321');
      expect(text).toContain('5678');
      expect(text).toContain('W50637691');
      expect(text).toContain('man_made');
      expect(text).toContain('OpenStreetMap');
    });

    it('renders without optional fields when absent', () => {
      const output = {
        result: {
          place_id: 1111,
          lat: 47.6,
          lon: -122.3,
          display_name: 'Some road, Seattle, WA',
        },
        attribution: 'Data © OpenStreetMap contributors, ODbL 1.0',
      };
      const blocks = openstreetmapReverseGeocode.format!(output);
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain('1111');
      expect(text).toContain('47.6');
    });
  });

  describe('distance_meters (#164)', () => {
    it.each([
      [0, 0],
      [-0, 0],
      [0.04, 0],
      [5.04, 5],
      [5.05, 5.1],
      [153462.34, 153462.3],
    ])(
      'rounds distanceMeters %s to %s on structuredContent and renders **Distance:** right after **Coordinates:**',
      async (rawDistance, expected) => {
        mockReverse.mockResolvedValue({ ...validPlace, distanceMeters: rawDistance });
        const result = await runToolContract(openstreetmapReverseGeocode, {
          lat: 47.6205,
          lon: -122.3493,
        });
        expect(result.isError).not.toBe(true);
        const structured = result.structuredContent as {
          result: { distance_meters?: number };
        };
        expect(Object.is(structured.result.distance_meters, expected)).toBe(true);
        const text = contentText(result.content);
        expect(text).toContain(
          `**Coordinates:** ${validPlace.lat}, ${validPlace.lon}\n**Distance:** ${expected} m\n**Place ID:** ${validPlace.place_id}`,
        );
      },
    );

    it('omits distance_meters and **Distance:** when service returns no distanceMeters', async () => {
      mockReverse.mockResolvedValue(validPlace);
      const result = await runToolContract(openstreetmapReverseGeocode, {
        lat: 47.6205,
        lon: -122.3493,
      });
      const structured = result.structuredContent as { result: Record<string, unknown> };
      expect(Object.hasOwn(structured.result, 'distance_meters')).toBe(false);
      const text = contentText(result.content);
      expect(text).not.toContain('**Distance:**');
    });

    it('preserves distance_meters alongside extratags, namedetails, layer, and zoom', async () => {
      mockReverse.mockResolvedValue({
        ...validPlace,
        distanceMeters: 2313.26,
        extratags: { wikidata: 'Q5317' },
        namedetails: { name: 'Space Needle', 'name:ja': 'スペースニードル' },
      });
      const result = await runToolContract(openstreetmapReverseGeocode, {
        lat: 47.65,
        lon: -122.43,
        zoom: 14,
        layer: 'address,poi',
        extratags: true,
        namedetails: true,
      });
      expect(result.isError).not.toBe(true);
      const structured = result.structuredContent as {
        result: {
          distance_meters?: number;
          extratags?: Record<string, string>;
          namedetails?: Record<string, string>;
        };
        tagSelectionCaveat?: string;
      };
      expect(structured.result.distance_meters).toBe(2313.3);
      expect(structured.result.extratags).toEqual({ wikidata: 'Q5317' });
      expect(structured.result.namedetails).toEqual({
        name: 'Space Needle',
        'name:ja': 'スペースニードル',
      });
      expect(structured.tagSelectionCaveat).toBeDefined();
      const text = contentText(result.content);
      expect(text).toContain('**Distance:** 2313.3 m');
      expect(text).toContain('**Extra tags:**');
      expect(text).toContain('**Name details:**');
    });

    it('directs callers in the tool description to check distance_meters and notes ~11 m simplification', () => {
      expect(openstreetmapReverseGeocode.description).toContain('distance_meters');
      expect(openstreetmapReverseGeocode.description).toContain('~11 m');
    });
  });
});
