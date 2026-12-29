/**
 * @fileoverview The `within` boundary scope on openstreetmap_query_bbox — generated QL,
 * both response surfaces, scope exclusivity, and the unresolved-boundary notice (#71, #135), the
 * boundary `effectiveArea` names (#117), or its absence for a ref that reached none (#135), and
 * the exact-name hint's routes, picked by the boundary's printed bounds (#136, #143).
 * @module tests/tools/openstreetmap-within-scope.tool.test
 */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import {
  createFetchMock,
  createMockContext,
  getEnrichment,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openstreetmapLookupObjects } from '@/mcp-server/tools/definitions/openstreetmap-lookup-objects.tool.js';
import { openstreetmapQueryBbox } from '@/mcp-server/tools/definitions/openstreetmap-query-bbox.tool.js';
import { openstreetmapQueryRaw } from '@/mcp-server/tools/definitions/openstreetmap-query-raw.tool.js';
import { openstreetmapReverseGeocode } from '@/mcp-server/tools/definitions/openstreetmap-reverse-geocode.tool.js';
import { openstreetmapSearchPlaces } from '@/mcp-server/tools/definitions/openstreetmap-search-places.tool.js';
import { initOverpassService } from '@/services/overpass/overpass-service.js';
import { contentText as textOf } from '../helpers/content.js';
import { type WireError, wireError } from '../helpers/handler-error.js';
import { markdownText, quotedCodeSpans, quotedNotice } from '../helpers/markdown.js';
import { DICKS_FOLDED } from '../helpers/name-hint.js';

const ENDPOINT = 'https://overpass.example/api/interpreter';

vi.mock('@/config/server-config.js', () => ({
  getServerConfig: () => ({
    overpassBaseUrl: ENDPOINT,
    overpassMaxConcurrency: 2,
    nominatimUserAgent: 'openstreetmap-mcp-server/test',
  }),
}));

/**
 * Overpass answers a `within` query with an `out count;` sentinel ahead of the matches.
 * The sentinel and the node are captured from `overpass-api.de` (Overpass API 0.7.62.11) for
 * `rel(237385);map_to_area->.a;.a out count;(node["amenity"="university"](area.a);…)` —
 * the six universities inside the Seattle city relation, trimmed to two. The University of
 * Washington campus, relation 5268488, is as `out bb tags` printed it on overpass.nextgis.com
 * (Overpass API 0.7.62.9) on 2026-11-23, its tags trimmed to two.
 *
 * Fed through the service unchanged: the sentinel has to survive `parseOverpassBody` and
 * `normalizeElements` the way the endpoint sends it, not pre-stripped by a stub.
 */
const RESOLVED_RELATION_BODY = {
  version: 0.6,
  generator: 'Overpass API 0.7.62.11 87bfad18',
  osm3s: {
    timestamp_osm_base: '2026-09-16T20:43:48Z',
    timestamp_areas_base: '2026-09-16T05:04:09Z',
    copyright: 'The data included in this document is from www.openstreetmap.org.',
  },
  elements: [
    {
      type: 'count',
      id: 0,
      tags: { nodes: '0', ways: '0', relations: '0', areas: '1', total: '1' },
    },
    {
      type: 'node',
      id: 2312065990,
      lat: 47.6227393,
      lon: -122.3374244,
      tags: { amenity: 'university', name: 'Northeastern University - Seattle 401' },
    },
    {
      type: 'relation',
      id: 5268488,
      bounds: {
        minlat: 47.6477824,
        minlon: -122.3218076,
        maxlat: 47.6660717,
        maxlon: -122.2875884,
      },
      tags: { amenity: 'university', name: 'University of Washington' },
    },
  ],
};

/**
 * A ref that reached no area. Overpass answers HTTP 200 with no `remark` either way, so
 * `total: "0"` on the sentinel is the only thing separating this from a boundary that
 * resolved and matched nothing.
 */
const UNRESOLVED_BODY = {
  version: 0.6,
  osm3s: {
    timestamp_osm_base: '2026-09-16T20:43:48Z',
    timestamp_areas_base: '2026-09-14T22:47:02Z',
  },
  elements: [
    {
      type: 'count',
      id: 0,
      tags: { nodes: '0', ways: '0', relations: '0', areas: '0', total: '0' },
    },
  ],
};

/** A closed way resolves too, and counts under `ways` rather than `areas`. */
function resolvedWayBody(elements: unknown[]) {
  return {
    version: 0.6,
    osm3s: {
      timestamp_osm_base: '2026-09-16T20:52:55Z',
      timestamp_areas_base: '2026-09-16T05:04:09Z',
    },
    elements: [
      {
        type: 'count',
        id: 0,
        tags: { nodes: '0', ways: '1', relations: '0', areas: '0', total: '1' },
      },
      ...elements,
    ],
  };
}

/** The print that reads the boundary's own tags (#117), between the sentinel and the matches. */
const SCOPE_PRINT =
  '.a convert scope ::id=id(),name=t["name"],boundary=t["boundary"],admin_level=t["admin_level"];out;';

/** The crossing-feature suffix emitted when both ways and relations are searched (#160). */
const MIXED_CROSSING_TAIL = [
  'make area_crossing;',
  'out;',
  'rel.matched->.r;way.matched->.mw;way(r.r)->.rw;(.mw;.rw;)->.w;node(w.w)->.n;',
  '(.n; - node.n(area.a);)->.o;way.w(bn.o)->.ow;(way.mw(bn.o);rel.r(bw.ow););',
  'out ids;',
];

/**
 * A resolved boundary's sentinel and scope print, then `matches`. The scope elements below are
 * what `overpass-api.de` (Overpass API 0.7.62.11) printed for `rel(1453306)`, `way(13800188)`,
 * and `rel(237385)` on 2026-11-05: `convert` writes a tag the boundary lacks as `""`.
 */
function namedBoundaryBody(kind: 'relation' | 'way', scope: unknown, matches: unknown[] = []) {
  return {
    version: 0.6,
    osm3s: {
      timestamp_osm_base: '2026-11-05T08:09:06Z',
      timestamp_areas_base: '2026-11-05T01:38:07Z',
    },
    elements: [
      {
        type: 'count',
        id: 0,
        tags:
          kind === 'relation'
            ? { nodes: '0', ways: '0', relations: '0', areas: '1', total: '1' }
            : { nodes: '0', ways: '1', relations: '0', areas: '0', total: '1' },
      },
      scope,
      ...matches,
    ],
  };
}

const YELLOWSTONE_SCOPE = {
  type: 'scope',
  id: 3601453306,
  tags: { name: 'Yellowstone National Park', boundary: 'protected_area', admin_level: '' },
};
const VOLUNTEER_PARK_SCOPE = {
  type: 'scope',
  id: 13800188,
  tags: { name: 'Volunteer Park', boundary: '', admin_level: '' },
};
const SEATTLE_SCOPE = {
  type: 'scope',
  id: 3600237385,
  tags: { name: 'Seattle', boundary: 'administrative', admin_level: '8' },
};

/**
 * #143: the boundary element `out bb ids;` prints ahead of the sentinel when the chain holds an
 * exact name, as overpass.nextgis.com (Overpass API 0.7.62.9) printed it on 2026-11-23.
 */
const SEATTLE_BOUNDS_PRINT = {
  type: 'relation',
  id: 237385,
  bounds: { minlat: 47.4810022, minlon: -122.459696, maxlat: 47.7341503, maxlon: -122.224433 },
};
const WASHINGTON_BOUNDS_PRINT = {
  type: 'relation',
  id: 165479,
  bounds: { minlat: 45.5437331, minlon: -124.8360916, maxlat: 49.0024392, maxlon: -116.9159938 },
};
/** Taveuni's relation, its bounds wrapped across the antimeridian. */
const TAVEUNI_BOUNDS_PRINT = {
  type: 'relation',
  id: 3237101,
  bounds: { minlat: -17.0118282, minlon: 179.8870093, maxlat: -16.6857287, maxlon: -179.8259256 },
};

/** A response to the bounds-printing query: the bounds print, the sentinel, then `rest`. */
function boundedBody(print: unknown, total: '0' | '1', rest: unknown[] = []) {
  return {
    version: 0.6,
    osm3s: {
      timestamp_osm_base: '2026-11-23T21:12:03Z',
      timestamp_areas_base: '2026-11-22T08:23:45Z',
    },
    elements: [
      print,
      {
        type: 'count',
        id: 0,
        tags: { nodes: '0', ways: '0', relations: '0', areas: total, total },
      },
      ...rest,
    ],
  };
}

/** Seattle resolved and matched nothing. */
const SEATTLE_EMPTY_BODY = boundedBody(SEATTLE_BOUNDS_PRINT, '1', [SEATTLE_SCOPE]);

/**
 * The unresolved-boundary notice for `R999999999` over UNRESOLVED_BODY (#135): the causes, the
 * existence check alone on the middle line so it can be copied out whole, then how to read it.
 */
