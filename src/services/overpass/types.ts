/**
 * @fileoverview Types for the Overpass API responses and domain models.
 * @module services/overpass/types
 */

/** The OSM element types that carry geometry and become POIs. */
export type OverpassPoiType = 'node' | 'way' | 'relation';

/**
 * A single element from an Overpass query response.
 *
 * `area`, `count`, `scope`, and `area_crossing` are not OSM features. Overpass emits an `area`
 * element for an area set printed with `out ids;` — for a relation-derived area; a way-derived
 * one prints as `type: 'way'` carrying the underlying way's own id — a `count` element for any
 * set printed with `out count;`, and an element of whatever type a `convert` or `make` names.
 * The `within` scope on openstreetmap_query_bbox prints a `count` as its boundary-resolution
 * sentinel, a `scope` carrying the boundary's own tags (#117), and an `area_crossing` sentinel
 * ahead of crossing way/relation ids (#160), and a raw query can produce any of them, so all
 * four are members of the union rather than casts at the one place that reads them.
 */
export type OverpassElement = {
  type: OverpassPoiType | 'area' | 'count' | 'scope' | 'area_crossing';
  id: number;
  lat?: number;
  lon?: number;
  /** A way's or relation's center under `out center`: the convenience queries print a way's. */
  center?: OverpassLatLon;
  /**
   * A way's or relation's box under an `out bb` print: the convenience queries print a
   * relation's (#139), and the `within` bounds print the boundary element's. A node prints
   * its own `lat`/`lon` under either.
   */
  bounds?: OverpassBounds;
  /** ISO 8601 UTC timestamp of the last edit to this object (`out meta`, #166). */
  timestamp?: string;
  /** OSM object version number (`out meta`, #166). */
  version?: number;
  /** OSM changeset ID of the last edit (`out meta`, #166). */
  changeset?: number;
  /** OSM contributor username (`out meta`); stripped on convenience queries before caching (#166). */
  user?: string;
  /** OSM contributor numeric user ID (`out meta`); stripped on convenience queries before caching (#166). */
  uid?: number;
  tags?: Record<string, string>;
  nodes?: number[];
  members?: unknown[];
  /**
   * A way's vertices under an `out … geom` print, in way order. A way print clipped to a box
   * (`geom(s,w,n,e)`) keeps both ends of every segment that touches the box and writes
   * `null` for every other vertex, so two adjacent points are always a real segment.
   */
  geometry?: (OverpassLatLon | null)[];
  /**
   * Meters from an around query's point to the element's nearest point, 0 inside an area —
   * or, on a result marked `rankedByCenter`, to a way's center or the midpoint of a relation's
   * `bounds`. Never sent by Overpass: `OverpassService.query` sets it when asked to rank (#103).
   */
  distanceMeters?: number;
  /**
   * Set on a `within`-scoped way or relation that has at least one node outside the boundary.
   * Never sent by Overpass: `OverpassService.readAreaScope` sets it from the trailing
   * `area_crossing` id print (#160).
   */
  extendsOutside?: true;
};

/** A WGS84 coordinate as Overpass prints it. */
export type OverpassLatLon = { lat: number; lon: number };

/**
 * A bounding box as Overpass prints it, in degrees. `minlon` greater than `maxlon` crosses the
 * antimeridian: Overpass wraps a relation's bounds that way whenever its members span 180° of
 * longitude or more, crossing or not, and never a way's.
 */
export type OverpassBounds = { minlat: number; minlon: number; maxlat: number; maxlon: number };

/** Parsed Overpass API response. */
export type OverpassResponse = {
  version: number;
  osm3s?: {
    timestamp_osm_base?: string;
    timestamp_areas_base?: string;
    copyright?: string;
  };
  elements: OverpassElement[];
};

/**
 * An Overpass response plus the endpoint that served it. Cached as one value so a
 * cache hit stays attributable to the endpoint that produced the data rather than
 * to whichever endpoint the reading call would have tried first.
 */
export type OverpassResult = OverpassResponse & {
  /**
   * Endpoint that served this response, named by origin alone through
   * `endpointLabel` — never the path or query a provider's key rides in. Absent
   * for a cache entry written before attribution shipped.
   */
  servedBy?: string;
  /**
   * Set on a ranked around result whose ways and relations were measured to their
   * bounding-box center: the response carrying their geometry passed the read ceiling, so
   * the center-only query answered instead.
   */
  rankedByCenter?: true;
  /**
   * Set on an around result answered without the containment arm (#113): an endpoint refused
   * the arm's area lookup, so only areas whose outline lies inside the radius were matched.
   */
  containmentUnchecked?: true;
  /** Supplemental date-line candidates omitted because their distance was unknown. */
  uncheckedCandidates?: number;
};

