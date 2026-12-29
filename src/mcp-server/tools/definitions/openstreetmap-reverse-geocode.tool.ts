/**
 * @fileoverview Reverse geocoding tool — converts coordinates to nearest address or place.
 * @module mcp-server/tools/definitions/openstreetmap-reverse-geocode.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline as escapeMarkdownText } from '@cyanheads/mcp-ts-core/utils';
import { failNominatimRequest, nominatimErrors } from '@/services/nominatim/nominatim-error.js';
import { getNominatimService } from '@/services/nominatim/nominatim-service.js';
import { appendPlaceLines, nonEmptyStringMap } from './openstreetmap-format.js';
import {
  languageNotice,
  NOMINATIM_LAYER_MESSAGE,
  NOMINATIM_LAYER_PATTERN,
  NOMINATIM_LAYER_VALUES,
  nominatimAddressTypeEntry,
  nominatimAddressTypeOutput,
  nominatimLanguageInput,
} from './openstreetmap-nominatim-input.js';
import { TAG_SELECTION_CAVEAT, tagSelectionCaveatOnDetails } from './openstreetmap-tag-caveat.js';

const ATTRIBUTION = 'Data © OpenStreetMap contributors, ODbL 1.0';

/**
 * The `no_coverage` hint for the zoom and layer a call sent. Nominatim's reverse lookup at
 * a lower zoom searches a subset of what a higher zoom searches with the same layers, so the
 * only zoom change that can recover a miss is raising it to 18. Without the address layer
 * there is no containing-area or country fallback, so a miss says nothing about open water.
 */
function noCoverageHint(zoom: number, layer: string | undefined): string {
  const zoomClause =
    zoom < 18
      ? `Retry at zoom 18, which searches every level zoom ${zoom} does and finer ones; a lower zoom never finds a result where a higher one found none.`
      : 'Zoom 18 already searches every level, so no other zoom finds a result here.';
  const sentLayer = layer?.trim();
  const addressLayerOn =
    !sentLayer || sentLayer.split(',').some((name) => name.trim().toLowerCase() === 'address');
  const causeClause = addressLayerOn
    ? 'A point with no result at zoom 18 is open water or unmapped territory; verify the coordinates.'
    : `layer=${sentLayer} leaves out the address layer, which supplies the boundary and country containing the point; add address to layer or omit layer.`;
  return `${zoomClause} ${causeClause}`;
}

