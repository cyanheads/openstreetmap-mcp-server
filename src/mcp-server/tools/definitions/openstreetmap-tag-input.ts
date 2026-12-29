/**
 * @fileoverview Shared tag input validation and resolution for Overpass convenience tools.
 * @module mcp-server/tools/definitions/openstreetmap-tag-input
 */

import type { OverpassTagFilter } from '@/services/overpass/types.js';

/** Resolved primary tag and any additional filters, all ANDed in input order. */
export type ResolvedTag = OverpassTagFilter & { filters?: OverpassTagFilter[] };

/**
 * JSON-Schema fragment naming the two valid tag modes, attached to a tool's input
 * object with Zod's `.meta()`. Metadata keys pass through JSON-Schema conversion
 * verbatim, so this lands in the advertised `inputSchema` as a sibling of `type`,
 * `properties`, and `required` — the surface an argument generator reads.
 *
 * `anyOf` over required-sets rules out a call carrying no primary tag at all.
 * `tag_key` alone is a key-existence query. The fragment does NOT express
 * mutual exclusivity — `amenity` sent alongside `tag_key`/`tag_value` still satisfies the
 * first branch, and encoding that needs nested `not` subschemas that generators handle
 * poorly. Nothing here is enforced by Zod at call time either: `resolveTagInput` stays the
 * only enforcement point, and it is what rejects every case, `both` included.
 *
 * Each branch carries its own `type: 'object'` because Gemini rejects an anyOf branch
 * without one ("reference to undefined schema"); `lint:mcp` enforces it as schema-anyof-needs-type.
 *
 * Attach it to an input that already declares `.strict()`. `tool()` strictens a default-mode
 * input itself, and Zod's `.strict()` returns a fresh instance absent from the metadata
 * registry, so metadata attached first never reaches the advertised schema.
 */
const TAG_MODE_REQUIRED_SETS: readonly (readonly string[])[] = [['amenity'], ['tag_key']];

export const TAG_MODE_SCHEMA_META = {
  anyOf: TAG_MODE_REQUIRED_SETS.map((required) => ({ type: 'object', required: [...required] })),
};

/**
 * `TAG_MODE_SCHEMA_META` for a tool that carries a second mode dimension of its own —
 * openstreetmap_query_bbox's four corner fields versus its `within` boundary ref.
 *
 * Crosses the caller's required-sets with the tag modes rather than replacing them, so
 * every advertised branch names both a spatial scope and a primary tag and no combination
 * silently drops one. Same constraints as the constant above: every field stays in root
 * `properties`, each branch carries its own `type: 'object'`, and nothing here is enforced
 * by Zod — the handler's resolvers remain the only enforcement point.
 */
export function crossTagModes(scopeModes: readonly (readonly string[])[]): {
  anyOf: { type: string; required: string[] }[];
} {
  return {
    anyOf: scopeModes.flatMap((scope) =>
      TAG_MODE_REQUIRED_SETS.map((tag) => ({ type: 'object', required: [...scope, ...tag] })),
    ),
  };
}

/** Why the primary tag or an additional filter was rejected. */
export type TagInputError =
  'both' | 'neither' | 'blank' | 'duplicate_key' | 'invalid_chars' | 'list_item_without_value';

/** How a supplied value matches: the whole tag value, or one item of a semicolon list. */
export type TagMatchMode = 'exact' | 'list_item';

/**
 * The primary features of the OSM wiki's Map features page. Defined here and re-exported by
 * `openstreetmap-tag-hint.ts` so both tag resolution (#152) and retry hints (#124) share one
 * allowlist without a circular import.
 *
 * Values under these keys are lowercase with underscores — across the 999 most-used `amenity`
 * and `shop` values on taginfo, under 0.01% of uses carry an uppercase letter or a space — and
 * `*` is how OSM writes key existence for them. Free-text keys (`name`, `brand`, `operator`,
 * `ref`, `addr:*`) are case-sensitive and can legitimately carry a literal `*`, so any key
 * outside this set keeps `*` literal and draws no spelling or joined-value hint.
 */
