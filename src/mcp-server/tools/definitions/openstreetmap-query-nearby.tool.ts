/**
 * @fileoverview Overpass nearby query tool — finds OSM features within a radius.
 * @module mcp-server/tools/definitions/openstreetmap-query-nearby.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError, validationError } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline as escapeMarkdownText } from '@cyanheads/mcp-ts-core/utils';
import {
  extractOverpassError,
  overpassStatusReason,
  withoutCapturedBody,
} from '@/services/overpass/overpass-error.js';
import { getOverpassService } from '@/services/overpass/overpass-service.js';
import { clampLimit, limitNoticeField } from './openstreetmap-limit.js';
import { renderNoticeMarkdown } from './openstreetmap-markdown-escape.js';
import { nameSearchHint } from './openstreetmap-name-hint.js';
import { joinedValueHint, literalWildcardHint, tagRetryHint } from './openstreetmap-tag-hint.js';
import {
  describeTagChain,
  invalidTagMessage,
  resolveTagInput,
  TAG_MODE_SCHEMA_META,
} from './openstreetmap-tag-input.js';
import {
  effectiveTagKeysField,
  projectTags,
  resolveTagKeys,
  tagKeysInput,
} from './openstreetmap-tag-keys.js';

const ATTRIBUTION = 'Data © OpenStreetMap contributors, ODbL 1.0';

/** Features served per page; a larger limit is clamped to it. */
const MAX_PAGE = 500;

/** The notice sentence on a page whose ways and relations were ranked by center. */
const CENTER_RANKED_NOTICE =
  "Distances for ways and relations were measured to their bounding-box center because the geometry response passed the server's 64 MiB read ceiling.";

/** The notice sentence on a page answered without the containment arm (#113). */
const CONTAINMENT_UNCHECKED_NOTICE =
  'Areas containing the point were not checked because the Overpass endpoint could not run the area lookup; an area around the point is listed only where its outline lies within radius_meters.';

/** The caveat on a confirmed-empty page when relations were searched and containment ran (#150). */
const RELATION_AREA_CAVEAT_NOTICE =
  'A containing relation without an Overpass area (typically an unnamed multipolygon; Overpass builds relation areas only for named multipolygon, boundary, or admin_level relations, or postal_code/addr:postcode) is found only when its outline lies within radius_meters.';

