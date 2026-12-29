/**
 * @fileoverview The name-search hint an exact-name filter that matched nothing adds to `notice`
 * on openstreetmap_query_nearby and openstreetmap_query_bbox (#136). OSM names carry branch
 * suffixes, punctuation, and their own casing, so `name=Dick's Drive-In` misses
 * `Dick's Drive-In - Queen Anne`; the hint prints a name search over the same scope as calls
 * that run as printed: openstreetmap_search_places arguments, and an openstreetmap_query_raw
 * query matching the value case-insensitively anywhere in the name, folding apostrophe,
 * dash/space, and accented-letter variants (#154). A boundary too large for that query to run is
 * searched over its bounding box instead (#143).
 * @module mcp-server/tools/definitions/openstreetmap-name-hint
 */

import { qlRegexLiteral } from '@/services/overpass/overpass-ql.js';
import type {
  OverpassAreaRef,
  OverpassBounds,
  OverpassTagFilter,
} from '@/services/overpass/types.js';
import type { ResolvedTag } from './openstreetmap-tag-input.js';

type Box = { south: number; west: number; north: number; east: number };
type Radius = { lat: number; lon: number; radiusMeters: number };

/**
 * Where the call searched: four corners as given, a radius around a point, or a boundary with
 * the bounding box its query printed, when it printed one (#143).
 */
export type NameHintScope =
  { box: Box } | Radius | { areaRef: OverpassAreaRef; bounds?: OverpassBounds };

/** Meters per degree of arc on the 6,371 km sphere, the figure a radius's box is drawn with. */
const METERS_PER_DEGREE = 111_195;

/** No route line can carry a line break: each must stand on a line of its own. */
const LINE_BREAK = /[\r\n]/;

/** An exact match on `name` or a `name:*` key whose key and value fit on one line. */
function isExactName(tag: OverpassTagFilter): tag is OverpassTagFilter & { tagValue: string } {
  return (
    tag.tagValue !== undefined &&
    tag.match !== 'list_item' &&
    (tag.tagKey === 'name' || tag.tagKey.startsWith('name:')) &&
    !LINE_BREAK.test(tag.tagKey) &&
    !LINE_BREAK.test(tag.tagValue)
  );
}

/**
 * The first exact `name` / `name:*` entry in the chain, the one {@link nameSearchHint} names, else
 * `undefined`. openstreetmap_query_bbox asks for a boundary's bounds exactly when there is one.
 */
export function exactNameEntry(
  resolved: ResolvedTag,
): (OverpassTagFilter & { tagValue: string }) | undefined {
  return [resolved, ...(resolved.filters ?? [])].find(isExactName);
}

const floor4 = (deg: number) => Math.floor(deg * 1e4) / 1e4;
const ceil4 = (deg: number) => Math.ceil(deg * 1e4) / 1e4;

/**
 * Apostrophe variants folded in the printed name-search regex (#154): ASCII apostrophe, curly
 * single quotes, modifier letter apostrophe, grave accent, and acute accent. None is an ERE
 * special or a QL quote/backslash.
 */
const APOSTROPHE_GROUP = "('|‘|’|ʼ|`|´)";

/**
 * Dash and space variants folded in the printed name-search regex (#154): ASCII space, NBSP,
 * narrow NBSP, hyphen-minus, U+2010–U+2015 hyphens/dashes, and U+2212 minus sign. None is an ERE
 * special outside `[...]` or a QL quote/backslash.
 */
const DASH_SPACE_GROUP = '( |\u00A0|\u202F|-|\u2010|\u2011|\u2012|\u2013|\u2014|\u2015|\u2212)';

const COMBINING_DIACRITIC_RE = /[\u0300-\u036f]/g;
const UNICODE_LETTER_RE = /^\p{L}$/u;
const UNICODE_MARK_RE = /^\p{M}$/u;

/** Maximum consecutive combining marks (`\p{M}`) admitted to `normalize('NFC')` (Unicode stream-safe limit). */
const MAX_COMBINING_MARK_RUN = 30;