export const openstreetmapReverseGeocode = tool('openstreetmap_reverse_geocode', {
  title: 'Reverse geocode coordinates to an address',
  description:
    'Convert a latitude/longitude pair to the nearest address or named place via Nominatim. The result is the closest indexed OSM object at the requested zoom (18 building, 10 city), which in dense areas can be a neighbouring feature rather than the one containing the coordinate; check distance_meters (measured against geometry simplified to ~11 m) before treating the result as the address of the point. Proximity and layer pick it, never an OSM attribute tag, so find features by tag with openstreetmap_query_nearby, openstreetmap_query_bbox, or openstreetmap_query_raw.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  inputAliases: { latitude: 'lat', longitude: 'lon' },

  input: z.object({
    lat: z.number().min(-90).max(90).describe('Latitude in WGS84 decimal degrees.'),
    lon: z.number().min(-180).max(180).describe('Longitude in WGS84 decimal degrees.'),
    zoom: z
      .number()
      .int()
      .min(3)
      .max(18)
      .default(18)
      .describe(
        'Address detail level, roughly corresponding to map zoom. 18=building, 16=street, 14=neighbourhood, 12=town, 10=city, 8=county, 5=state, 3=country.',
      ),
    // The empty-string variant keeps a form client's untouched field acceptable: it
    // submits the whole schema shape, and the value is treated exactly as omitted.
    layer: z
      .union([
        z.literal(''),
        z
          .string()
          .regex(NOMINATIM_LAYER_PATTERN, { error: NOMINATIM_LAYER_MESSAGE })
          .describe('One documented layer name, or a comma-separated list of them, in any casing.'),
      ])
      .optional()
      .describe(
        `Restrict which OSM layer is matched: one of ${NOMINATIM_LAYER_VALUES}, or a comma-separated list of them, in any casing. Any other name is rejected here, not upstream; an empty value counts as omitted. Default: address,poi.`,
      ),
    extratags: z
      .boolean()
      .default(false)
      .describe(
        'Include extra OSM tags — contact/metadata (phone, website, opening_hours, wikidata) and physical attributes (surface, tracktype, sac_scale, ele, access). Omits alternate names/codes (use namedetails), address/primary tags (returned in their own fields), and keys Nominatim drops at import; use openstreetmap_query_raw for the full OSM tag set.',
      ),
    namedetails: z
      .boolean()
      .default(false)
      .describe(
        'Include alternate names, translations, and reference codes (alt_name, official_name, name:*, ref, iata, icao, ISO3166-2) that Nominatim separates from extratags. Can be large for major places (hundreds of translations).',
      ),
    language: nominatimLanguageInput,
  }),

  output: z.object({
    result: z
      .object({
        place_id: z.number().describe('Nominatim internal place ID.'),
        osm_type: z.enum(['node', 'way', 'relation']).optional().describe('OSM object type.'),
        osm_id: z
          .number()
          .optional()
          .describe(
            'OSM object ID. Combine with osm_type for openstreetmap_lookup_objects, or pass "R"/"W" + this id as within on openstreetmap_query_bbox to search inside this boundary. The same scope in openstreetmap_query_raw is rel(<osm_id>);map_to_area->.a; or way(<osm_id>);map_to_area->.a; then (area.a) on each statement (rel(<osm_id>);map_to_area selects nothing for relations without an Overpass area, e.g. unnamed multipolygons).',
          ),
        lat: z.number().describe('Latitude in WGS84 decimal degrees.'),
        lon: z.number().describe('Longitude in WGS84 decimal degrees.'),
        distance_meters: z
          .number()
          .optional()
          .describe(
            'Great-circle distance in meters from the requested coordinates to the nearest point of the matched object (geometry simplified to ~11 m), rounded to 0.1 m: 0 inside a Polygon or MultiPolygon (excluding interior holes), never 0 for a LineString unless the point lies on the line. Omitted when upstream geometry is absent or unmeasurable.',
          ),
        display_name: z.string().describe('Full human-readable address.'),
        name: z.string().optional().describe('Feature name when the object is named.'),
        category: z
          .string()
          .optional()
          .describe('OSM feature category (e.g. "amenity", "building").'),
        type: z.string().optional().describe('OSM feature type within category.'),
        addresstype: nominatimAddressTypeOutput,
        address: z
          .record(z.string(), z.string())
          .optional()
          .describe(
            'Structured address, keys varying by feature type: house_number, road, suburb, city, state, postcode, country, country_code.',
          ),
        boundingbox: z
          .tuple([z.number(), z.number(), z.number(), z.number()])
          .optional()
          .describe('Bounding box as [south, north, west, east] in WGS84 decimal degrees.'),
        extratags: z
          .record(z.string(), z.string())
          .optional()
          .describe(
            'Extra OSM tags Nominatim imported — contact/metadata (phone, website, opening_hours, wikidata) and physical attributes (surface, tracktype, sac_scale, ele, access). Present only when requested and non-empty; omits alternate names/codes (namedetails), address/primary tags (in their own fields), and unimported keys — use openstreetmap_query_raw for the full OSM tag set.',
          ),
        namedetails: z
          .record(z.string(), z.string())
          .optional()
          .describe(
            'Alternate names, translations, and reference codes (alt_name, official_name, name:*, ref, iata, icao, ISO3166-2). Present only when namedetails was requested and non-empty; omits address/primary tags, extratags, and unimported keys — use openstreetmap_query_raw for the full OSM tag set.',
          ),
      })
      .describe('The closest matching OSM object at the given coordinates.'),
    attribution: z.string().describe('Required data attribution.'),
  }),

  // Agent-facing context: on calls that requested extratags or namedetails, the disclosure
  // that tags decorate the matched object rather than selecting it and are only a subset of
  // its OSM tags. Reaches structuredContent and content[] alike.
  enrichment: {
    languageNotice,
    tagSelectionCaveat: tagSelectionCaveatOnDetails,
  },

  // #63: without a label the caveat rendered under its raw camelCase key. The label
  // text is identical on all three Nominatim tools, matching the field name and text
  // they already share (#52).
  enrichmentTrailer: {
    languageNotice: { label: 'Language Notice' },
    tagSelectionCaveat: { label: 'Tag Selection Caveat' },
  },

  errors: [
    {
      reason: 'no_coverage',
      code: JsonRpcErrorCode.NotFound,
      severity: 'notice',
      when: 'Nominatim reported no OSM data at the coordinates for the zoom and layers sent — open ocean, unmapped territory, or no object in the requested layers.',
      // #137: the throw site always passes a hint built from the zoom and layer sent; this
      // fallback holds at every zoom, so it names none but 18.
      recovery:
        'Verify the coordinates (latitude, longitude in WGS84 decimal degrees). A lower zoom never finds a result where a higher one found none; zoom 18 searches every level.',
    },
    ...nominatimErrors('reverse'),
  ],

  async handler(input, ctx) {
    const service = getNominatimService();
    const raw = await service
      .reverse(
        {
          lat: input.lat,
          lon: input.lon,
          zoom: input.zoom,
          extratags: input.extratags,
          namedetails: input.namedetails,
          ...(input.layer?.trim() ? { layer: input.layer } : {}),
          ...(input.language?.trim() ? { language: input.language } : {}),
        },
        ctx,
      )
      .catch((err: unknown) => failNominatimRequest(err, ctx.fail));

    // Nominatim returns HTTP 200 with {"error": "Unable to geocode"} for unmapped areas
    if ('error' in raw) {
      throw ctx.fail(
        'no_coverage',
        `No OSM data at coordinates (${input.lat}, ${input.lon}): ${raw.error}`,
        { recovery: { hint: noCoverageHint(input.zoom, input.layer) } },
      );
    }

    ctx.log.info('Reverse geocode result', { display_name: raw.display_name });

    // Only when tags or name details were asked for — the caveat qualifies those maps, so a
    // default call carrying neither has nothing for it to qualify.
    if (input.extratags || input.namedetails) {
      ctx.enrich({ tagSelectionCaveat: TAG_SELECTION_CAVEAT });
    }

    const extratags = nonEmptyStringMap(raw.extratags);
    const namedetails = input.namedetails ? nonEmptyStringMap(raw.namedetails) : undefined;
    const distanceMeters =
      raw.distanceMeters !== undefined && Number.isFinite(raw.distanceMeters)
        ? Math.round(raw.distanceMeters * 10) / 10 || 0
        : undefined;

    return {
      result: {
        place_id: raw.place_id,
        ...(raw.osm_type ? { osm_type: raw.osm_type } : {}),
        ...(raw.osm_id !== undefined ? { osm_id: raw.osm_id } : {}),
        lat: raw.lat,
        lon: raw.lon,
        ...(distanceMeters !== undefined ? { distance_meters: distanceMeters } : {}),
        display_name: raw.display_name,
        ...(raw.name ? { name: raw.name } : {}),
        ...(raw.category ? { category: raw.category } : {}),
        ...(raw.type ? { type: raw.type } : {}),
        ...nominatimAddressTypeEntry(raw.addresstype),
        ...(raw.address ? { address: raw.address } : {}),
        ...(raw.boundingbox ? { boundingbox: raw.boundingbox } : {}),
        ...(extratags ? { extratags } : {}),
        ...(namedetails ? { namedetails } : {}),
      },
      attribution: ATTRIBUTION,
    };
  },

  format: (result) => {
    const r = result.result;
    const lines: string[] = [];
    if (r.name)
      lines.push(
        `${/[\r\n]|(?:^|[ \t])#+$/.test(r.name) ? '' : '## '}${escapeMarkdownText(r.name)}`,
      );
    lines.push(`**Address:** ${escapeMarkdownText(r.display_name)}`);
    lines.push(`**Coordinates:** ${r.lat}, ${r.lon}`);
    if (r.distance_meters !== undefined) {
      lines.push(`**Distance:** ${r.distance_meters} m`);
    }
    lines.push(`**Place ID:** ${r.place_id}`);
    appendPlaceLines(lines, r);
    lines.push('');
    lines.push(`*${result.attribution}*`);
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