export const openstreetmapQueryNearby = tool('openstreetmap_query_nearby', {
  title: 'Find OSM features near a point',
  description:
    'Find OSM features within a radius of a point via the Overpass API, the tool for "what is near X?" questions. Filter with amenity, or with tag_key plus an optional tag_value, ANDing up to five more filters; every feature returns with its full OSM tag set (no extratags flag here) or the keys tag_keys lists, sorted nearest-first by distance_meters. Containing closed ways and area-indexed relations (named multipolygon, boundary, or admin_level relations, or postal codes) match at 0 m whatever the radius; unnamed multipolygon relations match only when their outline falls inside radius_meters.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  inputAliases: { latitude: 'lat', longitude: 'lon', radius_m: 'radius_meters' },

  input: z
    .object({
      lat: z
        .number()
        .min(-90)
        .max(90)
        .optional()
        .describe(
          'Center latitude in WGS84 decimal degrees; geocode a place name or address with openstreetmap_search_places.',
        ),
      lon: z
        .number()
        .min(-180)
        .max(180)
        .optional()
        .describe(
          'Center longitude in WGS84 decimal degrees; geocode a place name or address with openstreetmap_search_places.',
        ),
      radius_meters: z
        .number()
        .positive()
        .max(50000)
        .default(1000)
        .describe(
          'Search radius in meters. Max 50,000m (50km). Keep under 5,000m for dense urban POI queries to avoid slow responses.',
        ),
      amenity: z
        .string()
        .optional()
        .describe(
          'OSM amenity tag value (e.g. "hospital", "pharmacy", "restaurant", "atm"), or "*" for any amenity; shortcut for tag_key="amenity". Exactly one primary mode is required: this or tag_key, never both. Many categories live under other keys — tourism (museums, hotels, viewpoints), leisure (parks, pitches, playgrounds), shop (supermarkets), historic (castles, memorials), natural (beaches, peaks); query those with tag_key and tag_value.',
        ),
      tag_key: z
        .string()
        .optional()
        .describe(
          'Primary OSM tag key (e.g. "leisure", "shop", "highway"); omit tag_value to match any feature carrying the key, or supply it for exact equality. The alternative to amenity, never both. Additional filters are ANDed with this tag.',
        ),
      tag_value: z
        .string()
        .optional()
        .describe(
          'Literal value paired with tag_key for exact equality (e.g., "park", "supermarket"); omit, leave blank (or pass "*" on primary feature keys like amenity or shop) for key existence. Exact equality misses semicolon-list values (cuisine=pizza;italian); tag_value_match "list_item" catches them. Keys and values are trimmed; blank unused fields are ignored in amenity mode.',
        ),
      tag_value_match: z
        .enum(['exact', 'list_item'])
        .optional()
        .describe(
          'How tag_value matches: "exact" (default) compares the whole value; "list_item" matches one item of a semicolon list, so "pizza" finds cuisine=pizza;italian. Needs tag_value; not available with amenity.',
        ),
      filters: z
        .array(
          z
            .object({
              key: z
                .string()
                .describe(
                  'Literal OSM tag key. Trimmed and nonblank; must be unique across the primary tag and all filters.',
                ),
              value: z
                .string()
                .optional()
                .describe(
                  'Literal value to match. Omit or leave blank (or pass "*" on primary feature keys) for key existence. Trimmed before matching.',
                ),
              match: z
                .enum(['exact', 'list_item'])
                .optional()
                .describe(
                  'How value matches: "exact" (default) or "list_item", one item of a semicolon list. Needs value.',
                ),
            })
            .strict()
            .describe('One additional equality, list-item, or key-existence filter.'),
        )
        .max(5)
        .optional()
        .describe(
          'Up to five additional filters, ANDed with the required primary amenity or tag_key filter in input order. Omitted or [] adds no conditions. Exact values miss semicolon-list values; set match "list_item" on the entry. Keys must be unique after trimming and disallow Overpass QL metacharacters (" \\ [ ] ; ( )); exact values disallow " and \\; list_item values also disallow ;.',
        ),
      element_types: z
        .array(z.enum(['node', 'way', 'relation']))
        .min(1)
        .default(['node', 'way', 'relation'])
        .describe(
          'OSM element types to search, at least one. Nodes cover most standalone POIs, ways most buildings and areas, relations large parks, lakes, campuses, and boundaries. Omit the field to search all three; pass ["node", "way"] to leave relations out. An empty array is rejected because it can only match nothing.',
        ),
      tag_keys: tagKeysInput,
      include_edit_info: z
        .boolean()
        .default(false)
        .describe(
          'Include per-feature OSM edit metadata (last_edited, version, changeset). Increases upstream response size and fails with query_unsupported on endpoints built without metadata.',
        ),
      limit: z
        .number()
        .int()
        .min(1)
        .default(20)
        .describe(
          `Maximum results to return, up to ${MAX_PAGE} per call; a larger value is served as ${MAX_PAGE} and limitNotice says so. Applied after the Overpass query — if the area has more features, they are truncated.`,
        ),
      offset: z
        .number()
        .int()
        .min(0)
        .default(0)
        .describe(
          'Number of matching features to skip before applying limit, for paging through a large result set. Features are distance-sorted before paging, so higher offsets return progressively farther matches; the full set is cached ~10 minutes so re-paging costs no extra upstream request; a result over 100000 elements is served uncached, so paging it re-queries. Pass the nextOffset value from a prior truncated response.',
        ),
      timeout_seconds: z
        .number()
        .int()
        .min(5)
        .max(60)
        .default(25)
        .describe('Overpass query timeout in seconds. Increase for large radius or dense areas.'),
    })
    // Advertises `required: ["lat", "lon"]` and "amenity, or tag_key" in the published
    // inputSchema while customizing missing-coordinate rejections at the schema boundary (#159),
    // so callers passing a place name (e.g. `query`) are pointed to openstreetmap_search_places
    // alongside unknown-key feedback. Emitting per-field custom issues on `lat`/`lon` also keeps
    // wrong-type `null`/`""` rejections intact rather than treating them as absent.
    // `.strict()` is declared here rather than left to the framework: `tool()` applies it
    // to a default-mode input itself, and Zod's `.strict()` returns a fresh instance that
    // is not in the metadata registry, dropping the metadata before it reaches the wire.
    .strict()
    .superRefine((data, ctx) => {
      const missingLat = data.lat === undefined;
      const missingLon = data.lon === undefined;
      if (missingLat && missingLon) {
        ctx.addIssue({
          code: 'custom',
          path: ['lat'],
          message:
            'Required; pass WGS84 coordinates, or geocode a place name or address with openstreetmap_search_places first.',
        });
        ctx.addIssue({
          code: 'custom',
          path: ['lon'],
          message: 'Required alongside lat.',
        });
        return;
      }
      if (missingLat) {
        ctx.addIssue({
          code: 'custom',
          path: ['lat'],
          message:
            'Required; pass WGS84 latitude, or geocode a place name or address with openstreetmap_search_places first.',
        });
      }
      if (missingLon) {
        ctx.addIssue({
          code: 'custom',
          path: ['lon'],
          message:
            'Required; pass WGS84 longitude, or geocode a place name or address with openstreetmap_search_places first.',
        });
      }
    })
    .meta({ required: ['lat', 'lon'], ...TAG_MODE_SCHEMA_META }),

  output: z.object({
    elements: z
      .array(
        z
          .object({
            osm_type: z.enum(['node', 'way', 'relation']).describe('OSM element type.'),
            osm_id: z
              .number()
              .describe('OSM element ID. Use with osm_type for openstreetmap_lookup_objects.'),
            lat: z
              .number()
              .optional()
              .describe(
                "Latitude: a node's own, or the center of a way's or relation's bounding box.",
              ),
            lon: z
              .number()
              .optional()
              .describe(
                "Longitude: a node's own, or the center of a way's or relation's bounding box.",
              ),
            distance_meters: z
              .number()
              .optional()
              .describe(
                "Great-circle distance in meters from the query center to the feature's nearest point, rounded to one decimal: 0 inside an area (a closed way, a multipolygon or boundary relation), never 0 for a route; to a way's or relation's bounding-box center when notice says so. Results are sorted ascending by it; omitted for a way or relation that arrived without geometry.",
              ),
            last_edited: z
              .string()
              .optional()
              .describe(
                'ISO 8601 UTC timestamp of the last edit to this OSM object (not field verification; unchanged on ways and relations when only member nodes or ways move). Present only when include_edit_info is true and reported by the endpoint.',
              ),
            version: z
              .number()
              .optional()
              .describe(
                'OSM object version number. Present only when include_edit_info is true and reported by the endpoint.',
              ),
            changeset: z
              .number()
              .optional()
              .describe(
                'OSM changeset ID of the last edit. Present only when include_edit_info is true and reported by the endpoint.',
              ),
            name: z.string().optional().describe('Feature name from OSM tags.'),
            tags: z
              .record(z.string(), z.string())
              .describe(
                'All OSM tags for this feature, or only the keys tag_keys lists. Values are always strings.',
              ),
          })
          .describe('A single matching OSM feature.'),
      )
      .describe('Matching OSM features, up to the limit.'),
    data_timestamp: z
      .string()
      .optional()
      .describe(
        'OSM data freshness timestamp from the Overpass response. Absent when the endpoint reported no freshness metadata.',
      ),
    attribution: z
      .string()
      .describe('Required data attribution: Data © OpenStreetMap contributors, ODbL 1.0.'),
  }),

  // Agent-facing context: resolved tag filter, result-set counts, and empty-result guidance.
  // Reaches both structuredContent and content[] without a format() entry.
  enrichment: {
    effectiveTag: z
      .string()
      .describe(
        'The full ordered AND filter chain: key=value for equality, key∋value for a list-item match, key alone for existence (e.g. "amenity=restaurant, cuisine∋pizza, name").',
      ),
    effectiveTagKeys: effectiveTagKeysField,
    areasTimestamp: z
      .string()
      .optional()
      .describe(
        'Freshness of the Overpass area database that found the relations containing the point, rebuilt on its own schedule and so lagging data_timestamp. Present only when ways or relations were searched and the endpoint ran that check.',
      ),
    totalFound: z.number().describe('Total features returned by Overpass before limit truncation.'),
    truncated: z
      .boolean()
      .describe(
        'True if results were cut at the limit. Reduce radius, add more specific tags, or page with offset to retrieve the rest.',
      ),
    nextOffset: z
      .number()
      .optional()
      .describe(
        'Offset to pass on the next call to retrieve the following page of features. Present only when more features remain beyond this page.',
      ),
    servingEndpoint: z
      .string()
      .optional()
      .describe(
        'Overpass endpoint that answered, named by origin alone (scheme, host, port), with "(entry N)" added when two configured endpoints share an origin. May name a failover mirror, or the endpoint that originally served a cached response. Read with data_timestamp when a result looks slow, sparse, or stale.',
      ),
    notice: z
      .string()
      .optional()
      .describe(
        "Why this page is empty and what to try: nothing matched (widen the radius or change the tag; for an exact name, a name search to run), or offset ran past the end (retry lower). On any page, also names the tag to retry with when amenity uses another key's value or an everyday term (tourism=museum, amenity=fuel) or a primary feature key or value was sent capitalized or spaced (amenity=fast_food), and says when distances were measured to bounding-box centers, areas containing the point went unchecked, or candidates across the antimeridian lacked a measurable distance. Absent otherwise.",
      ),
    limitNotice: limitNoticeField,
  },

  enrichmentTrailer: {
    effectiveTag: { label: 'Tag Filter' },
    effectiveTagKeys: { label: 'Tags Returned' },
    areasTimestamp: { label: 'Areas Data As Of' },
    totalFound: { label: 'Total Found' },
    truncated: { label: 'Results Truncated' },
    nextOffset: { label: 'Next Offset' },
    servingEndpoint: { label: 'Served By' },
    limitNotice: { label: 'Limit Clamped' },
    // The notice quotes the caller's tag chain, which the framework's default quote leaves live.
    notice: { render: renderNoticeMarkdown },
  },

  errors: [
    {
      reason: 'invalid_tag',
      code: JsonRpcErrorCode.ValidationError,
      severity: 'notice',
      when: 'Tag modes conflict or are missing, a filter key is blank, keys repeat after trimming, a list_item match has no value, or a key or value carries disallowed Overpass QL metacharacters (" \\ [ ] ; ( ) in keys; " \\ in exact values; " \\ ; in list_item values).',
      recovery:
        'Provide either amenity (e.g., "hospital") or tag_key (e.g., "shop"); omit or leave tag_value blank for key existence, or supply a literal value for equality. Use at most five additional filters with unique nonblank trimmed keys; omit or leave an entry value blank for existence. A list_item match needs a nonblank value and never applies to amenity; use tag_key "amenity" instead. Keys disallow Overpass QL metacharacters (" \\ [ ] ; ( )); exact values disallow " and \\; list_item values disallow ", \\, and ;; use openstreetmap_query_raw for arbitrary Overpass QL.',
    },
    {
      reason: 'query_timeout',
      code: JsonRpcErrorCode.Timeout,
      when: 'The query exceeded timeout_seconds.',
      retryable: false,
      recovery:
        'Reduce radius_meters, add more specific tag filters, or increase timeout_seconds and retry.',
      thrownBy: 'service',
    },
    {
      reason: 'result_too_large',
      code: JsonRpcErrorCode.ServiceUnavailable,
      severity: 'notice',
      when: "Overpass ran out of memory on this query, or its response passed the server's 64 MiB read ceiling.",
      recovery:
        'Narrow the query: reduce radius_meters, add more specific tag filters, limit element_types, or drop include_edit_info.',
      thrownBy: 'service',
    },
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Every configured endpoint refused the query as throttled — HTTP 429, or a throttle document in place of JSON.',
      retryable: true,
      recovery:
        'Every configured Overpass endpoint refused this query as throttled. Wait at least 30 seconds before retrying, longer when the error carries a retryAfter asking for more, and make fewer Overpass calls at once. For sustained load, pin a private Overpass instance via OSM_OVERPASS_BASE_URL.',
    },
    {
      reason: 'upstream_error',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Overpass reported a runtime error that is neither a timeout nor memory exhaustion.',
      recovery:
        'Read the Overpass remark carried verbatim in the message: it names the fault. Retry in a minute when it points at the dispatcher or database being unavailable; otherwise adjust the query it describes.',
      thrownBy: 'service',
    },
    {
      reason: 'overpass_gateway_timeout',
      code: JsonRpcErrorCode.Timeout,
      when: "Overpass answered HTTP 504 or 408 with no busy-dispatcher remark — the query exceeded the endpoint's own time budget, not timeout_seconds.",
      retryable: true,
      recovery:
        'Shrink the work per query: reduce radius_meters, add more specific tag filters, or narrow element_types, then retry. The endpoint budget is fixed, so raising timeout_seconds alone will not clear a 504 or 408.',
    },
    {
      reason: 'overpass_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Overpass answered an HTTP 5xx other than 501 and 504, a 425, or a 504 or 408 whose remark says its dispatcher is too busy or turned off — the endpoint is down, restarting, shedding load, or not taking the query yet.',
      retryable: true,
      recovery:
        'The query is fine; the endpoint is not. Wait about 30 seconds and retry unchanged. If it keeps failing, pin a mirror or private instance via OSM_OVERPASS_BASE_URL.',
    },
    {
      reason: 'endpoints_exhausted',
      code: JsonRpcErrorCode.Timeout,
      when: 'No endpoint completed within its attempt window, or the total budget ran out first.',
      retryable: true,
      recovery:
        'Shrink the work per query — reduce radius_meters, add more specific tag filters, or narrow element_types — then retry; the message names each endpoint and the window it was given, and every one was too slow for a query this size. Raising timeout_seconds widens each window. Listing a healthy mirror in OSM_OVERPASS_ENDPOINTS gives the retry a second server to reach.',
      thrownBy: 'service',
    },
    {
      reason: 'endpoints_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'No configured endpoint would serve the call — connections refused, DNS failures, HTTP refusals such as 401/403/404, throttling, or instance faults, in some mix.',
      retryable: true,
      recovery:
        'The query is fine; no endpoint would serve it. Read the per-endpoint outcomes in the message: a host that refused the connection, failed to resolve, or answered 401/403/404 belongs out of OSM_OVERPASS_ENDPOINTS, while a throttle or instance fault usually clears within a minute. An outcome marked (cooling down) is one an earlier call met; that host is skipped until its cooldown of 30 seconds to 10 minutes lapses. Adding a healthy mirror, or pinning a private instance via OSM_OVERPASS_BASE_URL, gives the retry somewhere else to reach.',
      thrownBy: 'service',
    },
    {
      reason: 'endpoints_rejected',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Every configured endpoint refused the call by HTTP status: a 401, 403, 404, or 501, a redirect, or another non-retried status below 500 other than 400 and 429.',
      retryable: false,
      recovery:
        'The query is fine, but every configured Overpass endpoint refused this server, so a retry gets the same answer. Read the status beside each endpoint in the message: a 404 usually means a wrong path in OSM_OVERPASS_BASE_URL or OSM_OVERPASS_ENDPOINTS, whose instance paths normally end in /interpreter; a 401, a 403, or a redirect (3xx) means a missing or invalid API key, or a block on this server. Fix or replace those endpoints, or add a working mirror to OSM_OVERPASS_ENDPOINTS.',
      thrownBy: 'service',
    },
    {
      reason: 'query_unsupported',
      code: JsonRpcErrorCode.ServiceUnavailable,
      severity: 'notice',
      when: 'Every configured endpoint lacks the metadata include_edit_info reads.',
      retryable: false,
      recovery:
        'No configured Overpass endpoint holds edit metadata, so a retry gets the same answer. Drop include_edit_info, or point OSM_OVERPASS_BASE_URL or OSM_OVERPASS_ENDPOINTS at an instance with metadata such as overpass-api.de.',
      thrownBy: 'service',
    },
    {
      reason: 'pacer_shed',
      code: JsonRpcErrorCode.RateLimited,
      when: 'The query waited 30 seconds in total for an Overpass slot while other calls held every slot it could take.',
      retryable: true,
      recovery:
        'Other calls held every Overpass slot this query could take for its whole 30-second wait. Wait the retryAfter seconds the error names, then call again unchanged; fewer Overpass calls at once avoid the wait.',
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    const { lat, lon } = input;
    if (lat === undefined || lon === undefined) {
      throw validationError(
        'lat and lon are required; geocode a place name or address with openstreetmap_search_places first.',
      );
    }
    const resolved = resolveTagInput(input);
    if ('error' in resolved) {
      throw ctx.fail('invalid_tag', invalidTagMessage(resolved.error));
    }
    const effectiveTag = describeTagChain(resolved);
    const { limit, limitNotice } = clampLimit(input.limit, MAX_PAGE);

    const service = getOverpassService();
    const around = {
      lat,
      lon,
      radiusMeters: input.radius_meters,
      ...resolved,
      elementTypes: input.element_types,
      timeoutSeconds: input.timeout_seconds,
      ...(input.include_edit_info && { includeEditInfo: true }),
    };
    const ql = service.buildAroundQuery(around);

    const response = await (input.include_edit_info
      ? service.query(ql, ctx, service.buildAroundRankFrom(around), { stripEditExtras: true })
      : service.query(ql, ctx, service.buildAroundRankFrom(around))
    ).catch((err) => {
      if (err instanceof McpError) {
        const data = err.data as Record<string, unknown> | undefined;
        const reason = data?.reason as string | undefined;
        const status = data?.status;
        /**
         * HTTP status errors arrive without a reason — remap by status. The status fields
         * ride along: a 429 whose Retry-After outlasts the retry ceiling ends the call at
         * once, and its `retryAfter` is the wait the hint defers to.
         */
        if (!reason && status === 429) {
          throw ctx.fail('rate_limited', err.message, withoutCapturedBody(data), { cause: err });
        }
        /**
         * Overpass names the fault in the 5xx body ("runtime error: … The server is
         * probably too busy to handle your request."). It decides the reason — a 504 a
         * busy dispatcher sent is not a slow query (#104) — and belongs in the message,
         * not as an XHTML document the agent has to parse out of the error data. The
         * status fields ride along, so a caller still reads `data.status`.
         */
        const detail = reason ? undefined : extractOverpassError(data?.body);
        const remapped = reason ? undefined : overpassStatusReason(status, detail);
        if (remapped) {
          throw ctx.fail(
            remapped,
            detail ? `${err.message} Overpass reported: ${detail}` : err.message,
            withoutCapturedBody(data),
            { cause: err },
          );
        }
        if (
          reason === 'query_timeout' ||
          reason === 'result_too_large' ||
          reason === 'rate_limited' ||
          reason === 'upstream_error' ||
          reason === 'endpoints_exhausted' ||
          reason === 'endpoints_unavailable' ||
          reason === 'endpoints_rejected' ||
          reason === 'query_unsupported'
        ) {
          throw ctx.fail(reason, err.message);
        }
        /**
         * Any other status — a 400 against a query this tool generated — keeps the service's
         * error, with Overpass's cause in the message rather than the captured document in
         * the data.
         */
        if (!reason) {
          throw new McpError(
            err.code,
            detail ? `${err.message} Overpass reported: ${detail}` : err.message,
            withoutCapturedBody(data),
            { cause: err },
          );
        }
      }
      throw err;
    });
    const allPois = service.normalizeElements(response.elements);
    // The service measured each feature to its nearest point (#103); sort nearest-first
    // BEFORE truncating so `limit` keeps the closest matches, not the lowest element IDs.
    const ranked = allPois
      .map((poi) => ({
        ...poi,
        distance_meters:
          poi.distance_meters === undefined ? undefined : Math.round(poi.distance_meters * 10) / 10,
      }))
      .sort((a, b) => {
        const da = a.distance_meters ?? Number.POSITIVE_INFINITY;
        const db = b.distance_meters ?? Number.POSITIVE_INFINITY;
        return da === db ? 0 : da < db ? -1 : 1;
      });
    const limited = ranked.slice(input.offset, input.offset + limit);
    const truncated = allPois.length > input.offset + limit;

    const dataTimestamp = response.osm3s?.timestamp_osm_base;
    // Overpass reports it only for a query that read the area database: one that ran the arm.
    const areasTimestamp = response.osm3s?.timestamp_areas_base;

    ctx.log.info('Overpass nearby results', {
      total: allPois.length,
      returned: limited.length,
    });

    const tagKeys = resolveTagKeys(input.tag_keys);
    ctx.enrich({
      effectiveTag,
      ...(tagKeys ? { effectiveTagKeys: tagKeys.join(', ') } : {}),
      ...(areasTimestamp ? { areasTimestamp } : {}),
      totalFound: allPois.length,
      truncated,
      ...(response.servedBy ? { servingEndpoint: response.servedBy } : {}),
      ...(limitNotice ? { limitNotice } : {}),
    });
    if (truncated) {
      ctx.enrich({ nextOffset: input.offset + limited.length });
    }
    /**
     * `ctx.enrich.notice()` keeps only its last write, so the page's one notice is composed
     * here and written once. The tag hint — a primary key's conventional spelling (#124) or a
     * stray/everyday amenity's tag (#84, #162) — replaces the generic advice on an empty page,
     * follows the paging notice, and stands alone on a page of matches. On a confirmed-empty
     * page, the joined-value hint (#152) follows it, then the literal-wildcard hint (#158),
     * then the name-search hint (#136); that hint ends on its routes, each a line of its own,
     * so a sentence after it starts a new line.
     */
    const tagHint = tagRetryHint(resolved);
    const total = allPois.length;
    const confirmedEmpty = total === 0 && !response.uncheckedCandidates;
    const joinedHint = confirmedEmpty
      ? joinedValueHint(resolved, Boolean(input.amenity?.trim()))
      : undefined;
    const wildcardHint = confirmedEmpty ? literalWildcardHint(resolved) : undefined;
    const nameHint = confirmedEmpty ? nameSearchHint(resolved, around) : undefined;
    let notice = tagHint;
    if (limited.length === 0) {
      if (confirmedEmpty) {
        notice = `No ${effectiveTag} features found within ${input.radius_meters}m. ${
          [tagHint, joinedHint, wildcardHint, nameHint].filter(Boolean).join(' ') ||
          'Try a larger radius_meters, a different tag, or verify the coordinates.'
        }`;
      } else if (total > 0) {
        // An empty page with matches upstream means the offset ran past the last
        // page — a paging mistake. Telling the caller to widen the search would
        // send them to correct a query that already worked.
        //
        // #70: the last-page offset is `total - limit`, which floors to 0 once
        // the whole match set fits in one page — offering offset 0 twice as if
        // the two were alternatives. There is only one page to go back to.
        const retry =
          total <= limit
            ? `, which fit in one page of ${limit}. Retry with offset 0.`
            : `. Retry with offset ${total - limit} for the last page, or offset 0 for the nearest matches.`;
        notice = `Offset ${input.offset} is past the end of the result set: ${total} ${effectiveTag} feature${total === 1 ? '' : 's'} matched within ${input.radius_meters}m${retry}${tagHint ? ` ${tagHint}` : ''}`;
      }
    }
    const trailing = [
      confirmedEmpty && !response.containmentUnchecked && input.element_types.includes('relation')
        ? RELATION_AREA_CAVEAT_NOTICE
        : undefined,
      response.rankedByCenter ? CENTER_RANKED_NOTICE : undefined,
      response.containmentUnchecked ? CONTAINMENT_UNCHECKED_NOTICE : undefined,
      response.uncheckedCandidates
        ? `Results may be incomplete. Overpass returned too little location data to check ${response.uncheckedCandidates} additional candidate${response.uncheckedCandidates === 1 ? '' : 's'} across the antimeridian against radius_meters.`
        : undefined,
    ]
      .filter(Boolean)
      .join(' ');
    if (trailing) notice = notice ? `${notice}${nameHint ? '\n' : ' '}${trailing}` : trailing;
    if (notice) ctx.enrich.notice(notice);

    return {
      // Cut last, on the page alone: the ranking, the paging, and the cache read every tag.
      elements: tagKeys ? projectTags(limited, tagKeys) : limited,
      ...(dataTimestamp ? { data_timestamp: dataTimestamp } : {}),
      attribution: ATTRIBUTION,
    };
  },

  format: (result) => {
    const count = result.elements.length;
    const lines: string[] = [`**${count} feature${count === 1 ? '' : 's'} returned**`];
    if (result.data_timestamp) {
      lines.push(`**Data as of:** ${result.data_timestamp}`);
    }
    lines.push('');
    for (const el of result.elements) {
      const nameStr = el.name ? escapeMarkdownText(el.name) : 'Unnamed';
      lines.push(`${el.name && /[\r\n]|(?:^|[ \t])#+$/.test(el.name) ? '' : '## '}${nameStr}`);
      lines.push(`**OSM:** ${el.osm_type.charAt(0).toUpperCase()}${el.osm_id}`);
      if (el.lat !== undefined && el.lon !== undefined) {
        lines.push(`**Coordinates:** ${el.lat}, ${el.lon}`);
      }
      if (el.distance_meters !== undefined) {
        lines.push(`**Distance:** ${el.distance_meters} m`);
      }
      if (el.last_edited !== undefined) {
        lines.push(`**Last edited:** ${escapeMarkdownText(el.last_edited)}`);
      }
      if (el.version !== undefined) {
        lines.push(`**Version:** ${el.version}`);
      }
      if (el.changeset !== undefined) {
        lines.push(`**Changeset:** ${el.changeset}`);
      }
      const tagEntries = Object.entries(el.tags)
        .map(([k, v]) => `${escapeMarkdownText(k)}=${escapeMarkdownText(v)}`)
        .join(', ');
      if (tagEntries) lines.push(`**Tags:** ${tagEntries}`);
      lines.push('');
    }
    lines.push(`*${result.attribution}*`);
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