function hasLongCombiningMarkRun(value: string): boolean {
  let run = 0;
  for (let i = 0; i < value.length; ) {
    const code = value.charCodeAt(i);
    if (code < 0x0300) {
      run = 0;
      i++;
      continue;
    }
    const cp = value.codePointAt(i);
    const width = cp !== undefined && cp > 0xffff ? 2 : 1;
    const isMark =
      isCombiningDiacritic(code) ||
      UNICODE_MARK_RE.test(width === 2 ? value.slice(i, i + 2) : value.charAt(i));
    if (isMark) {
      run++;
      if (run > MAX_COMBINING_MARK_RUN) return true;
    } else {
      run = 0;
    }
    i += width;
  }
  return false;
}

function isApostropheCode(code: number): boolean {
  return (
    code === 0x0027 ||
    code === 0x2018 ||
    code === 0x2019 ||
    code === 0x02bc ||
    code === 0x0060 ||
    code === 0x00b4
  );
}

function isDashOrSpaceCode(code: number): boolean {
  return (
    code === 0x0020 ||
    code === 0x00a0 ||
    code === 0x202f ||
    code === 0x002d ||
    (code >= 0x2010 && code <= 0x2015) ||
    code === 0x2212
  );
}

function isCombiningDiacritic(code: number): boolean {
  return code >= 0x0300 && code <= 0x036f;
}

