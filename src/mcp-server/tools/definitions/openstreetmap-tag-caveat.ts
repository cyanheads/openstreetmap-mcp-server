/**
 * @fileoverview Shared runtime disclosure that OSM attribute tags decorate a Nominatim
 * result but never select one, and that Nominatim's `extratags` and `namedetails` are
 * subsets of an object's OSM tags. `openstreetmap_search_places` carries it on every
 * success; `openstreetmap_reverse_geocode` and `openstreetmap_lookup_objects` carry it
 * when the call requested `extratags` or `namedetails`.
 * @module mcp-server/tools/definitions/openstreetmap-tag-caveat
 */

import { z } from '@cyanheads/mcp-ts-core';

/**
 * The caveat text the Nominatim-backed tools write on a success path.
 *
 * Worded so it holds for all three, which pick their objects by different means — name and
 * address relevance (search), coordinate proximity (reverse), an explicit ID list (lookup).
 * What they share is that no tag value steers the pick, and Nominatim splits tags across
 * `extratags`, `namedetails`, and address/main fields while dropping other keys at import —
 * so an absent key in `extratags` never proves the object lacks that OSM tag (#161).
 *
 * Deliberately terse. `openstreetmap_search_places` emits it on every response, and the
 * string lands twice — once in `structuredContent`, once in the `content[]` trailer — so
 * every character is paid for twice on every call.
 */
export const TAG_SELECTION_CAVEAT =
  'Tag selection is Overpass-only: openstreetmap_query_nearby, openstreetmap_query_bbox, openstreetmap_query_raw. extratags omits names/codes (namedetails), address and main tags, and unimported keys; openstreetmap_query_raw returns the full OSM tag set.';

/**
 * Body shared by both field descriptions below; each appends its own presence sentence,
 * because the emission condition differs per tool.
 */
const CAVEAT_DESCRIPTION =
  'Standing caveat: tag selection is Overpass-only (openstreetmap_query_nearby, openstreetmap_query_bbox, openstreetmap_query_raw). extratags decorates the returned objects rather than selecting them and omits namedetails, address/main fields, and unimported keys; openstreetmap_query_raw returns the full OSM tag set.';

/**
 * The `tagSelectionCaveat` field for `openstreetmap_search_places`, which writes it on every
 * success path.
 *
 * That tool is the only one of the three taking a free-form query, so it is the only one a
 * caller can reach for expecting tag-based *selection* — and that caller has no reason to
 * have set `extratags` or `namedetails`, both of which default to `false`. Gating the signal
 * would deliver it only to callers who already knew to ask for the tag maps, roughly the
 * inverse of the population that needs it.
 *
 * Optional rather than required even though it is unconditional. The effective output is
 * parsed as `output.extend(enrichment)`, so a required field a refactor stops writing fails
 * the parse and returns `isError` for the whole call — too much blast radius for an advisory
 * string. Presence is held by tests instead.
 *
 * Never `notice`: `ctx.enrich.notice()` and `ctx.enrich.truncated({ guidance })` both write
 * that single key in `@cyanheads/mcp-ts-core` (last write wins), and this tool already writes
 * it from two branches. Sharing the key would drop one of the two messages on a page that is
 * both truncated and tag-relevant.
 */
export const tagSelectionCaveatOnEveryResponse = z
  .string()
  .optional()
  .describe(`${CAVEAT_DESCRIPTION} Present on every successful response.`);

/**
 * The `tagSelectionCaveat` field for `openstreetmap_reverse_geocode` and
 * `openstreetmap_lookup_objects`, which write it only when the call requested `extratags`
 * or `namedetails`.
 *
 * Neither tool takes a query, so no tag-selection mistake is available to their callers —
 * coordinates and explicit OSM IDs are what pick the objects. The live hazard is reading
 * `extratags` or `namedetails` as the full OSM tag set, which requires having asked for at
 * least one of them. A default call carries neither, so the caveat stays off rather than
 * repeating ~500 bytes across both surfaces on every lookup or reverse geocode.
 */
export const tagSelectionCaveatOnDetails = z
  .string()
  .optional()
  .describe(`${CAVEAT_DESCRIPTION} Present when extratags or namedetails was requested.`);