export const PRIMARY_FEATURE_KEYS: ReadonlySet<string> = new Set([
  'aerialway',
  'aeroway',
  'amenity',
  'barrier',
  'boundary',
  'building',
  'craft',
  'emergency',
  'geological',
  'healthcare',
  'highway',
  'historic',
  'landuse',
  'leisure',
  'man_made',
  'military',
  'natural',
  'office',
  'place',
  'power',
  'public_transport',
  'railway',
  'route',
  'shop',
  'telecom',
  'tourism',
  'water',
  'waterway',
]);

/**
 * Overpass QL structural metacharacters rejected in convenience-tool tag keys.
 *
 * The convenience tools interpolate the resolved key into `["key"]`, `["key"="value"]`, or
 * `["key"~"..."]`. `"` and `\` can break out of or alter escapes inside the quoted string;
 * `[` `]` `;` `(` `)` are kept disallowed on keys so malformed key syntax fails fast rather
 * than degrading into a zero-result match.
 */
const TAG_KEY_METACHAR_PATTERN = /["\\[\];()]/;

/**
 * Characters rejected in exact tag values (`amenity`, `tag_value`, `filters[].value` without
 * `list_item`). Inside a quoted Overpass QL equality string (`["key"="value"]`), only `"` and
 * `\` can break out of the string or alter escape parsing; `( ) [ ] ;` are inert and occur in
 * real OSM values such as `name="HEYTEA (South Lake Union)"`, `cuisine="pizza;italian"`, and
 * multi-part `opening_hours` (#153).
 */
const EXACT_VALUE_METACHAR_PATTERN = /["\\]/;

/**
 * Characters rejected in `list_item` tag values: `"` and `\` (quoted QL string delimiters) plus
 * `;` (the semicolon list separator being split on). `( ) [ ]` are accepted and escaped as
 * literals by `qlRegexLiteral` before reaching Overpass's POSIX ERE engine (#153).
 */
const LIST_ITEM_VALUE_METACHAR_PATTERN = /["\\;]/;

/**
 * Validate the mutually-exclusive amenity / tag_key modes and their additional filters.
 * Omitted or blank values mean key existence (`tagValue` omitted); blank filter keys are
 * rejected. Duplicate trimmed keys are rejected across the whole chain, including the primary tag.
 * Values are trimmed on resolution, not just for the presence check: Overpass matches tag values
 * exactly, so a padded value interpolated into `["key"="value"]` matches nothing while looking
 * like a geographic miss. Trimming runs before blank/wildcard normalization and metacharacter
 * checks, so `" * "` reads as `*`, `" \t "` reads as omitted, and whitespace around a metacharacter
 * is still rejected.
 *
 * After trimming, an empty `tag_value` or `filters[].value` resolves to key existence (`tagValue`
 * omitted, #156). `*` on `amenity` or on `tag_value` / `filters[].value` under an exact lowercase
 * key in {@link PRIMARY_FEATURE_KEYS} also resolves to key existence and drops `list_item` on that
 * entry (#152); `tag_value_match: "list_item"` beside the `amenity` shortcut stays rejected before
 * value inspection. Non-primary keys keep `*` literal.
 *
 * Per-context metacharacter checks (#153) run on the resolved key/value: keys disallow
 * `" \ [ ] ; ( )`, exact values disallow `"` and `\`, and `list_item` values disallow `"`,
 * `\`, and `;` (with `( ) [ ]` escaped later for the regex).
 *
 * A `list_item` mode lands on the resolved filter; `exact` is dropped, so an explicit exact
 * resolves to exactly what a legacy call did. A list-item match with no value — on key
 * existence (omitted or blank value), or on the amenity shortcut, which takes no mode — is
 * rejected rather than silently read as exact.
 */
export function resolveTagInput(input: {
  amenity?: string | undefined;
  tag_key?: string | undefined;
  tag_value?: string | undefined;
  tag_value_match?: TagMatchMode | undefined;
  filters?:
    | { key: string; value?: string | undefined; match?: TagMatchMode | undefined }[]
    | undefined;
}): ResolvedTag | { error: TagInputError } {
  const hasAmenity = Boolean(input.amenity?.trim());
  const hasTagKey = Boolean(input.tag_key?.trim());
  const hasTagValue = Boolean(input.tag_value?.trim());

  if (hasAmenity && (hasTagKey || hasTagValue)) return { error: 'both' };
  if (!hasAmenity && !hasTagKey) return { error: 'neither' };
  if (hasAmenity && input.tag_value_match === 'list_item') {
    return { error: 'list_item_without_value' };
  }

  const tagKey = hasAmenity ? 'amenity' : (input.tag_key ?? '').trim();
  const tagValue = (hasAmenity ? input.amenity : input.tag_value)?.trim();
  const primary = resolveEntry(tagKey, tagValue, hasAmenity ? undefined : input.tag_value_match);
  const filters = (input.filters ?? []).map(({ key, value, match }) =>
    resolveEntry(key.trim(), value?.trim(), match),
  );

  const keys = new Set<string>();
  for (const tag of [primary, ...filters]) {
    if (!tag.tagKey) return { error: 'blank' };
    if (tag.match === 'list_item' && tag.tagValue === undefined) {
      return { error: 'list_item_without_value' };
    }
    const valuePattern =
      tag.match === 'list_item' ? LIST_ITEM_VALUE_METACHAR_PATTERN : EXACT_VALUE_METACHAR_PATTERN;
    if (
      TAG_KEY_METACHAR_PATTERN.test(tag.tagKey) ||
      (tag.tagValue !== undefined && valuePattern.test(tag.tagValue))
    ) {
      return { error: 'invalid_chars' };
    }
    if (keys.has(tag.tagKey)) return { error: 'duplicate_key' };
    keys.add(tag.tagKey);
  }

  return { ...primary, ...(filters.length ? { filters } : {}) };
}

/**
 * Resolves one trimmed tag entry: an empty value becomes key existence (`tagValue` omitted, #156),
 * `*` under an exact lowercase primary feature key becomes key existence (dropping `list_item`,
 * #152), while every other entry keeps its value and `list_item` mode (`exact` stays implicit).
 */
function resolveEntry(
  tagKey: string,
  tagValue: string | undefined,
  match: TagMatchMode | undefined,
): OverpassTagFilter {
  const value = tagValue || undefined;
  if (value === '*' && PRIMARY_FEATURE_KEYS.has(tagKey)) {
    return { tagKey };
  }
  return {
    tagKey,
    ...(value !== undefined ? { tagValue: value } : {}),
    ...(match === 'list_item' ? { match } : {}),
  };
}

/**
 * The resolved chain as the caller-facing `effectiveTag` echo: `key=value` for equality,
 * `key∋value` for list-item membership, `key` alone for existence, in input order. Every
 * notice that names the filter is built from this string, so it describes the emitted QL.
 */
export function describeTagChain(resolved: ResolvedTag): string {
  return [resolved, ...(resolved.filters ?? [])]
    .map(({ tagKey, tagValue, match }) =>
      tagValue === undefined ? tagKey : `${tagKey}${match === 'list_item' ? '∋' : '='}${tagValue}`,
    )
    .join(', ');
}

/** Human-readable message for each resolveTagInput error variant, shared by both convenience tools. */
export function invalidTagMessage(error: TagInputError): string {
  switch (error) {
    case 'both':
      return 'Cannot combine amenity with tag_key/tag_value.';
    case 'neither':
      return 'Provide either amenity or tag_key; omit tag_value for a key-existence query.';
    case 'blank':
      return 'Filter keys must not be blank.';
    case 'duplicate_key':
      return 'Each tag key must be unique across the primary tag and filters after trimming.';
    case 'invalid_chars':
      return 'Tag key or value contains disallowed Overpass QL metacharacters: keys disallow " \\ [ ] ; ( ); exact values disallow " and \\; list_item values disallow ", \\, and ;. Use openstreetmap_query_raw for arbitrary Overpass QL.';
    case 'list_item_without_value':
      return 'A list_item match needs a value to match: pair it with tag_value or a filter value. The amenity shortcut takes no match mode; use tag_key "amenity" with tag_value instead.';
  }
}
