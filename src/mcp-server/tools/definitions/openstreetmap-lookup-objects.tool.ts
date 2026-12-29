/**
 * @fileoverview OSM ID lookup tool — fetches address details for known OSM objects.
 * @module mcp-server/tools/definitions/openstreetmap-lookup-objects.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline as escapeMarkdownText, markdown } from '@cyanheads/mcp-ts-core/utils';
import { failNominatimRequest, nominatimErrors } from '@/services/nominatim/nominatim-error.js';
import { getNominatimService } from '@/services/nominatim/nominatim-service.js';
import { appendPlaceLines, nonEmptyStringMap } from './openstreetmap-format.js';
import {
  languageNotice,
  nominatimAddressTypeEntry,
  nominatimAddressTypeOutput,
  nominatimLanguageInput,
} from './openstreetmap-nominatim-input.js';
import {
  existenceCheckQuery,
  MAX_OSM_ID,
  OSM_REF_PATTERN,
  parseOsmRef,
} from './openstreetmap-osm-ids.js';
import { TAG_SELECTION_CAVEAT, tagSelectionCaveatOnDetails } from './openstreetmap-tag-caveat.js';

const ATTRIBUTION = 'Data © OpenStreetMap contributors, ODbL 1.0';

/** IDs per Nominatim /lookup request: "Up to 50 ids can be queried at the same time." */
const LOOKUP_BATCH_SIZE = 50;