/**
 * The point an around query is ranked from (#103), the center-only query its geometry read
 * falls back to when that response passes the read ceiling, and the same two queries without
 * the containment arm (#113), which answer when an endpoint refuses the arm's area lookup.
 */
export type OverpassRankFrom = OverpassLatLon & {
  /** Radius check for supplemental box candidates across the antimeridian (#145). */
  radiusMeters?: number;
  centerQuery?: string;
  uncontained?: { query: string; centerQuery?: string };
};

/** A normalized POI element for convenience tool output. */
export type OverpassPoi = {
  osm_type: OverpassPoiType;
  osm_id: number;
  lat?: number;
  lon?: number;
  /** Unrounded {@link OverpassElement.distanceMeters}, present only on a ranked result. */
  distance_meters?: number;
  /** Set on a `within` way or relation that extends outside the boundary (#160). */
  extends_outside?: true;
  /** ISO 8601 UTC timestamp of the last edit to this object, when requested (#166). */
  last_edited?: string;
  /** OSM object version number, when requested (#166). */
  version?: number;
  /** OSM changeset ID of the last edit, when requested (#166). */
  changeset?: number;
  name?: string;
  tags: Record<string, string>;
};

/** Options for `OverpassService.query` beyond distance ranking (#166). */
export type OverpassQueryOptions = {
  /**
   * Strip `nodes`, `members`, `user`, and `uid` from elements after ranking and before caching,
   * partitioning the cache and in-flight keys from raw queries (#166). Set by convenience tools
   * when `include_edit_info` is enabled; never set by `openstreetmap_query_raw`.
   */
  stripEditExtras?: boolean;
};

/**
 * A literal OSM tag filter; an omitted value requires only the key's existence.
 *
 * `match: 'list_item'` matches the value as one item of a semicolon list
 * (`cuisine=pizza;italian`) instead of the whole value. Absent means exact equality, and
 * the resolver never sets `'exact'`, so an exact filter is the same object — and emits the
 * same tag clause — as one written before list-item matching existed.
 */
export type OverpassTagFilter = {
  tagKey: string;
  tagValue?: string | undefined;
  match?: 'list_item' | undefined;
};

/** What every convenience-tool query builder takes besides its own spatial filter. */
export type OverpassQueryParams = OverpassTagFilter & {
  filters?: OverpassTagFilter[] | undefined;
  elementTypes: OverpassPoiType[];
  timeoutSeconds: number;
  /** Print `out center meta;` / `out bb meta;` instead of `tags` to include edit info (#166). */
  includeEditInfo?: boolean | undefined;
};

/** Parameters for the around-radius query builder. */
export type OverpassAroundParams = OverpassQueryParams & {
  lat: number;
  lon: number;
  radiusMeters: number;
};

/** Parameters for the bounding box query builder. */
export type OverpassBboxParams = OverpassQueryParams & {
  south: number;
  west: number;
  north: number;
  east: number;
};

/**
 * An OSM boundary to scope a search to, as one element Overpass maps to an area.
 *
 * Held as the element rather than a computed area id: the relation formula
 * (`3600000000 + id`) is stable, but the way formula (`2400000000 + id`) was removed in
 * Overpass 0.7.57 and now resolves to nothing, so `map_to_area` is the one spelling that
 * works for both and carries no constant.
 */
export type OverpassAreaRef = {
  kind: 'relation' | 'way';
  /** The id as decimal digits: OSM ids run to 2^63 − 1, past what a number holds exactly. */
  osmId: string;
};

/** Parameters for the boundary-area query builder. */
export type OverpassAreaParams = OverpassQueryParams & {
  areaRef: OverpassAreaRef;
  /**
   * Print the boundary's bounding box ahead of the sentinel, for the exact-name hint (#143). It
   * reads the boundary's member geometry, so only a call that can show that hint sets it.
   */
  printBounds?: boolean;
};

/** The boundary's own tags a `within` query reads off the area it scoped to (#117). */
export type OverpassBoundaryTags = Partial<Record<'name' | 'boundary' | 'admin_level', string>>;

/** A `within`-scoped response split into its boundary sentinel, the boundary, and its matches. */
export type OverpassAreaScope = {
  /** False when the ref mapped to no area at all — not the same as matching nothing. */
  resolved: boolean;
  /**
   * Those of the three tags the boundary carries; empty for a boundary carrying none of them
   * and for a ref that mapped to no area.
   */
  boundary: OverpassBoundaryTags;
  /**
   * The boundary's bounding box, from the print `printBounds` asks for. Absent without that print;
   * present for a ref that exists but mapped to no area, since the print reads the element itself.
   */
  bounds?: OverpassBounds;
  /**
   * The matching features: everything after the `out count;` sentinel except the `scope` print.
   * The bounds print comes before the sentinel, so it never lands here, while a feature carrying
   * the boundary's own id after it does.
   */
  elements: OverpassElement[];
};
