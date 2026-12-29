/**
 * @fileoverview Shared great-circle distance and polygon containment helpers for
 * Overpass nearby ranking and Nominatim reverse-geocode distance calculation.
 * @module services/geo-distance
 */

/** A WGS84 latitude/longitude point. */
export interface GeoPoint {
  lat: number;
  lon: number;
}

/** A vertex run whose nulls mark clipped segment breaks. */
export type GeoPath = (GeoPoint | null)[];

/**
 * Great-circle distance in meters between two WGS84 coordinates (haversine).
 * Accurate to well within a meter at the ≤50km radius nearby searches support —
 * no need for geodesic (Vincenty) precision.
 */
export function haversineMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const earthRadiusMeters = 6_371_000;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * earthRadiusMeters * Math.asin(Math.sqrt(h));
}

/** A longitude offset folded into (-180, 180], so a feature across the antimeridian stays near. */
function lonOffset(lon: number, from: number): number {
  const delta = (((lon - from) % 360) + 360) % 360;
  return delta > 180 ? delta - 360 : delta;
}

/** Each pair of adjacent printed vertices: a real segment, since a clip nulls whole segments. */
function* segmentsOf(paths: GeoPath[]): Generator<[GeoPoint, GeoPoint]> {
  for (const path of paths) {
    for (let i = 0; i + 1 < path.length; i++) {
      const [a, b] = [path[i], path[i + 1]];
      if (a && b) yield [a, b];
    }
  }
}

/**
 * Great-circle meters from `point` to the nearest vertex or segment across `paths`,
 * undefined when no vertices are present. Each segment's nearest point is located in an
 * equirectangular plane around `point` and measured with haversine, so the plane's scale
 * error only moves the point along the segment: the distance is never below the true one,
 * and exceeds it by a few metres at most, near a pole. A segment more than 180° of
 * longitude long relative to `point` lies on the far side of the globe and is skipped;
 * its ends still count.
 */
export function nearestMeters(paths: GeoPath[], point: GeoPoint): number | undefined {
  const xScale = Math.cos((point.lat * Math.PI) / 180);
  let best: number | undefined;
  const consider = (lat: number, lon: number) => {
    const meters = haversineMeters(point.lat, point.lon, lat, lon);
    if (best === undefined || meters < best) best = meters;
  };
  for (const path of paths) {
    for (const vertex of path) {
      if (vertex) consider(vertex.lat, vertex.lon);
    }
  }
  for (const [a, b] of segmentsOf(paths)) {
    const ax = lonOffset(a.lon, point.lon);
    const bx = lonOffset(b.lon, point.lon);
    if (Math.abs(bx - ax) > 180) continue;
    const [px, py] = [ax * xScale, a.lat - point.lat];
    const [dx, dy] = [(bx - ax) * xScale, b.lat - a.lat];
    const lengthSquared = dx * dx + dy * dy;
    if (lengthSquared === 0) continue;
    const t = Math.min(1, Math.max(0, -(px * dx + py * dy) / lengthSquared));
    consider(a.lat + t * (b.lat - a.lat), point.lon + ax + t * (bx - ax));
  }
  return best;
}

/**
 * Whether the northward ray from `point` crosses the printed segments an odd number of times.
 * A vertex on the point's meridian counts as west of it, so a ray through a vertex crosses
 * the two segments meeting there once or not at all, as the polygon's shape decides.
 */
export function rayParityInside(paths: GeoPath[], point: GeoPoint): boolean {
  let crossings = 0;
  for (const [a, b] of segmentsOf(paths)) {
    const ax = lonOffset(a.lon, point.lon);
    const bx = lonOffset(b.lon, point.lon);
    if (ax > 0 === bx > 0 || Math.abs(bx - ax) > 180) continue;
    const crossingLat = a.lat + ((0 - ax) * (b.lat - a.lat)) / (bx - ax);
    if (crossingLat > point.lat) crossings++;
  }
  return crossings % 2 === 1;
}

/** Converts a GeoJSON `[lon, lat, ...?]` position to a WGS84 point, or `null` if invalid. */
function toGeoPoint(pos: unknown): GeoPoint | null {
  if (!Array.isArray(pos) || pos.length < 2) return null;
  const lon = pos[0];
  const lat = pos[1];
  if (typeof lon !== 'number' || typeof lat !== 'number') return null;
  if (!Number.isFinite(lon) || !Number.isFinite(lat)) return null;
  return { lat, lon };
}

/** Converts a GeoJSON coordinate array into a `GeoPath`, returning `null` if no position is valid. */
function toGeoPath(coords: unknown): GeoPath | null {
  if (!Array.isArray(coords)) return null;
  const path: GeoPath = [];
  let hasPoint = false;
  for (const pos of coords) {
    const pt = toGeoPoint(pos);
    if (pt) hasPoint = true;
    path.push(pt);
  }
  return hasPoint ? path : null;
}