export const openstreetmapLookupObjects = tool('openstreetmap_lookup_objects', {
  title: 'Look up address details for OSM objects by ID',
  description:
    'Fetch the Nominatim address record for known OSM objects by ID, 50 per call with any more returned under deferred_ids, each N (node), W (way), or R (relation) plus the id, e.g. "N240109189", or the object\'s openstreetmap.org path or URL. Use it for IDs already in hand from openstreetmap_query_nearby or openstreetmap_query_bbox; it returns only objects named in osm_ids and lists those with no Nominatim record under not_found (Nominatim skips unnamed and non-place objects, so such an ID may still exist). It cannot select by tag, so discover objects with those tools or openstreetmap_query_raw first.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },

  input: z.object({
    osm_ids: z
      // Advertised, not enforced: the handler tests the same pattern, so a malformed entry
      // fails the call as invalid_id_format, whose message names the accepted forms, rather
      // than as a schema rejection that can only echo the pattern back.
      .array(z.string().meta({ pattern: OSM_REF_PATTERN.source }))
      .min(1)
      .max(500)
      .describe(
        'OSM IDs to look up: N (node), W (way), or R (relation) plus the id ("N240109189"), the object path ("node/240109189"), or its openstreetmap.org URL. Always an array, including for a single ID: ["N240109189"], ["W50637691", "R146656"]. Up to 500 entries; duplicates are dropped and the first 50 unique IDs are looked up per call, the rest returned under deferred_ids to pass on the next call.',
      ),
    extratags: z
      .boolean()
      .default(false)
      .describe(
        "Include each object's extra OSM tags — contact/metadata (phone, website, opening_hours, wikidata) and physical attributes (surface, tracktype, sac_scale, ele, access). Omits alternate names/codes (use namedetails), address/primary tags (returned in their own fields), and keys Nominatim drops at import; use openstreetmap_query_raw for the full OSM tag set.",
      ),
    namedetails: z
      .boolean()
      .default(false)
      .describe(
        'Include alternate names, translations, and reference codes (alt_name, official_name, name:*, ref, iata, icao, ISO3166-2) that Nominatim separates from extratags. Can be large for major places (hundreds of translations).',
      ),
    geometry_tolerance_meters: z
      .number()
      .min(0)
      .optional()
      .describe(
        "Return each object's geometry as GeoJSON, simplified to this tolerance in meters: 10 keeps a city's area within about 0.1%, 100 suits a county or state, 0 is full detail. Applies to every ID in the batch; omit for no geometry. A detailed boundary can exceed 100 KB.",
      ),
    language: nominatimLanguageInput,
  }),

  output: z.object({
    results: z
      .array(
        z
          .object({
            place_id: z.number().describe('Nominatim internal place ID.'),
            osm_type: z.enum(['node', 'way', 'relation']).optional().describe('OSM object type.'),
            osm_id: z
              .number()
              .optional()
              .describe(
                'OSM object ID. Pass "R"/"W" + this id as within on openstreetmap_query_bbox to search inside this boundary. The same scope in openstreetmap_query_raw is rel(<osm_id>);map_to_area->.a; or way(<osm_id>);map_to_area->.a; then (area.a) on each statement (rel(<osm_id>);map_to_area selects nothing for relations without an Overpass area, e.g. unnamed multipolygons).',
              ),
            lat: z.number().describe('Latitude in WGS84 decimal degrees.'),
            lon: z.number().describe('Longitude in WGS84 decimal degrees.'),
            display_name: z.string().describe('Full human-readable address string.'),
            name: z.string().optional().describe('Feature name if applicable.'),
            category: z.string().optional().describe('OSM feature category.'),
            type: z.string().optional().describe('OSM feature type within category.'),
            addresstype: nominatimAddressTypeOutput,
            address: z
              .record(z.string(), z.string())
              .optional()
              .describe('Structured address breakdown. Keys vary by feature type.'),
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
            geometry: z
              .record(z.string(), z.unknown())
              .optional()
              .describe(
                'GeoJSON geometry object (Point, MultiPoint, LineString, MultiLineString, Polygon, MultiPolygon, or GeometryCollection) simplified to geometry_tolerance_meters. Present only when geometry_tolerance_meters was set and Nominatim returned a geometry object.',
              ),
          })
          .describe('Address details for a single OSM ID lookup result.'),
      )
      .describe('Address details for the requested OSM IDs that were found.'),
    not_found: z
      .array(z.string())
      .describe(
        'OSM IDs from the request with no Nominatim record, each listed once in canonical form (prefix uppercased, leading zeros dropped). The object does not exist, or it exists and Nominatim does not index it (unnamed or non-place features such as street lamps or building parts); notice gives the openstreetmap_query_raw query that tells the two apart.',
      ),
    deferred_ids: z
      .array(z.string())
      .optional()
      .describe(
        'Unique IDs past the first 50, not looked up on this call; pass them as osm_ids on the next call. Absent when every ID was looked up.',
      ),
    total: z.number().describe('Number of results returned.'),
    attribution: z
      .string()
      .describe('Required data attribution: Data © OpenStreetMap contributors, ODbL 1.0.'),
  }),

  // Agent-facing context: what a non-empty not_found means and how to check it, and, on
  // calls that requested extratags or namedetails, the disclosure that tags decorate the
  // looked-up objects rather than selecting them and are only a subset of their OSM tags.
  // Reaches structuredContent and content[] alike.
  enrichment: {
    languageNotice,
    notice: z
      .string()
      .optional()
      .describe(
        'Present when IDs were deferred or not_found is non-empty: the deferral first, then what not_found means and the openstreetmap_query_raw query and limit that return whichever of those IDs exist. Absent otherwise.',
      ),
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
      reason: 'invalid_id_format',
      code: JsonRpcErrorCode.ValidationError,
      severity: 'notice',
      when: 'An array element is not a single OSM ID in an accepted form, or names an id above 9223372036854775807.',
      recovery:
        'Each array element must be one OSM ID string: N (node), W (way), or R (relation) plus the id ("N12345", not "12345"), the object path ("node/12345"), or its openstreetmap.org URL — not a nested list of IDs in one element. No OSM id exceeds 9223372036854775807.',
    },
    ...nominatimErrors('lookup'),
  ],

  async handler(input, ctx) {
    /**
     * Every entry is parsed before anything is looked up, deferred ones included, so one bad
     * entry fails the whole call with nothing sent. An id past the 64-bit range is refused
     * here: Nominatim answers it with HTTP 500, which would read as a retryable outage.
     */
    const refs: string[] = [];
    for (const id of input.osm_ids) {
      const parsed = parseOsmRef(id, OSM_REF_PATTERN);
      if (parsed.kind === 'malformed') {
        throw ctx.fail(
          'invalid_id_format',
          `Invalid OSM ID format: "${id}". Send N, W, or R plus the id ("N12345"), the object path ("node/12345"), or its openstreetmap.org URL ("https://www.openstreetmap.org/node/12345").`,
          { id },
        );
      }
      if (parsed.kind === 'out_of_range') {
        throw ctx.fail(
          'invalid_id_format',
          `Invalid OSM ID: "${id}" names an id above ${MAX_OSM_ID}, the largest an OSM object can carry.`,
          { id },
        );
      }
      refs.push(parsed.ref);
    }

    /**
     * #82: canonical before dedupe, so " n1 ", "N01", and "node/1" all become the "N1"
     * Nominatim answers as, and share one lookup slot. A Set keeps first-seen order. #105: the
     * cap counts these unique IDs; past Nominatim's 50-ID batch the rest are handed back.
     */
    const unique = [...new Set(refs)];
    const ids = unique.slice(0, LOOKUP_BATCH_SIZE);
    const deferredIds = unique.slice(LOOKUP_BATCH_SIZE);

    const service = getNominatimService();
    const results = await service
      .lookup(
        {
          osm_ids: ids,
          extratags: input.extratags,
          namedetails: input.namedetails,
          ...(input.language?.trim() ? { language: input.language } : {}),
          ...(input.geometry_tolerance_meters !== undefined
            ? { geometryToleranceMeters: input.geometry_tolerance_meters }
            : {}),
        },
        ctx,
      )
      .catch((err: unknown) => failNominatimRequest(err, ctx.fail));

    const foundOsmIds = new Set(
      results.flatMap((r) =>
        r.osm_type && r.osm_id !== undefined
          ? [`${r.osm_type.charAt(0).toUpperCase()}${r.osm_id}`]
          : [],
      ),
    );

    const notFound = ids.filter((id) => !foundOsmIds.has(id));

    ctx.log.info('Lookup results', { found: results.length, notFound: notFound.length });

    /**
     * Nominatim indexes places and addresses, not every OSM object, so a missing record
     * does not mean a missing object. The existence check is handed over as an executable
     * query rather than run here: an Overpass call from a Nominatim tool would spend an
     * Overpass slot on every miss, whether or not the caller needs the answer.
     */
    const notice = [
      deferredIds.length > 0
        ? `Looked up the first ${LOOKUP_BATCH_SIZE} of ${unique.length} unique IDs; pass deferred_ids as osm_ids on the next call for the other ${deferredIds.length}.`
        : undefined,
      notFound.length > 0
        ? `not_found lists IDs with no Nominatim record: the object does not exist, or it exists and Nominatim does not index it (unnamed or non-place features such as street lamps or building parts). Check which exist with openstreetmap_query_raw, query ${existenceCheckQuery(notFound)} and limit ${notFound.length}; an ID missing from that result is not in the endpoint's OpenStreetMap data.`
        : undefined,
    ]
      .filter(Boolean)
      .join(' ');
    if (notice) ctx.enrich.notice(notice);

    // Only when tags or name details were asked for — the caveat qualifies those maps, so a
    // default call carrying neither has nothing for it to qualify.
    if (input.extratags || input.namedetails) {
      ctx.enrich({ tagSelectionCaveat: TAG_SELECTION_CAVEAT });
    }

    return {
      results: results.map((r) => {
        const extratags = nonEmptyStringMap(r.extratags);
        const namedetails = input.namedetails ? nonEmptyStringMap(r.namedetails) : undefined;
        const geometry =
          input.geometry_tolerance_meters !== undefined &&
          typeof r.geojson === 'object' &&
          r.geojson !== null &&
          !Array.isArray(r.geojson)
            ? r.geojson
            : undefined;
        return {
          place_id: r.place_id,
          ...(r.osm_type ? { osm_type: r.osm_type } : {}),
          ...(r.osm_id !== undefined ? { osm_id: r.osm_id } : {}),
          lat: r.lat,
          lon: r.lon,
          display_name: r.display_name,
          ...(r.name ? { name: r.name } : {}),
          ...(r.category ? { category: r.category } : {}),
          ...(r.type ? { type: r.type } : {}),
          ...nominatimAddressTypeEntry(r.addresstype),
          ...(r.address ? { address: r.address } : {}),
          ...(r.boundingbox ? { boundingbox: r.boundingbox } : {}),
          ...(extratags ? { extratags } : {}),
          ...(namedetails ? { namedetails } : {}),
          ...(geometry ? { geometry } : {}),
        };
      }),
      not_found: notFound,
      ...(deferredIds.length > 0 ? { deferred_ids: deferredIds } : {}),
      total: results.length,
      attribution: ATTRIBUTION,
    };
  },

  format: (result) => {
    const lines: string[] = [
      `**${result.total} result${result.total === 1 ? '' : 's'} found**`,
      '',
    ];
    for (const r of result.results) {
      if (r.name)
        lines.push(
          `${/[\r\n]|(?:^|[ \t])#+$/.test(r.name) ? '' : '## '}${escapeMarkdownText(r.name)}`,
        );
      lines.push(`**Address:** ${escapeMarkdownText(r.display_name)}`);
      lines.push(`**Coordinates:** ${r.lat}, ${r.lon}`);
      lines.push(`**Place ID:** ${r.place_id}`);
      appendPlaceLines(lines, r);
      if (r.geometry !== undefined) {
        lines.push(`**Geometry:** ${markdown().inlineCode(JSON.stringify(r.geometry)).build()}`);
      }
      lines.push('');
    }
    if (result.not_found.length > 0) {
      lines.push(`**Not found in Nominatim:** ${result.not_found.join(', ')}`);
      lines.push('');
    }
    if (result.deferred_ids) {
      lines.push(`**Deferred IDs:** ${result.deferred_ids.join(', ')}`);
      lines.push('');
    }
    lines.push(`*${result.attribution}*`);
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