function isAsciiLetter(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

/**
 * NFC-normalizes a validated tag value (within the 30 consecutive combining-mark limit) and builds
 * the printed Overpass ERE in one linear pass (#154): literal runs escape ERE specials via
 * {@link qlRegexLiteral}, while apostrophe variants, dash/space variants, and NFC
 * `\p{L}[\u0300-\u036f]*` accented-letter clusters expand to ERE alternation groups without
 * escaping the added groups. Values carrying more than 30 consecutive combining marks bypass
 * `normalize('NFC')` and return {@link qlRegexLiteral} directly. Scoping accents to letter
 * clusters whose NFD strips `U+0300–U+036F` marks to a non-empty base differing from NFD leaves
 * non-letters (`≠`), Hangul (`한`), Japanese dakuten (`が`), and standalone combining marks
 * untouched.
 */
function foldNameRegex(value: string): string {
  if (hasLongCombiningMarkRun(value)) return qlRegexLiteral(value);
  const nfc = value.normalize('NFC');
  const len = nfc.length;
  let parts: string[] | undefined;
  let letterFoldCache: Map<string, string | null> | undefined;
  let chunkStart = 0;
  let i = 0;

  const pushFolded = (replacement: string, nextIndex: number) => {
    parts ??= [];
    if (i > chunkStart) parts.push(qlRegexLiteral(nfc.slice(chunkStart, i)));
    parts.push(replacement);
    i = nextIndex;
    chunkStart = nextIndex;
  };

  while (i < len) {
    const code = nfc.charCodeAt(i);
    if (isApostropheCode(code)) {
      pushFolded(APOSTROPHE_GROUP, i + 1);
      continue;
    }
    if (isDashOrSpaceCode(code)) {
      pushFolded(DASH_SPACE_GROUP, i + 1);
      continue;
    }
    if (code < 0x80) {
      if (isAsciiLetter(code) && i + 1 < len && isCombiningDiacritic(nfc.charCodeAt(i + 1))) {
        let end = i + 2;
        while (end < len && isCombiningDiacritic(nfc.charCodeAt(end))) end++;
        pushFolded(`(${nfc.slice(i, end)}|${nfc.charAt(i)})`, end);
        continue;
      }
      i++;
      continue;
    }

    const cp = nfc.codePointAt(i);
    const charWidth = cp !== undefined && cp > 0xffff ? 2 : 1;
    const baseChar = charWidth === 2 ? nfc.slice(i, i + 2) : nfc.charAt(i);
    if (!UNICODE_LETTER_RE.test(baseChar)) {
      i += charWidth;
      continue;
    }

    let end = i + charWidth;
    while (end < len && isCombiningDiacritic(nfc.charCodeAt(end))) end++;
    const cluster = nfc.slice(i, end);
    letterFoldCache ??= new Map();
    let folded = letterFoldCache.get(cluster);
    if (folded === undefined) {
      const nfd = cluster.normalize('NFD');
      const stripped = nfd.replace(COMBINING_DIACRITIC_RE, '');
      folded =
        stripped !== nfd && stripped.length > 0
          ? `(${cluster}|${stripped.normalize('NFC')})`
          : null;
      letterFoldCache.set(cluster, folded);
    }
    if (folded !== null) {
      pushFolded(folded, end);
      continue;
    }
    i = end;
  }

  if (!parts) return qlRegexLiteral(nfc);
  if (chunkStart < len) parts.push(qlRegexLiteral(nfc.slice(chunkStart)));
  return parts.join('');
}

function roundedViewbox(bounds: OverpassBounds): Box | undefined {
  if (bounds.minlon > bounds.maxlon) return undefined;
  const box = {
    west: floor4(bounds.minlon),
    south: floor4(bounds.minlat),
    east: ceil4(bounds.maxlon),
    north: ceil4(bounds.maxlat),
  };
  return box.west < box.east && box.south < box.north ? box : undefined;
}

/**
 * The box holding a radius: latitude ± r / 111,195 m and longitude ± r / (111,195 m × cos lat),
 * rounded outward to 4 decimals, latitude clamped at ±90°. A band that reaches a pole holds every
 * meridian, so it spans every longitude; one that stops short never does, its half width staying
 * under 90° for any radius the tools admit. An edge past ±180° wraps, leaving west > east: a box
 * that crosses the antimeridian, as Overpass reads it.
 */
function radiusBox({ lat, lon, radiusMeters }: Radius): Box {
  const halfHeight = radiusMeters / METERS_PER_DEGREE;
  const south = Math.max(-90, floor4(lat - halfHeight));
  const north = Math.min(90, ceil4(lat + halfHeight));
  if (south === -90 || north === 90) return { south, west: -180, north, east: 180 };
  const halfWidth = halfHeight / Math.cos((lat * Math.PI) / 180);
  const west = lon - halfWidth;
  const east = lon + halfWidth;
  return {
    south,
    west: floor4(west < -180 ? west + 360 : west),
    north,
    east: ceil4(east > 180 ? east - 360 : east),
  };
}

/**
 * Square degrees (height × width) under which Overpass reads a box before it applies the tag
 * filter: `Bbox_Constraint::delivers_data` in its source tests
 * `(north - south) * abs(east - west) < 1.0`. At or over that the filter runs first, and a regex
 * over every `name` in the database runs out the timeout however little the box holds, as a
 * 2 km radius at the pole did (0.036° × 360°).
 */
const RAW_ROUTE_BOX_LIMIT_SQ_DEG = 1;

/**
 * The most index blocks a `map_to_area` area can use and still be read before the tag filter:
 * `Area_Constraint::delivers_data` in Overpass's source sums the blocks the input areas use and
 * prefers their ranges at 12 or fewer. Past that the filter runs first, and a regex over every
 * `name` in the database runs out the timeout, as the raw query inside Washington state did.
 */
const AREA_BLOCK_LIMIT = 12;

/** Overpass's integer coordinate unit, 1e-7°, and the side of an index block in those units. */
const UNITS_PER_DEGREE = 1e7;
const BLOCK_UNITS = 2 ** 20;

/**
 * Overpass index blocks the bounds cover, each 2²⁰ of its 1e-7° units (0.1048576°) on a side: block
 * rows `⌊(lat + 91) × 10⁷ / 2²⁰⌋` from `minlat` to `maxlat` times block columns `⌊lon × 10⁷ / 2²⁰⌋`
 * from `minlon` to `maxlon`, inclusive, each side of the antimeridian counted on its own when
 * `minlon` is greater than `maxlon`. A coordinate is rounded to the 1e-7° grid first, as Overpass
 * stores it. An area uses no block outside its bounds, so this is the most it can use. Exported for
 * unit testing.
 */
export function areaIndexBlocks({ minlat, minlon, maxlat, maxlon }: OverpassBounds): number {
  const block = (units: number) => Math.floor(Math.round(units) / BLOCK_UNITS);
  const row = (lat: number) => block((lat + 91) * UNITS_PER_DEGREE);
  const col = (lon: number) => block(lon * UNITS_PER_DEGREE);
  const span = (west: number, east: number) => col(east) - col(west) + 1;
  const cols = minlon > maxlon ? span(minlon, 180) + span(-180, maxlon) : span(minlon, maxlon);
  return (row(maxlat) - row(minlat) + 1) * cols;
}

/**
 * The hint for the first exact `name` / `name:*` entry in the chain, else `undefined`: a sentence,
 * then each route on a line of its own, which the notice renderer prints as one code span. The
 * search route carries the value as sent; the raw route escapes its ERE specials as the list-item
 * match does and folds apostrophe, dash/space, and accented-letter variants (#154). A box that
 * crosses the antimeridian or has zero width, which Nominatim's viewbox cannot carry, gets the
 * raw route alone. Overpass measures a box whose west is greater than its east by the distance
 * between the two, nearly 360°, so a crossing box is searched as one box per side of the
 * antimeridian. A box at or past {@link RAW_ROUTE_BOX_LIMIT_SQ_DEG} gets the search route alone,
 * and a crossing box with a side that large gets no hint: neither route would run.
 *
 * A boundary whose bounds cover at most {@link AREA_BLOCK_LIMIT} index blocks gets both the search
 * route (over its bounds rounded outward, noting it can include matches just outside the boundary)
 * and the area-scoped raw route when non-crossing bounds exist and round to a valid viewbox
 * (`west < east && south < north`), else the raw route alone (#143, #154). Past that limit it gets
 * the search route alone over its bounds rounded outward, and none for bounds that cross the
 * antimeridian. The tag validator has already rejected `"` and `\`, so the value cannot close the
 * QL string it is printed in.
 */
export function nameSearchHint(resolved: ResolvedTag, scope: NameHintScope): string | undefined {
  const entry = exactNameEntry(resolved);
  if (!entry) return;
  const { tagKey, tagValue } = entry;
  const filter = `nwr["${tagKey}"~"${foldNameRegex(tagValue)}",i]`;
  const lead = `Exact equality on ${tagKey} compares the whole value, case-sensitively.`;
  const rawOnly = (scoped: string) =>
    `${lead} Match the value anywhere in ${tagKey}, in any case, with openstreetmap_query_raw and this query:\n[out:json][timeout:25];${scoped}out center tags;`;
  const searchArgs = ({ west, south, east, north }: Box) =>
    JSON.stringify({ query: tagValue, viewbox: { west, south, east, north }, bounded: true });
  const searchOnly = (viewbox: Box) =>
    `${lead} Search by name with openstreetmap_search_places and these arguments:\n${searchArgs(viewbox)}`;
  if ('areaRef' in scope) {
    const { areaRef, bounds } = scope;
    const viewbox = bounds ? roundedViewbox(bounds) : undefined;
    if (!bounds || areaIndexBlocks(bounds) <= AREA_BLOCK_LIMIT) {
      const scoped = `${areaRef.kind === 'relation' ? 'rel' : 'way'}(${areaRef.osmId});map_to_area->.a;${filter}(area.a);`;
      return viewbox
        ? `${lead} Search by name with openstreetmap_search_places and these arguments (its viewbox can include matches just outside the boundary), or match the value anywhere in ${tagKey}, in any case, with openstreetmap_query_raw and this query:\n${searchArgs(viewbox)}\n[out:json][timeout:25];${scoped}out center tags;`
        : rawOnly(scoped);
    }
    return viewbox ? searchOnly(viewbox) : undefined;
  }
  const box = 'box' in scope ? scope.box : radiusBox(scope);
  const { west, south, east, north } = box;
  const sides =
    west > east
      ? [
          { west, east: 180 },
          { west: -180, east },
        ]
      : [{ west, east }];
  const rawRuns = sides.every(
    (side) => (north - south) * (side.east - side.west) < RAW_ROUTE_BOX_LIMIT_SQ_DEG,
  );
  const boxes = sides.map((side) => `${filter}(${south},${side.west},${north},${side.east});`);
  const scoped = boxes.length > 1 ? `(${boxes.join('')});` : boxes.join('');
  if (!(west < east && south < north)) return rawRuns ? rawOnly(scoped) : undefined;
  return rawRuns
    ? `${lead} Search by name with openstreetmap_search_places and these arguments, or match the value anywhere in ${tagKey}, in any case, with openstreetmap_query_raw and this query:\n${searchArgs(box)}\n[out:json][timeout:25];${scoped}out center tags;`
    : searchOnly(box);
}