/** Converts an array of GeoJSON coordinate arrays into non-empty `GeoPath`s. */
function toGeoPaths(list: unknown): GeoPath[] {
  if (!Array.isArray(list)) return [];
  const paths: GeoPath[] = [];
  for (const item of list) {
    const path = toGeoPath(item);
    if (path) paths.push(path);
  }
  return paths;
}

/**
 * RFC 7946 linear ring check: at least 4 contiguous finite positions whose first and last
 * match. Prevents ray-parity containment from firing on degenerate or broken open lines.
 */
function isClosedRing(path: GeoPath): boolean {
  if (path.length < 4 || path.some((v) => v === null)) return false;
  const first = path[0];
  const last = path.at(-1);
  return first != null && last != null && first.lat === last.lat && first.lon === last.lon;
}

/**
 * Distance from `point` to one GeoJSON Polygon's rings `[outerRing, ...holeRings]`.
 * Passing all closed rings together to `rayParityInside` yields odd crossings inside the
 * outer ring outside holes (returning `0`), and even crossings inside an interior hole
 * (falling through to `nearestMeters`, which measures to the hole boundary).
 */
function polygonDistanceMeters(coords: unknown, point: GeoPoint): number | undefined {
  const rings = toGeoPaths(coords);
  if (rings.length === 0) return undefined;
  const closedRings = rings.filter(isClosedRing);
  if (closedRings.length > 0 && rayParityInside(closedRings, point)) return 0;
  return nearestMeters(rings, point);
}

/** Distance from `point` to a single non-collection GeoJSON geometry's coordinates. */
function geometryDistanceMeters(
  type: unknown,
  coordinates: unknown,
  point: GeoPoint,
): number | undefined {
  switch (type) {
    case 'Point': {
      const pt = toGeoPoint(coordinates);
      return pt ? haversineMeters(point.lat, point.lon, pt.lat, pt.lon) : undefined;
    }
    case 'MultiPoint': {
      if (!Array.isArray(coordinates)) return undefined;
      let best: number | undefined;
      for (const pos of coordinates) {
        const pt = toGeoPoint(pos);
        if (!pt) continue;
        const meters = haversineMeters(point.lat, point.lon, pt.lat, pt.lon);
        if (best === undefined || meters < best) best = meters;
      }
      return best;
    }
    case 'LineString': {
      const path = toGeoPath(coordinates);
      return path ? nearestMeters([path], point) : undefined;
    }
    case 'MultiLineString': {
      const paths = toGeoPaths(coordinates);
      return paths.length > 0 ? nearestMeters(paths, point) : undefined;
    }
    case 'Polygon':
      return polygonDistanceMeters(coordinates, point);
    case 'MultiPolygon': {
      if (!Array.isArray(coordinates)) return undefined;
      let best: number | undefined;
      // Check each polygon independently so touching or overlapping polygons never flip parity.
      for (const polygon of coordinates) {
        const meters = polygonDistanceMeters(polygon, point);
        if (meters === 0) return 0;
        if (meters !== undefined && (best === undefined || meters < best)) best = meters;
      }
      return best;
    }
    default:
      return undefined;
  }
}

/**
 * Great-circle meters from `point` to the nearest point of a GeoJSON geometry object,
 * returning `0` when `point` lies inside a `Polygon` or `MultiPolygon` (excluding interior
 * hole rings) and never `0` inside a closed `LineString` or `MultiLineString` unless `point`
 * lies on a segment. Handles all 7 GeoJSON geometry types, ignores optional 3rd altitude
 * coordinates, walks nested `GeometryCollection`s iteratively, and returns `undefined` when
 * `geojson` is absent, unknown, or carries no valid finite coordinates.
 */
export function geoJsonDistanceMeters(geojson: unknown, point: GeoPoint): number | undefined {
  const stack: unknown[] = [geojson];
  const seen = new WeakSet<object>();
  let best: number | undefined;

  while (stack.length > 0) {
    const node = stack.pop();
    if (typeof node !== 'object' || node === null || Array.isArray(node)) continue;
    if (seen.has(node)) continue;
    seen.add(node);

    const { type, coordinates, geometries } = node as {
      type?: unknown;
      coordinates?: unknown;
      geometries?: unknown;
    };

    if (type === 'GeometryCollection') {
      if (Array.isArray(geometries)) {
        for (const member of geometries) stack.push(member);
      }
      continue;
    }

    const meters = geometryDistanceMeters(type, coordinates, point);
    if (meters === 0) return 0;
    if (meters !== undefined && (best === undefined || meters < best)) best = meters;
  }

  return best;
}