const R999999999_NOTICE =
  "Boundary R999999999 did not resolve to an Overpass area, so nothing can be inside it — the ref may name an id that does not exist, an unclosed way, or a relation Overpass does not index as an area (it builds relation areas only for multipolygon, boundary, or admin_level relations with name, or relations with postal_code/addr:postcode), or the serving endpoint's area data (as of 2026-09-14T22:47:02Z) may predate the boundary or not cover it. To check the ref, call openstreetmap_query_raw with limit 1 and this query:\n[out:json];(rel(id:999999999););out tags;\nAn empty result means the id is not in the endpoint's OpenStreetMap data; otherwise its tags show what it is. Or scope with the four corner fields instead.";

describe('openstreetmap_query_bbox within scope (#71)', () => {
  let http: ReturnType<typeof createFetchMock>;
  let body: unknown;

  beforeEach(() => {
    initOverpassService({} as AppConfig, {} as StorageService);
    body = RESOLVED_RELATION_BODY;
    http = createFetchMock([
      { method: 'POST', match: ENDPOINT, respond: () => Response.json(body) },
    ]);
    http.install();
  });

  afterEach(() => http.restore());

  async function sentQl(): Promise<string> {
    const request = http.calls[0]?.request;
    if (!request) throw new Error('no Overpass request was made');
    return new URLSearchParams(await request.text()).get('data') ?? '';
  }

  describe('generated QL', () => {
    it('maps a relation ref through map_to_area and emits the count sentinel and the scope print', async () => {
      await runToolContract(openstreetmapQueryBbox, {
        within: 'R237385',
        amenity: 'university',
      });
      expect(await sentQl()).toBe(
        [
          '[out:json][timeout:25][maxsize:268435456];',
          'rel(237385);map_to_area->.a;',
          '.a out count;',
          SCOPE_PRINT,
          '(',
          '  node["amenity"="university"](area.a);',
          '  way["amenity"="university"](area.a);',
          '  relation["amenity"="university"](area.a);',
          ')->.matched;',
          '(node.matched;way.matched;);',
          'out center tags;',
          'rel.matched;',
          'out bb tags;',
          ...MIXED_CROSSING_TAIL,
        ].join('\n'),
      );
    });

    it('maps a way ref through map_to_area with no id arithmetic', async () => {
      body = resolvedWayBody([]);
      await runToolContract(openstreetmapQueryBbox, {
        within: 'W13800188',
        tag_key: 'amenity',
      });
      const ql = await sentQl();
      expect(ql).toContain('way(13800188);map_to_area->.a;');
      // The 2400000000 offset was removed in Overpass 0.7.57 and resolves to no area.
      expect(ql).not.toContain('2413800188');
      expect(ql).not.toContain('area(');
    });

    it('accepts a lowercase ref and keeps the full AND filter chain under the area scope', async () => {
      await runToolContract(openstreetmapQueryBbox, {
        within: 'r237385',
        tag_key: 'amenity',
        tag_value: 'university',
        filters: [{ key: 'operator' }, { key: 'wheelchair', value: 'yes' }],
        element_types: ['node'],
        timeout_seconds: 40,
      });
      expect(await sentQl()).toBe(
        [
          '[out:json][timeout:40][maxsize:268435456];',
          'rel(237385);map_to_area->.a;',
          '.a out count;',
          SCOPE_PRINT,
          '(',
          '  node["amenity"="university"]["operator"]["wheelchair"="yes"](area.a);',
          ');',
          'out center tags;',
        ].join('\n'),
      );
    });

    /**
     * #143: an exact name, which can draw the name-search hint, also prints the boundary's bounds
     * ahead of the sentinel; every other chain sends the query as before.
     */
    it("prints the boundary's bounds ahead of the sentinel when the chain holds an exact name", async () => {
      body = SEATTLE_EMPTY_BODY;
      await runToolContract(openstreetmapQueryBbox, {
        within: 'R237385',
        amenity: 'fast_food',
        filters: [{ key: 'name:en', value: "Dick's Drive-In" }],
      });
      expect(await sentQl()).toBe(
        [
          '[out:json][timeout:25][maxsize:268435456];',
          'rel(237385);map_to_area->.a;',
          'out bb ids;',
          '.a out count;',
          SCOPE_PRINT,
          '(',
          '  node["amenity"="fast_food"]["name:en"="Dick\'s Drive-In"](area.a);',
          '  way["amenity"="fast_food"]["name:en"="Dick\'s Drive-In"](area.a);',
          '  relation["amenity"="fast_food"]["name:en"="Dick\'s Drive-In"](area.a);',
          ')->.matched;',
          '(node.matched;way.matched;);',
          'out center tags;',
          'rel.matched;',
          'out bb tags;',
          ...MIXED_CROSSING_TAIL,
        ].join('\n'),
      );
    });

    it.each([
      { label: 'key existence on name', input: { tag_key: 'name' } },
      {
        label: 'a list-item match on name',
        input: { tag_key: 'name', tag_value: 'X', tag_value_match: 'list_item' as const },
      },
      { label: 'an exact brand', input: { tag_key: 'brand', tag_value: "Dick's Drive-In" } },
      {
        label: 'a name value carrying a line break',
        input: { tag_key: 'name', tag_value: 'a\nb' },
      },
    ])('sends the query without the bounds print for $label', async ({ input }) => {
      await runToolContract(openstreetmapQueryBbox, { within: 'R237385', ...input });
      const ql = await sentQl();
      expect(ql.split('\n').slice(1, 4)).toEqual([
        'rel(237385);map_to_area->.a;',
        '.a out count;',
        SCOPE_PRINT,
      ]);
      expect(ql).not.toContain('out bb ids;');
    });

    it('keeps the four-corner path untouched', async () => {
      await runToolContract(openstreetmapQueryBbox, {
        south: 47.5,
        west: -122.5,
        north: 47.7,
        east: -122.2,
        amenity: 'university',
      });
      expect(await sentQl()).toBe(
        [
          '[out:json][timeout:25][maxsize:268435456];',
          '(',
          '  node["amenity"="university"](47.5,-122.5,47.7,-122.2);',
          '  way["amenity"="university"](47.5,-122.5,47.7,-122.2);',
          '  relation["amenity"="university"](47.5,-122.5,47.7,-122.2);',
          ')->.matched;',
          '(node.matched;way.matched;);',
          'out center tags;',
          'rel.matched;',
          'out bb tags;',
        ].join('\n'),
      );
    });
  });

  describe('resolved boundary, on both surfaces', () => {
    it('returns the matches without the sentinel and echoes effectiveArea', async () => {
      const result = await runToolContract(openstreetmapQueryBbox, {
        within: 'R237385',
        amenity: 'university',
      });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        elements: [
          { osm_type: 'node', osm_id: 2312065990 },
          { osm_type: 'relation', osm_id: 5268488 },
        ],
        totalFound: 2,
        truncated: false,
        effectiveTag: 'amenity=university',
        effectiveArea: 'R237385 → Overpass area 3600237385 (relation 237385)',
        areasTimestamp: '2026-09-16T05:04:09Z',
        data_timestamp: '2026-09-16T20:43:48Z',
      });
      // The count sentinel is not an OSM feature and must never reach the caller.
      const elements = (result.structuredContent as { elements: { osm_type: string }[] }).elements;
      expect(elements.map((el) => el.osm_type)).toEqual(['node', 'relation']);
      expect(result.structuredContent).not.toHaveProperty('notice');

      const text = textOf(result.content);
      expect(text).toContain('2 features returned');
      expect(markdownText(text)).toContain(
        'Scope: R237385 → Overpass area 3600237385 (relation 237385)',
      );
      expect(markdownText(text)).toContain('Areas Data As Of: 2026-09-16T05:04:09Z');
      expect(text).toContain('University of Washington');
      expect(text).not.toContain('count');
    });

    it('names the closed way rather than a computed area id for a W ref', async () => {
      body = resolvedWayBody([
        {
          type: 'node',
          id: 1726737152,
          lat: 47.6320134,
          lon: -122.3150608,
          tags: { amenity: 'toilets' },
        },
      ]);
      const result = await runToolContract(openstreetmapQueryBbox, {
        within: 'w13800188',
        amenity: 'toilets',
      });
      expect(result.structuredContent).toMatchObject({
        totalFound: 1,
        effectiveArea: 'W13800188 → Overpass area of closed way 13800188',
      });
      expect(markdownText(textOf(result.content))).toContain(
        'Scope: W13800188 → Overpass area of closed way 13800188',
      );
    });

    it('reports a resolved boundary that matched nothing with the ordinary empty notice', async () => {
      body = {
        version: 0.6,
        elements: [
          {
            type: 'count',
            id: 0,
            tags: { nodes: '0', ways: '0', relations: '0', areas: '1', total: '1' },
          },
        ],
      };
      const result = await runToolContract(openstreetmapQueryBbox, {
        within: 'R237385',
        tag_key: 'shop',
        tag_value: 'kiosk',
      });
      const notice = (result.structuredContent as { notice: string }).notice;
      expect(notice).toContain('No shop=kiosk features found inside R237385');
      expect(notice).not.toContain('did not resolve');
      expect(textOf(result.content)).toContain('No shop=kiosk features found inside R237385');
    });
  });

  /**
   * #117: a mistyped id or the wrong geocoding row resolves as readily as the intended
   * boundary, so `effectiveArea` names the boundary the ref reached, read off the `scope`
   * print in the same request.
   */
  describe('the boundary effectiveArea names (#117)', () => {
    const peak = {
      type: 'node',
      id: 358_249_473,
      lat: 44.6,
      lon: -110.7,
      tags: { natural: 'peak', name: 'Mount Washburn' },
    };

    it('names a relation-derived boundary on both surfaces and keeps the scope print out of the matches', async () => {
      body = namedBoundaryBody('relation', YELLOWSTONE_SCOPE, [peak]);
      const result = await runToolContract(openstreetmapQueryBbox, {
        within: 'R1453306',
        tag_key: 'natural',
        tag_value: 'peak',
      });
      const effectiveArea =
        'R1453306 Yellowstone National Park (boundary=protected_area) → Overpass area 3601453306 (relation 1453306)';
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        elements: [{ osm_type: 'node', osm_id: 358_249_473, name: 'Mount Washburn' }],
        totalFound: 1,
        truncated: false,
        effectiveArea,
      });
      expect((result.structuredContent as { elements: unknown[] }).elements).toHaveLength(1);
      expect(textOf(result.content)).toContain(`**Scope:** \`${effectiveArea}\``);
      expect(markdownText(textOf(result.content))).toContain(`Scope: ${effectiveArea}`);
    });

    it.each([
      {
        label: 'a way-derived boundary by name alone',
        within: 'W13800188',
        kind: 'way' as const,
        scope: VOLUNTEER_PARK_SCOPE,
        effectiveArea: 'W13800188 Volunteer Park → Overpass area of closed way 13800188',
      },
      {
        label: 'an administrative boundary with its admin_level',
        within: 'R237385',
        kind: 'relation' as const,
        scope: SEATTLE_SCOPE,
        effectiveArea:
          'R237385 Seattle (boundary=administrative, admin_level=8) → Overpass area 3600237385 (relation 237385)',
      },
      {
        label: 'a boundary tag with no name',
        within: 'R237385',
        kind: 'relation' as const,
        scope: {
          ...SEATTLE_SCOPE,
          tags: { name: '', boundary: 'administrative', admin_level: '' },
        },
        effectiveArea:
          'R237385 (boundary=administrative) → Overpass area 3600237385 (relation 237385)',
      },
      {
        label: 'a boundary carrying none of the three tags, exactly as before #117',
        within: 'R237385',
        kind: 'relation' as const,
        scope: { ...SEATTLE_SCOPE, tags: { name: '', boundary: '', admin_level: '' } },
        effectiveArea: 'R237385 → Overpass area 3600237385 (relation 237385)',
      },
    ])('names $label', async ({ within, kind, scope, effectiveArea }) => {
      body = namedBoundaryBody(kind, scope);
      const result = await runToolContract(openstreetmapQueryBbox, { within, amenity: 'bench' });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({ effectiveArea, totalFound: 0 });
      expect(markdownText(textOf(result.content))).toContain(`Scope: ${effectiveArea}`);
    });

    // #135: a ref that reached no area names no area id, which would read as a mapping made.
    it('keeps the unresolved-boundary notice and says no area was reached when the ref reached none', async () => {
      body = UNRESOLVED_BODY;
      const result = await runToolContract(openstreetmapQueryBbox, {
        within: 'R1',
        amenity: 'bench',
      });
      expect(result.structuredContent).toMatchObject({
        elements: [],
        totalFound: 0,
        effectiveArea: 'R1 → no Overpass area',
      });
      expect((result.structuredContent as { notice: string }).notice).toContain(
        'Boundary R1 did not resolve to an Overpass area',
      );
      expect(markdownText(textOf(result.content))).toContain('Scope: R1 → no Overpass area');
    });

    it('reports a named boundary that matched nothing as empty, not as a page past the end', async () => {
      body = namedBoundaryBody('relation', YELLOWSTONE_SCOPE);
      const result = await runToolContract(openstreetmapQueryBbox, {
        within: 'R1453306',
        amenity: 'bench',
      });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        elements: [],
        totalFound: 0,
        truncated: false,
        notice:
          'No amenity=bench features found inside R1453306. Try a different tag, or a boundary that encloses more.',
      });
    });

    it('pages the matches alone, never counting the scope print', async () => {
      const benches = Array.from({ length: 5 }, (_, i) => ({
        type: 'node',
        id: 900 + i,
        lat: 44.6,
        lon: -110.7 + i / 1000,
        tags: { amenity: 'bench' },
      }));
      body = namedBoundaryBody('relation', YELLOWSTONE_SCOPE, benches);
      const first = await runToolContract(openstreetmapQueryBbox, {
        within: 'R1453306',
        amenity: 'bench',
        limit: 2,
      });
      expect(first.structuredContent).toMatchObject({
        elements: [{ osm_id: 900 }, { osm_id: 901 }],
        totalFound: 5,
        truncated: true,
        nextOffset: 2,
      });

      const last = await runToolContract(openstreetmapQueryBbox, {
        within: 'R1453306',
        amenity: 'bench',
        limit: 2,
        offset: 4,
      });
      expect(last.structuredContent).toMatchObject({
        elements: [{ osm_id: 904 }],
        totalFound: 5,
        truncated: false,
      });
      expect(last.structuredContent).not.toHaveProperty('nextOffset');
    });

    /**
     * The name is upstream text. `effectiveArea` reaches `content[]` through the enrichment
     * trailer, which renders a string as a code literal — a code span on one line, a fence
     * across a line break — so Markdown in a boundary's name reads back as written, with no
     * escape added on either surface.
     */
    it('renders a name carrying Markdown inertly on content[] and raw on structuredContent', async () => {
      const name = '*Park* [x](https://example.test) `tick` <b>';
      body = namedBoundaryBody('relation', { ...YELLOWSTONE_SCOPE, tags: { name } });
      const result = await runToolContract(openstreetmapQueryBbox, {
        within: 'R1453306',
        amenity: 'bench',
      });
      const effectiveArea = `R1453306 ${name} → Overpass area 3601453306 (relation 1453306)`;
      expect(result.structuredContent).toMatchObject({ effectiveArea });
      const text = textOf(result.content);
      expect(text).toContain(`**Scope:** \`\`${effectiveArea}\`\``);
      expect(markdownText(text)).toContain(`Scope: ${effectiveArea}`);
    });

    it('renders a name carrying a line break as a fenced block on content[]', async () => {
      const name = 'Line one\nLine two';
      body = namedBoundaryBody('way', { ...VOLUNTEER_PARK_SCOPE, tags: { name } });
      const result = await runToolContract(openstreetmapQueryBbox, {
        within: 'W13800188',
        amenity: 'bench',
      });
      const effectiveArea = `W13800188 ${name} → Overpass area of closed way 13800188`;
      expect(result.structuredContent).toMatchObject({ effectiveArea });
      const text = textOf(result.content);
      expect(text).toContain(`**Scope:** \n\`\`\`\n${effectiveArea}\n\`\`\``);
      expect(markdownText(text)).toContain(effectiveArea);
    });
  });

  /**
   * #84: a resolved boundary that holds no `amenity=museum` names the key museums are
   * tagged under; an unresolved ref keeps its own notice, which sends the caller to the
   * ref rather than the tag.
   */
  describe('amenity-stray hint (#84)', () => {
    const HINT =
      'In OpenStreetMap this category is tagged tourism=museum, not amenity=museum; retry with tag_key "tourism" and tag_value "museum".';

    it('replaces the generic advice when the boundary resolved and nothing matched', async () => {
      body = {
        version: 0.6,
        elements: [
          {
            type: 'count',
            id: 0,
            tags: { nodes: '0', ways: '0', relations: '0', areas: '1', total: '1' },
          },
        ],
      };
      const result = await runToolContract(openstreetmapQueryBbox, {
        within: 'R237385',
        amenity: 'museum',
      });
      const notice = `No amenity=museum features found inside R237385. ${HINT}`;
      expect(result.structuredContent).toMatchObject({ elements: [], notice });
      expect(textOf(result.content)).toContain(`> ${notice}`);
    });

    // The unresolved-boundary notice carries no stray hint. Its existence-check route
    // moved to openstreetmap_query_raw under #82 (pinned in the block below).
    it('keeps the stray hint out of the unresolved-boundary notice', async () => {
      body = UNRESOLVED_BODY;
      const result = await runToolContract(openstreetmapQueryBbox, {
        within: 'R999999999',
        amenity: 'museum',
      });
      expect(result.structuredContent).toMatchObject({ notice: R999999999_NOTICE });
      expect(textOf(result.content)).not.toContain('In OpenStreetMap');
    });
  });

  /**
   * #124: the spelling hint follows the stray hint's placement — after the empty-page sentence
   * of a resolved boundary, never on the unresolved-boundary notice, which points at the ref.
   */
  describe('primary-key spelling hint (#124)', () => {
    const HINT =
      'OpenStreetMap writes primary feature keys and their values in lowercase with underscores, and tags match exactly; retry with amenity=hospital.';

    it('replaces the generic advice when the boundary resolved and nothing matched', async () => {
      body = {
        version: 0.6,
        elements: [
          {
            type: 'count',
            id: 0,
            tags: { nodes: '0', ways: '0', relations: '0', areas: '1', total: '1' },
          },
        ],
      };
      const result = await runToolContract(openstreetmapQueryBbox, {
        within: 'R237385',
        amenity: 'Hospital',
      });
      const notice = `No amenity=Hospital features found inside R237385. ${HINT}`;
      expect(result.structuredContent).toMatchObject({
        elements: [],
        effectiveTag: 'amenity=Hospital',
        notice,
      });
      expect(textOf(result.content)).toContain(`> ${notice}`);
      expect(await sentQl()).toContain('node["amenity"="Hospital"](area.a);');
    });

    it('keeps the hint out of the unresolved-boundary notice', async () => {
      body = UNRESOLVED_BODY;
      const result = await runToolContract(openstreetmapQueryBbox, {
        within: 'R999999999',
        amenity: 'Hospital',
      });
      expect(result.structuredContent).toMatchObject({ notice: R999999999_NOTICE });
      expect(textOf(result.content)).not.toContain('lowercase with underscores');
    });
  });

  /**
   * #136: an exact name that matched nothing inside a resolved boundary gets a name search to run.
   * #143: which one hangs on the index blocks the boundary's printed bounds cover — the raw query
   * scoped to its area at 12 or fewer, the search arguments over its bounds past that, nothing for
   * bounds across the antimeridian past that. Which bounds draw which route is the table in
   * openstreetmap-name-hint.test.ts; these prove the wiring, one case per branch. An unresolved
   * ref keeps its own notice, which points at the ref rather than the tag.
   */
  describe('exact-name hint (#136, #143, #154)', () => {
    const NAME = { tag_key: 'name', tag_value: "Dick's Drive-In" };

    it("prints both routes for Seattle's 12 blocks, byte for byte, with double-backticked raw route and 1 Overpass request (#154)", async () => {
      body = SEATTLE_EMPTY_BODY;
      const result = await runToolContract(openstreetmapQueryBbox, { within: 'R237385', ...NAME });
      const search =
        '{"query":"Dick\'s Drive-In","viewbox":{"west":-122.4597,"south":47.481,"east":-122.2244,"north":47.7342},"bounded":true}';
      const raw = `[out:json][timeout:25];rel(237385);map_to_area->.a;nwr["name"~"${DICKS_FOLDED}",i](area.a);out center tags;`;
      const notice = `No name=Dick's Drive-In features found inside R237385. Exact equality on name compares the whole value, case-sensitively. Search by name with openstreetmap_search_places and these arguments (its viewbox can include matches just outside the boundary), or match the value anywhere in name, in any case, with openstreetmap_query_raw and this query:\n${search}\n${raw}`;
      expect(result.structuredContent).toMatchObject({
        elements: [],
        totalFound: 0,
        truncated: false,
        notice,
      });
      const text = textOf(result.content);
      expect(quotedNotice(text)).toBe(notice);
      expect(quotedCodeSpans(text)).toEqual([search, raw]);
      expect(text).toContain(`\`${search}\``);
      expect(text).toContain(`\`\`${raw}\`\``);
      expect(http.calls).toHaveLength(1);
    });

    it('prints both routes for curly-apostrophe query inside Seattle with folded raw regex and unfolded search_places query (#154)', async () => {
      body = SEATTLE_EMPTY_BODY;
      const result = await runToolContract(openstreetmapQueryBbox, {
        within: 'R237385',
        tag_key: 'name',
        tag_value: 'Dick’s Drive-In',
      });
      const search =
        '{"query":"Dick’s Drive-In","viewbox":{"west":-122.4597,"south":47.481,"east":-122.2244,"north":47.7342},"bounded":true}';
      const raw = `[out:json][timeout:25];rel(237385);map_to_area->.a;nwr["name"~"${DICKS_FOLDED}",i](area.a);out center tags;`;
      const notice = `No name=Dick’s Drive-In features found inside R237385. Exact equality on name compares the whole value, case-sensitively. Search by name with openstreetmap_search_places and these arguments (its viewbox can include matches just outside the boundary), or match the value anywhere in name, in any case, with openstreetmap_query_raw and this query:\n${search}\n${raw}`;
      expect(result.structuredContent).toMatchObject({ elements: [], totalFound: 0, notice });
      const text = textOf(result.content);
      expect(quotedNotice(text)).toBe(notice);
      expect(quotedCodeSpans(text)).toEqual([search, raw]);
      expect(http.calls).toHaveLength(1);
    });

    it("prints the search arguments alone over Washington's bounds, with no raw query", async () => {
      body = boundedBody(WASHINGTON_BOUNDS_PRINT, '1', [
        {
          type: 'scope',
          id: 3600165479,
          tags: { name: 'Washington', boundary: 'administrative', admin_level: '4' },
        },
      ]);
      const result = await runToolContract(openstreetmapQueryBbox, {
        within: 'R165479',
        tag_key: 'name',
        tag_value: 'Qqzzxx Nowhere',
      });
      const search =
        '{"query":"Qqzzxx Nowhere","viewbox":{"west":-124.8361,"south":45.5437,"east":-116.9159,"north":49.0025},"bounded":true}';
      const notice = `No name=Qqzzxx Nowhere features found inside R165479. Exact equality on name compares the whole value, case-sensitively. Search by name with openstreetmap_search_places and these arguments:\n${search}`;
      expect(result.structuredContent).toMatchObject({
        elements: [],
        totalFound: 0,
        notice,
        effectiveArea:
          'R165479 Washington (boundary=administrative, admin_level=4) → Overpass area 3600165479 (relation 165479)',
      });
      const text = textOf(result.content);
      expect(quotedNotice(text)).toBe(notice);
      expect(quotedCodeSpans(text)).toEqual([search]);
      expect(text).not.toContain('openstreetmap_query_raw');
    });

    it("prints no name hint for Taveuni's 20 blocks across the antimeridian", async () => {
      body = boundedBody(TAVEUNI_BOUNDS_PRINT, '1');
      const result = await runToolContract(openstreetmapQueryBbox, {
        within: 'R3237101',
        tag_key: 'name',
        tag_value: 'Qqzzxx Nowhere',
      });
      const notice =
        'No name=Qqzzxx Nowhere features found inside R3237101. Try a different tag, or a boundary that encloses more.';
      expect(result.structuredContent).toMatchObject({ elements: [], totalFound: 0, notice });
      expect(quotedNotice(textOf(result.content))).toBe(notice);
    });

    /**
     * The bounds print is the boundary element itself, so it carries the boundary's own type and
     * id; it is told from the features by its place ahead of the sentinel, never by its id.
     */
    it('keeps the bounds print out of elements, totalFound, and paging, while the boundary matched as a feature counts', async () => {
      const seattle = {
        ...SEATTLE_BOUNDS_PRINT,
        tags: { boundary: 'administrative', name: 'Seattle' },
      };
      const kiosk = (id: number) => ({
        type: 'node',
        id,
        lat: 47.6,
        lon: -122.33,
        tags: { name: 'Seattle' },
      });
      body = boundedBody(SEATTLE_BOUNDS_PRINT, '1', [SEATTLE_SCOPE, kiosk(1), kiosk(2), seattle]);
      const first = await runToolContract(openstreetmapQueryBbox, {
        within: 'R237385',
        tag_key: 'name',
        tag_value: 'Seattle',
        limit: 2,
      });
      expect(first.structuredContent).toMatchObject({
        elements: [{ osm_id: 1 }, { osm_id: 2 }],
        totalFound: 3,
        truncated: true,
        nextOffset: 2,
      });
      expect(first.structuredContent).not.toHaveProperty('notice');

      const last = await runToolContract(openstreetmapQueryBbox, {
        within: 'R237385',
        tag_key: 'name',
        tag_value: 'Seattle',
        limit: 2,
        offset: 2,
      });
      expect(last.structuredContent).toMatchObject({
        elements: [{ osm_type: 'relation', osm_id: 237385, name: 'Seattle' }],
        totalFound: 3,
        truncated: false,
      });
      expect(textOf(last.content)).toContain('**OSM:** R237385');
    });

    it('keeps the hint out of the unresolved-boundary notice', async () => {
      body = UNRESOLVED_BODY;
      const result = await runToolContract(openstreetmapQueryBbox, {
        within: 'R999999999',
        ...NAME,
      });
      expect(result.structuredContent).toMatchObject({ notice: R999999999_NOTICE });
      expect(textOf(result.content)).not.toContain('Exact equality');
    });

    it('keeps the unresolved-boundary notice for a ref that printed bounds but mapped to no area', async () => {
      body = boundedBody({ ...SEATTLE_BOUNDS_PRINT, id: 999999999 }, '0');
      const result = await runToolContract(openstreetmapQueryBbox, {
        within: 'R999999999',
        ...NAME,
      });
      expect(result.structuredContent).toMatchObject({
        elements: [],
        totalFound: 0,
        effectiveArea: 'R999999999 → no Overpass area',
      });
      const notice = (result.structuredContent as { notice: string }).notice;
      expect(notice).toContain('Boundary R999999999 did not resolve to an Overpass area');
      expect(notice).not.toContain('Exact equality');
    });
  });

  describe('unresolved boundary', () => {
    it('returns an empty page naming the cause on both surfaces, not a bare zero', async () => {
      body = UNRESOLVED_BODY;
      const result = await runToolContract(openstreetmapQueryBbox, {
        within: 'R999999999',
        amenity: 'university',
      });
      expect(result.isError).not.toBe(true);
      const structured = result.structuredContent as { elements: unknown[]; notice: string };
      expect(structured.elements).toEqual([]);
      expect(result.structuredContent).toMatchObject({ totalFound: 0, truncated: false });
      const quoted = markdownText(textOf(result.content));
      for (const surface of [structured.notice, quoted]) {
        expect(surface).toContain('R999999999 did not resolve to an Overpass area');
        expect(surface).toContain('unclosed way');
        expect(surface).toContain(
          'a relation Overpass does not index as an area (it builds relation areas only for multipolygon, boundary, or admin_level relations with name, or relations with postal_code/addr:postcode)',
        );
        expect(surface).not.toContain('boundary or area-forming tag');
        // #135: an endpoint answers from its own area data, which can be older than the
        // boundary or confined to a regional extract.
        expect(surface).toContain(
          "the serving endpoint's area data (as of 2026-09-14T22:47:02Z) may predate the boundary or not cover it",
        );
        // #82: openstreetmap_lookup_objects answers from Nominatim, which does not index
        // the unclosed ways and tagless relations this notice names, so the existence
        // check runs on Overpass instead.
        expect(surface).toContain(
          'call openstreetmap_query_raw with limit 1 and this query:\n[out:json];(rel(id:999999999););out tags;\nAn empty result',
        );
        expect(surface).not.toContain('openstreetmap_lookup_objects');
      }
      expect(structured.notice).toBe(R999999999_NOTICE);
      expect(quoted).toContain(R999999999_NOTICE);
      // Distinct from the nothing-matched case, which blames the tag rather than the ref.
      expect(structured.notice).not.toContain('features found inside');
    });

    it('discloses Overpass relation-area rule for an unnamed forest multipolygon (R9634293) (#150)', async () => {
      body = UNRESOLVED_BODY;
      const result = await runToolContract(openstreetmapQueryBbox, {
        within: 'R9634293',
        amenity: 'cafe',
      });
      const notice = (result.structuredContent as { notice: string }).notice;
      expect(notice).toContain('Boundary R9634293 did not resolve to an Overpass area');
      expect(notice).toContain('postal_code/addr:postcode');
      expect(notice).toContain('relations with name');
      expect(notice).not.toContain('boundary or area-forming tag');
      expect(quotedNotice(textOf(result.content))).toBe(notice);
    });

    it('discloses map_to_area relation-area limits on query_raw and Nominatim osm_id descriptions (#150)', () => {
      expect(openstreetmapQueryRaw.description).toContain('rel(<id>);map_to_area selects nothing');
      expect(openstreetmapQueryRaw.description).toContain('unnamed multipolygons');
      const nominatimOsmIdDescs = [
        openstreetmapSearchPlaces.output.shape.results.element.shape.osm_id.description,
        openstreetmapReverseGeocode.output.shape.result.shape.osm_id.description,
        openstreetmapLookupObjects.output.shape.results.element.shape.osm_id.description,
      ];
      for (const desc of nominatimOsmIdDescs) {
        expect(desc).toContain('rel(<osm_id>);map_to_area selects nothing');
        expect(desc).toContain('unnamed multipolygons');
      }
    });

    it('still echoes the scope so the caller can see which ref failed', async () => {
      body = UNRESOLVED_BODY;
      const result = await runToolContract(openstreetmapQueryBbox, {
        within: 'W5000000',
        amenity: 'bench',
      });
      expect(result.structuredContent).toMatchObject({
        effectiveArea: 'W5000000 → no Overpass area',
        effectiveTag: 'amenity=bench',
      });
      expect(markdownText(textOf(result.content))).toContain('Scope: W5000000 → no Overpass area');
      expect((result.structuredContent as { notice: string }).notice.split('\n')).toEqual([
        expect.stringContaining('call openstreetmap_query_raw with limit 1 and this query:'),
        '[out:json];(way(id:5000000););out tags;',
        expect.stringContaining('An empty result means'),
      ]);
    });

    /**
     * #135: the issue's two refs — a relation id that does not exist, and 3rd Avenue in
     * Seattle, an open highway=secondary way. Neither names an area id or a closed way: no
     * area was reached, and that way is not closed.
     */
    it.each([
      ['R999999999999', 'rel(id:999999999999)'],
      ['W460425665', 'way(id:460425665)'],
    ])('reads %s → no Overpass area on both surfaces', async (within, check) => {
      body = UNRESOLVED_BODY;
      const result = await runToolContract(openstreetmapQueryBbox, { within, amenity: 'cafe' });
      const effectiveArea = `${within} → no Overpass area`;
      expect(result.structuredContent).toMatchObject({ effectiveArea, totalFound: 0 });
      const text = textOf(result.content);
      expect(text).toContain(`**Scope:** \`${effectiveArea}\``);
      expect(markdownText(text)).toContain(`Scope: ${effectiveArea}`);
      expect(text).not.toMatch(/Overpass area (?:\d|of closed way)/);
      expect((result.structuredContent as { notice: string }).notice.split('\n')[1]).toBe(
        `[out:json];(${check};);out tags;`,
      );
    });

    // Pins the freshness field the notice dates the area data from.
    it('reports areasTimestamp on an unresolved page whose endpoint gives it', async () => {
      body = UNRESOLVED_BODY;
      const result = await runToolContract(openstreetmapQueryBbox, {
        within: 'R999999999',
        amenity: 'cafe',
      });
      expect(result.structuredContent).toMatchObject({ areasTimestamp: '2026-09-14T22:47:02Z' });
      expect(markdownText(textOf(result.content))).toContain(
        'Areas Data As Of: 2026-09-14T22:47:02Z',
      );
    });

    it('omits areasTimestamp on an unresolved page whose endpoint reports none', async () => {
      body = { version: 0.6, elements: UNRESOLVED_BODY.elements };
      const result = await runToolContract(openstreetmapQueryBbox, {
        within: 'R999999999',
        amenity: 'cafe',
      });
      expect(result.structuredContent).not.toHaveProperty('areasTimestamp');
      expect(textOf(result.content)).not.toContain('Areas Data As Of');
    });

    // With no area timestamp on the page, the notice dates nothing it could point at.
    it('names the endpoint cause without a date when the endpoint reports no area timestamp', async () => {
      body = { version: 0.6, elements: UNRESOLVED_BODY.elements };
      const result = await runToolContract(openstreetmapQueryBbox, {
        within: 'R999999999',
        amenity: 'cafe',
      });
      const notice = (result.structuredContent as { notice: string }).notice;
      expect(notice).toBe(R999999999_NOTICE.replace(' (as of 2026-09-14T22:47:02Z)', ''));
      expect(notice).toContain(
        "or the serving endpoint's area data may predate the boundary or not cover it.",
      );
      expect(markdownText(textOf(result.content))).toContain(notice);
    });

    /**
     * The existence query stands on a line of its own, so `content[]` prints it as one code
     * span: a reader copying it gets the exact characters `structuredContent.notice` holds,
     * with no backslash added before its brackets.
     */
    it('prints the existence query in content[] as one code span equal to its notice line', async () => {
      body = UNRESOLVED_BODY;
      const result = await runToolContract(openstreetmapQueryBbox, {
        within: 'R999999999',
        amenity: 'cafe',
      });
      const query = (result.structuredContent as { notice: string }).notice.split('\n')[1];
      expect(query).toBe('[out:json];(rel(id:999999999););out tags;');
      const text = textOf(result.content);
      expect(text).toContain(query);
      expect(quotedCodeSpans(text)).toEqual([query]);
    });
  });

  describe('paging under the area scope', () => {
    const many = Array.from({ length: 5 }, (_, i) => ({
      type: 'node',
      id: 100 + i,
      lat: 47.6 + i / 1000,
      lon: -122.3,
      tags: { amenity: 'cafe' },
    }));

    it('truncates at the limit and offers nextOffset', async () => {
      body = resolvedWayBody(many);
      const result = await runToolContract(openstreetmapQueryBbox, {
        within: 'W13800188',
        amenity: 'cafe',
        limit: 2,
      });
      expect(result.structuredContent).toMatchObject({
        totalFound: 5,
        truncated: true,
        nextOffset: 2,
      });
      expect((result.structuredContent as { elements: unknown[] }).elements).toHaveLength(2);
    });

    it('reports an offset past the end against the boundary, not a bounding box', async () => {
      body = resolvedWayBody(many);
      const result = await runToolContract(openstreetmapQueryBbox, {
        within: 'W13800188',
        amenity: 'cafe',
        limit: 2,
        offset: 40,
      });
      const notice = (result.structuredContent as { notice: string }).notice;
      expect(notice).toContain('Offset 40 is past the end of the result set');
      expect(notice).toContain('inside W13800188');
      expect(notice).not.toContain('bounding box');
      expect(notice).toContain('Retry with offset 3 for the last page');
    });
  });

  describe('scope exclusivity', () => {
    function failWith(
      input: Parameters<typeof runToolContract<typeof openstreetmapQueryBbox>>[1],
    ): Promise<WireError> {
      return wireError(openstreetmapQueryBbox, input);
    }

    it('rejects within alongside a corner field before touching Overpass', async () => {
      const error = await failWith({ within: 'R237385', south: 47.5, amenity: 'cafe' });
      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.data.reason).toBe('invalid_scope');
      expect(error.data.recovery?.hint).toContain('within');
      expect(http.calls).toHaveLength(0);
    });

    it('rejects a call carrying neither scope', async () => {
      const error = await failWith({ amenity: 'cafe' });
      expect(error.data.reason).toBe('invalid_scope');
      expect(http.calls).toHaveLength(0);
    });

    it('rejects a partial corner set rather than guessing the missing bounds', async () => {
      const error = await failWith({ south: 47.5, north: 47.7, amenity: 'cafe' });
      expect(error.data.reason).toBe('invalid_scope');
      expect(error.message).toContain('east');
      expect(http.calls).toHaveLength(0);
    });

    it('keeps the inverted-latitude guard on the four-corner path', async () => {
      const error = await failWith({
        south: 47.7,
        west: -122.5,
        north: 47.5,
        east: -122.2,
        amenity: 'cafe',
      });
      expect(error.data.reason).toBe('invalid_bbox');
      expect(http.calls).toHaveLength(0);
    });
  });

  describe('advertised ref pattern', () => {
    it.each([
      'N1',
      'N240109189',
      'node/240109189',
      'https://www.openstreetmap.org/node/240109189',
      'R',
      'W',
      '12',
      'R 237385',
      'R237385x',
      'Q237385',
      '   ',
    ])('rejects %j at the schema, before the handler runs', (within) => {
      expect(() => openstreetmapQueryBbox.input.parse({ within, amenity: 'cafe' })).toThrow();
    });

    // #126: '' is a form client's untouched field, accepted here and read as no ref.
    it.each([
      'R237385',
      'W13800188',
      'r237385',
      'w13800188',
      ' R237385 ',
      'relation/237385',
      'https://www.openstreetmap.org/way/13800188',
      '',
    ])('accepts %j', (within) => {
      expect(() => openstreetmapQueryBbox.input.parse({ within, amenity: 'cafe' })).not.toThrow();
    });
  });

  /**
   * #126: the object path and the openstreetmap.org URL name exactly one way or relation, so
   * `within` reduces each to the canonical ref before building the query. Which forms parse is
   * `parseOsmRef`'s table (openstreetmap-osm-ids.test.ts); these cases pin the wiring.
   */
  describe('ref forms (#126)', () => {
    const SEATTLE_QL = [
      '[out:json][timeout:25][maxsize:268435456];',
      'rel(237385);map_to_area->.a;',
      '.a out count;',
      SCOPE_PRINT,
      '(',
      '  node["amenity"="university"](area.a);',
      '  way["amenity"="university"](area.a);',
      '  relation["amenity"="university"](area.a);',
      ')->.matched;',
      '(node.matched;way.matched;);',
      'out center tags;',
      'rel.matched;',
      'out bb tags;',
      ...MIXED_CROSSING_TAIL,
    ].join('\n');

    it.each([
      'https://www.openstreetmap.org/relation/237385',
      'osm.org/relation/237385#map=11/47.61/-122.33',
      'relation/237385',
      ' r0237385 ',
    ])('builds the R237385 query from %j and reports the canonical ref', async (within) => {
      const result = await runToolContract(openstreetmapQueryBbox, {
        within,
        amenity: 'university',
      });
      expect(await sentQl()).toBe(SEATTLE_QL);
      const effectiveArea = 'R237385 → Overpass area 3600237385 (relation 237385)';
      expect(result.structuredContent).toMatchObject({ effectiveArea, totalFound: 2 });
      expect(markdownText(textOf(result.content))).toContain(`Scope: ${effectiveArea}`);
    });

    it('names the canonical ref when a URL is sent beside a corner field', async () => {
      const error = await wireError(openstreetmapQueryBbox, {
        within: 'https://www.openstreetmap.org/way/13800188',
        north: 47.7,
        amenity: 'cafe',
      });
      expect(error.data.reason).toBe('invalid_scope');
      expect(error.message).toBe(
        'within (W13800188) cannot be combined with the corner field north.',
      );
      expect(http.calls).toHaveLength(0);
    });

    it.each(['N240109189', 'node/240109189', 'https://www.openstreetmap.org/node/240109189'])(
      'rejects the node %j at the schema with the accepted forms, not the pattern',
      async (within) => {
        const error = await wireError(openstreetmapQueryBbox, { within, amenity: 'cafe' });
        const forms =
          'within: Expected one way or relation ref: R or W plus the id ("R237385"), the object path ("relation/237385"), or its openstreetmap.org URL. A node is never an area.';
        expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
        expect(error.data.reason).toBe('invalid_arguments');
        expect(error.data.recovery?.hint).toBe(forms);
        expect(error.message).not.toContain('must match pattern');
        expect(error.text).toContain(forms);
        expect(http.calls).toHaveLength(0);
      },
    );
  });

  /**
   * An id past 2^63 − 1 names no OSM object, and the Overpass query built from it carried a
   * rounded or exponent-notation id. It fails before any query as invalid_scope.
   */
  describe('ids past the 64-bit range', () => {
    it.each(['R9223372036854775808', 'https://www.openstreetmap.org/way/99999999999999999999'])(
      'fails %j as invalid_scope before any Overpass query',
      async (within) => {
        const error = await wireError(openstreetmapQueryBbox, { within, amenity: 'cafe' });
        expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
        expect(error.data.reason).toBe('invalid_scope');
        expect(error.message).toBe(
          `within (${within}) names an id above 9223372036854775807, the largest an OSM object can carry.`,
        );
        expect(error.text).toContain('(reason invalid_scope');
        expect(http.calls).toHaveLength(0);
      },
    );

    it('still queries the largest id itself', async () => {
      body = UNRESOLVED_BODY;
      await runToolContract(openstreetmapQueryBbox, {
        within: 'R9223372036854775807',
        amenity: 'cafe',
      });
      expect(http.calls).toHaveLength(1);
    });

    /**
     * Past 2^53 a JS number rounds: 9223372036854775807 would print as 9223372036854776000.
     * A resolved boundary carries the id into `effectiveArea`; an unresolved one names no area
     * (#135), so the digits are read there off the existence query instead.
     */
    const UNTAGGED = { name: '', boundary: '', admin_level: '' };
    it.each([
      [
        'R9223372036854775807',
        'rel(9223372036854775807)',
        namedBoundaryBody('relation', { ...SEATTLE_SCOPE, tags: UNTAGGED }),
        'Overpass area 9223372040454775807 (relation 9223372036854775807)',
      ],
      [
        'W9007199254740993',
        'way(9007199254740993)',
        namedBoundaryBody('way', { ...VOLUNTEER_PARK_SCOPE, tags: UNTAGGED }),
        'Overpass area of closed way 9007199254740993',
      ],
    ])('queries and echoes every digit of %j', async (within, statement, resolvedBody, area) => {
      body = resolvedBody;
      const result = await runToolContract(openstreetmapQueryBbox, { within, amenity: 'cafe' });
      expect(await sentQl()).toContain(`${statement};map_to_area->.a;`);
      expect(result.structuredContent).toMatchObject({ effectiveArea: `${within} → ${area}` });
      expect(markdownText(textOf(result.content))).toContain(`Scope: ${within} → ${area}`);
    });

    it.each([
      ['R9223372036854775807', 'rel(id:9223372036854775807)'],
      ['W9007199254740993', 'way(id:9007199254740993)'],
    ])('prints every digit of %j in the unresolved notice', async (within, check) => {
      body = UNRESOLVED_BODY;
      const result = await runToolContract(openstreetmapQueryBbox, { within, amenity: 'cafe' });
      expect(result.structuredContent).toMatchObject({
        effectiveArea: `${within} → no Overpass area`,
      });
      expect((result.structuredContent as { notice: string }).notice.split('\n')[1]).toBe(
        `[out:json];(${check};);out tags;`,
      );
    });
  });

  /**
   * #129: no OSM object carries id 0, and Overpass answers the query built from one with an
   * HTTP 400. Every form that reduces to R0 or W0 fails before any query as invalid_scope.
   */
  describe('id 0 (#129)', () => {
    it.each(['R0', 'w000', 'relation/0', 'https://www.openstreetmap.org/way/0', ' r00 '])(
      'fails %j as invalid_scope before any Overpass query',
      async (within) => {
        const error = await wireError(openstreetmapQueryBbox, { within, amenity: 'library' });
        const message = `within (${within.trim()}) names id 0, but OSM ids start at 1.`;
        expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
        expect(error.data.reason).toBe('invalid_scope');
        expect(error.message).toBe(message);
        expect(error.data.recovery?.hint).toContain('OSM ids run from 1 to 9223372036854775807.');
        expect(markdownText(error.text)).toContain(message);
        expect(http.calls).toHaveLength(0);
      },
    );

    it('still queries id 1', async () => {
      body = UNRESOLVED_BODY;
      await runToolContract(openstreetmapQueryBbox, { within: 'W01', amenity: 'library' });
      expect(await sentQl()).toContain('way(1);map_to_area->.a;');
    });
  });

  /**
   * A form client submits the whole schema shape, so an untouched within arrives as "" beside
   * the four corners it did fill in — the case `layer` and `exclude_place_ids` already accept.
   */
  describe('an empty within', () => {
    const box = { south: 47.5, west: -122.5, north: 47.7, east: -122.2 };

    it('reads as no ref beside the four corners and queries the box', async () => {
      body = {
        version: 0.6,
        elements: [{ type: 'node', id: 7, lat: 47.6, lon: -122.3, tags: { amenity: 'cafe' } }],
      };
      const result = await runToolContract(openstreetmapQueryBbox, {
        within: '',
        ...box,
        amenity: 'cafe',
      });
      expect(result.isError).not.toBe(true);
      const ql = await sentQl();
      expect(ql).toContain('node["amenity"="cafe"](47.5,-122.5,47.7,-122.2);');
      expect(ql).not.toContain('map_to_area');
      expect(result.structuredContent).toMatchObject({ totalFound: 1 });
      expect(result.structuredContent).not.toHaveProperty('effectiveArea');
    });

    it('still fails as invalid_scope with no corners, before any query', async () => {
      const error = await wireError(openstreetmapQueryBbox, { within: '', amenity: 'cafe' });
      expect(error.data.reason).toBe('invalid_scope');
      expect(error.message).toContain('No scope given.');
      expect(http.calls).toHaveLength(0);
    });
  });

  describe('enrichment on the four-corner path', () => {
    it('omits effectiveArea and areasTimestamp when no boundary was used', async () => {
      body = {
        version: 0.6,
        osm3s: {
          timestamp_osm_base: '2026-09-16T20:43:48Z',
          timestamp_areas_base: '2026-09-16T05:04:09Z',
        },
        elements: [{ type: 'node', id: 7, lat: 47.6, lon: -122.3, tags: { amenity: 'cafe' } }],
      };
      const ctx = createMockContext({ errors: openstreetmapQueryBbox.errors });
      await openstreetmapQueryBbox.handler(
        openstreetmapQueryBbox.input.parse({
          south: 47.5,
          west: -122.5,
          north: 47.7,
          east: -122.2,
          amenity: 'cafe',
        }),
        ctx,
      );
      const enrichment = getEnrichment(ctx) as Record<string, unknown>;
      expect(enrichment.effectiveArea).toBeUndefined();
      expect(enrichment.areasTimestamp).toBeUndefined();
    });
  });

  /**
   * #160: `within` matches any way or relation overlapping the boundary, even on a sliver.
   * Crossing ways and relations carry `extends_outside: true` on both surfaces while staying in
   * results; `notice` appends the whole-set crossing count when non-zero; nodes, contained
   * features, and four-corner bbox queries omit `extends_outside`.
   */
  describe('crossing features marked extends_outside (#160)', () => {
    const KING_COUNTY_SCOPE = {
      type: 'scope',
      id: 3601153346,
      tags: { name: 'King County', boundary: 'administrative', admin_level: '6' },
    };
    const KING_COUNTY_CITIES_BODY = {
      version: 0.6,
      osm3s: {
        timestamp_osm_base: '2026-12-20T10:00:00Z',
        timestamp_areas_base: '2026-12-20T05:00:00Z',
      },
      elements: [
        {
          type: 'count',
          id: 0,
          tags: { nodes: '0', ways: '0', relations: '0', areas: '1', total: '1' },
        },
        KING_COUNTY_SCOPE,
        {
          type: 'relation',
          id: 237385,
          bounds: { minlat: 47.48, minlon: -122.46, maxlat: 47.73, maxlon: -122.22 },
          tags: {
            name: 'Seattle',
            boundary: 'administrative',
            admin_level: '8',
            population: '737015',
          },
        },
        {
          type: 'relation',
          id: 237360,
          bounds: { minlat: 47.24, minlon: -122.28, maxlat: 47.36, maxlon: -122.14 },
          tags: {
            name: 'Auburn',
            boundary: 'administrative',
            admin_level: '8',
            population: '87256',
          },
        },
        {
          type: 'relation',
          id: 237388,
          bounds: { minlat: 47.77, minlon: -122.29, maxlat: 47.8, maxlon: -122.25 },
          tags: { name: 'Brier', boundary: 'administrative', admin_level: '8', population: '6560' },
        },
        { type: 'area_crossing', id: 1 },
        { type: 'relation', id: 237360 },
        { type: 'relation', id: 237388 },
      ],
    };

    it('flags crossing relations on both surfaces, excludes trailing ids from totalFound, and appends crossing count to notice', async () => {
      body = KING_COUNTY_CITIES_BODY;
      const result = await runToolContract(openstreetmapQueryBbox, {
        within: 'R1153346',
        tag_key: 'boundary',
        tag_value: 'administrative',
        filters: [{ key: 'admin_level', value: '8' }],
        element_types: ['relation'],
        limit: 100,
      });

      expect(result.isError).not.toBe(true);
      expect(http.calls).toHaveLength(1);
      const structured = result.structuredContent as {
        elements: Array<{ osm_id: number; name?: string; extends_outside?: boolean }>;
        totalFound: number;
        notice?: string;
      };
      expect(structured.totalFound).toBe(3);
      expect(structured.elements).toHaveLength(3);
      expect(structured.elements[0]).not.toHaveProperty('extends_outside');
      expect(structured.elements[1]).toMatchObject({ osm_id: 237360, extends_outside: true });
      expect(structured.elements[2]).toMatchObject({ osm_id: 237388, extends_outside: true });
      expect(structured.notice).toContain('2 matched features extend outside R1153346');
      expect(structured.notice).toContain('extends_outside: true');

      const text = textOf(result.content);
      expect(text).toContain(
        '## Seattle\n**OSM:** R237385\n**Coordinates:** 47.605, -122.34\n**Tags:',
      );
      expect(text).toContain(
        '## Auburn\n**OSM:** R237360\n**Coordinates:** 47.3, -122.21\n**Extends outside:** yes',
      );
      expect(text).toContain(
        '## Brier\n**OSM:** R237388\n**Coordinates:** 47.785, -122.27\n**Extends outside:** yes',
      );
      expect(markdownText(text)).toContain('2 matched features extend outside R1153346');
    });

    it('omits extends_outside and crossing notice when every match is contained (including W closed-way self-matches)', async () => {
      body = {
        ...namedBoundaryBody('way', VOLUNTEER_PARK_SCOPE, [
          {
            type: 'way',
            id: 13800188,
            center: { lat: 47.63, lon: -122.315 },
            tags: { leisure: 'park', name: 'Volunteer Park' },
          },
          { type: 'area_crossing', id: 1 },
        ]),
      };
      const result = await runToolContract(openstreetmapQueryBbox, {
        within: 'W13800188',
        tag_key: 'leisure',
        tag_value: 'park',
        element_types: ['way'],
      });
      const structured = result.structuredContent as {
        elements: Array<Record<string, unknown>>;
        totalFound: number;
        notice?: string;
      };
      expect(structured.totalFound).toBe(1);
      expect(structured.elements[0]).not.toHaveProperty('extends_outside');
      expect(structured.notice).toBeUndefined();
      expect(textOf(result.content)).not.toContain('Extends outside');
    });

    it('preserves extends_outside and whole-set crossing count across sort_by, paging, tag_keys, and cache hits', async () => {
      body = KING_COUNTY_CITIES_BODY;
      const ctx = createMockContext({ tenantId: 'test', errors: openstreetmapQueryBbox.errors });

      // Page 1 holds only Seattle (highest population, contained); whole-set crossing count is still 2.
      const page1 = await openstreetmapQueryBbox.handler(
        openstreetmapQueryBbox.input.parse({
          within: 'R1153346',
          tag_key: 'boundary',
          tag_value: 'administrative',
          filters: [{ key: 'admin_level', value: '8' }],
          element_types: ['relation'],
          sort_by: { key: 'population', order: 'desc' },
          tag_keys: ['name'],
          limit: 1,
          offset: 0,
        }),
        ctx,
      );
      expect(page1.elements).toHaveLength(1);
      expect(page1.elements[0]?.name).toBe('Seattle');
      expect(page1.elements[0]).not.toHaveProperty('extends_outside');
      expect(getEnrichment(ctx).notice).toContain('2 matched features extend outside R1153346');

      // Page 2 comes from cache (still 1 HTTP call!) and carries extends_outside: true on Auburn.
      const ctx2 = createMockContext({
        tenantId: 'test',
        errors: openstreetmapQueryBbox.errors,
      });
      Object.assign(ctx2, { state: ctx.state });
      const page2 = await openstreetmapQueryBbox.handler(
        openstreetmapQueryBbox.input.parse({
          within: 'R1153346',
          tag_key: 'boundary',
          tag_value: 'administrative',
          filters: [{ key: 'admin_level', value: '8' }],
          element_types: ['relation'],
          sort_by: { key: 'population', order: 'desc' },
          tag_keys: ['name'],
          limit: 1,
          offset: 1,
        }),
        ctx2,
      );
      expect(http.calls).toHaveLength(1);
      expect(page2.elements[0]).toMatchObject({
        osm_id: 237360,
        name: 'Auburn',
        extends_outside: true,
        tags: { name: 'Auburn' },
      });
      expect(getEnrichment(ctx2).notice).toContain('2 matched features extend outside R1153346');
    });

    it('composes crossing notice with tag hints and past-the-end paging notices (including singular count)', async () => {
      body = {
        ...namedBoundaryBody('relation', KING_COUNTY_SCOPE, [
          {
            type: 'way',
            id: 500,
            center: { lat: 47.7, lon: -122.2 },
            tags: { amenity: 'museum', name: 'Edge Museum' },
          },
          { type: 'area_crossing', id: 1 },
          { type: 'way', id: 500 },
        ]),
      };

      const withTagHint = await runToolContract(openstreetmapQueryBbox, {
        within: 'R1153346',
        amenity: 'museum',
        element_types: ['way'],
      });
      const tagNotice = (withTagHint.structuredContent as { notice?: string }).notice ?? '';
      expect(tagNotice).toContain('tourism=museum');
      expect(tagNotice).toContain('1 matched feature extends outside R1153346');

      const pastEnd = await runToolContract(openstreetmapQueryBbox, {
        within: 'R1153346',
        amenity: 'museum',
        element_types: ['way'],
        offset: 5,
      });
      const pastNotice = (pastEnd.structuredContent as { notice?: string }).notice ?? '';
      expect(pastNotice).toContain('Offset 5 is past the end');
      expect(pastNotice).toContain('tourism=museum');
      expect(pastNotice).toContain('1 matched feature extends outside R1153346');
    });

    it('combines within (#160) with include_edit_info: true (#166), stripping extras and preserving both surfaces', async () => {
      body = {
        version: 0.6,
        osm3s: {
          timestamp_osm_base: '2026-12-20T10:00:00Z',
          timestamp_areas_base: '2026-12-20T05:00:00Z',
        },
        elements: [
          {
            type: 'count',
            id: 0,
            tags: { nodes: '0', ways: '0', relations: '0', areas: '1', total: '1' },
          },
          KING_COUNTY_SCOPE,
          {
            type: 'relation',
            id: 237360,
            bounds: { minlat: 47.24, minlon: -122.28, maxlat: 47.36, maxlon: -122.14 },
            timestamp: '2024-05-10T12:34:56Z',
            version: 18,
            changeset: 151000001,
            user: 'secret_mapper',
            uid: 4242,
            members: [{ type: 'way', ref: 1, role: 'outer' }],
            tags: { name: 'Auburn', boundary: 'administrative', admin_level: '8' },
          },
          { type: 'area_crossing', id: 1 },
          { type: 'relation', id: 237360 },
        ],
      };

      const result = await runToolContract(openstreetmapQueryBbox, {
        within: 'R1153346',
        tag_key: 'boundary',
        tag_value: 'administrative',
        filters: [{ key: 'admin_level', value: '8' }],
        element_types: ['relation'],
        include_edit_info: true,
      });

      const ql = await sentQl();
      expect(ql).toContain('out bb meta;');
      expect(ql).toContain('make area_crossing;\nout;');
      expect(ql.endsWith('\nout ids;')).toBe(true);

      const structured = result.structuredContent as {
        elements: Array<Record<string, unknown>>;
        totalFound: number;
        notice?: string;
      };
      expect(structured.totalFound).toBe(1);
      expect(structured.elements[0]).toMatchObject({
        osm_type: 'relation',
        osm_id: 237360,
        extends_outside: true,
        last_edited: '2024-05-10T12:34:56Z',
        version: 18,
        changeset: 151000001,
      });
      expect(structured.elements[0]).not.toHaveProperty('user');
      expect(structured.elements[0]).not.toHaveProperty('uid');
      expect(structured.elements[0]).not.toHaveProperty('members');

      const text = textOf(result.content);
      expect(text).toContain('**Extends outside:** yes');
      expect(text).toContain('**Last edited:** 2024-05-10T12:34:56Z');
      expect(text).toContain('**Version:** 18');
      expect(text).toContain('**Changeset:** 151000001');
      expect(text).not.toContain('secret_mapper');
    });

    it('handles mixed nodes, ways, and relations under within and never flags nodes', async () => {
      body = namedBoundaryBody('relation', KING_COUNTY_SCOPE, [
        {
          type: 'node',
          id: 11,
          lat: 47.6,
          lon: -122.3,
          tags: { leisure: 'park', name: 'Node Park' },
        },
        {
          type: 'way',
          id: 22,
          center: { lat: 47.61, lon: -122.31 },
          tags: { leisure: 'park', name: 'Contained Way Park' },
        },
        {
          type: 'way',
          id: 33,
          center: { lat: 47.78, lon: -122.28 },
          tags: { leisure: 'park', name: 'Crossing Way Park' },
        },
        {
          type: 'relation',
          id: 44,
          bounds: { minlat: 47.2, minlon: -122.3, maxlat: 47.3, maxlon: -122.1 },
          tags: { leisure: 'park', name: 'Crossing Rel Park' },
        },
        { type: 'area_crossing', id: 1 },
        { type: 'way', id: 33 },
        { type: 'relation', id: 44 },
      ]);
      const result = await runToolContract(openstreetmapQueryBbox, {
        within: 'R1153346',
        tag_key: 'leisure',
        tag_value: 'park',
      });
      const structured = result.structuredContent as {
        elements: Array<{ osm_type: string; osm_id: number; extends_outside?: boolean }>;
        totalFound: number;
        notice?: string;
      };
      expect(structured.totalFound).toBe(4);
      expect(structured.elements.map((e) => [e.osm_type, e.osm_id, e.extends_outside])).toEqual([
        ['node', 11, undefined],
        ['way', 22, undefined],
        ['way', 33, true],
        ['relation', 44, true],
      ]);
      expect(structured.notice).toContain('2 matched features extend outside R1153346');
    });

    it('keeps unresolved within unresolved even when area_crossing sentinel is present', async () => {
      body = {
        ...UNRESOLVED_BODY,
        elements: [...UNRESOLVED_BODY.elements, { type: 'area_crossing', id: 1 }],
      };
      const result = await runToolContract(openstreetmapQueryBbox, {
        within: 'R999999999',
        amenity: 'cafe',
      });
      const structured = result.structuredContent as {
        elements: unknown[];
        totalFound: number;
        effectiveArea: string;
        notice: string;
      };
      expect(structured.totalFound).toBe(0);
      expect(structured.elements).toEqual([]);
      expect(structured.effectiveArea).toBe('R999999999 → no Overpass area');
      expect(structured.notice).toContain('did not resolve to an Overpass area');
      expect(structured.notice).not.toContain('extends_outside');
    });

    it('keeps printBounds exact-name empty notice working alongside area_crossing sentinel', async () => {
      body = boundedBody(SEATTLE_BOUNDS_PRINT, '1', [
        SEATTLE_SCOPE,
        { type: 'area_crossing', id: 1 },
      ]);
      const result = await runToolContract(openstreetmapQueryBbox, {
        within: 'R237385',
        amenity: 'fast_food',
        filters: [{ key: 'name', value: "Dick's Drive-In" }],
      });
      const structured = result.structuredContent as {
        totalFound: number;
        notice: string;
      };
      expect(structured.totalFound).toBe(0);
      expect(structured.notice).toContain('openstreetmap_search_places');
      expect(structured.notice).toContain('openstreetmap_query_raw');
      expect(structured.notice).not.toContain('extends_outside');
    });
  });
});
