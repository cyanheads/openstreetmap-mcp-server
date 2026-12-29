/**
 * @fileoverview Retry hints a resolved tag chain adds to `notice` on
 * openstreetmap_query_nearby and openstreetmap_query_bbox: the conventional spelling when a
 * primary feature key or its value was sent capitalized or spaced (#124), the established tag
 * for a stray or everyday-term `amenity=<v>` (#84, #162), an empty-result explanation when a
 * primary feature key carries a joined value containing `,`, `|`, or `;` (#152), and an
 * empty-result explanation when a non-primary key carries a literal `*` (#158).
 * @module mcp-server/tools/definitions/openstreetmap-tag-hint
 */

import { qlRegexLiteral } from '@/services/overpass/overpass-ql.js';
import type { OverpassTagFilter } from '@/services/overpass/types.js';
import { amenityStrayHint } from './openstreetmap-amenity-strays.js';
import {
  describeTagChain,
  PRIMARY_FEATURE_KEYS,
  type ResolvedTag,
} from './openstreetmap-tag-input.js';

export { PRIMARY_FEATURE_KEYS };

/** Delimiters callers commonly use when trying to combine multiple primary tag values (#152). */
const JOINED_VALUE_PATTERN = /[,|;]/;

/** Line breaks guard the inline regex example so it stays on a single prose line. */
const LINE_BREAK = /[\r\n]/;

/** Lowercase with each whitespace run as `_`; hyphens and other punctuation stay. */
function conventional(text: string): string {
  return text.toLowerCase().replace(/\s+/g, '_');
}

/**
 * The entry as OSM spells it when its key is a primary feature key, else as sent.
 * Joined values carrying `,`, `|`, or `;` keep their value untouched so `amenity: "cafe, restaurant"`
 * does not draw a contradictory `amenity=cafe,_restaurant` spelling hint (#152).
 */
function conventionalEntry(tag: OverpassTagFilter): OverpassTagFilter {
  const tagKey = conventional(tag.tagKey);
  if (!PRIMARY_FEATURE_KEYS.has(tagKey)) return tag;
  return {
    ...tag,
    tagKey,
    ...(tag.tagValue !== undefined && !JOINED_VALUE_PATTERN.test(tag.tagValue)
      ? { tagValue: conventional(tag.tagValue) }
      : {}),
  };
}

/**
 * The retry hint for the chain, else `undefined`. When respelling changes the chain, the hint
 * names the whole respelled chain in `effectiveTag` form, or — when the respelled primary tag
 * is a stray amenity — the stray's own key, so `amenity: "Museum"` takes one retry rather than
 * two; a respelled filter beside a stray primary is left to the next call's hint. A chain
 * already in convention gets the #84 hint or nothing. Advisory: the caller's spelling is what
 * the query matches and what `effectiveTag` echoes.
 */
export function tagRetryHint(resolved: ResolvedTag): string | undefined {
  const { filters, ...primary } = resolved;
  const spelledPrimary = conventionalEntry(primary);
  const spelled: ResolvedTag = {
    ...spelledPrimary,
    ...(filters ? { filters: filters.map(conventionalEntry) } : {}),
  };
  const chain = describeTagChain(spelled);
  // Respelling only ever replaces characters, so the chain reads the same only when unchanged.
  if (chain === describeTagChain(resolved)) return amenityStrayHint(resolved);
  return (
    amenityStrayHint(spelledPrimary, primary) ??
    `OpenStreetMap writes primary feature keys and their values in lowercase with underscores, and tags match exactly; retry with ${chain}.`
  );
}

/**
 * Builds a single-line Overpass QL regex filter example for a joined primary-key value,
 * falling back to the canonical `["amenity"~"^(cafe|restaurant)$"]` example when the value
 * spans lines or yields fewer than two non-empty items.
 */
function joinedRegexExample(tag: OverpassTagFilter & { tagValue: string }): string {
  if (LINE_BREAK.test(tag.tagValue)) return '["amenity"~"^(cafe|restaurant)$"]';
  const parts = tag.tagValue
    .split(JOINED_VALUE_PATTERN)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length < 2) return '["amenity"~"^(cafe|restaurant)$"]';
  const key = conventional(tag.tagKey);
  const alternatives = parts.map((part) => qlRegexLiteral(conventional(part))).join('|');
  return `["${key}"~"^(${alternatives})$"]`;
}

/**
 * Empty-result hint when a primary feature key's value (primary or `filters[]`) carries `,`, `|`,
 * or `;` (#152): explains that it was matched as one literal string and recommends one call per
 * value or `openstreetmap_query_raw` with a regex filter. When `;` appears, also names `list_item`
 * matching (`tag_key: "amenity"` + `tag_value_match: "list_item"` when the caller used the
 * `amenity` shortcut, `tag_value_match: "list_item"` on `tag_key`, or `match: "list_item"` on
 * `filters[]`). Call only on confirmed-empty results.
 */
export function joinedValueHint(
  resolved: ResolvedTag,
  usedAmenityShortcut = false,
): string | undefined {
  const { filters, ...primary } = resolved;
  const joined = [primary, ...(filters ?? [])]
    .map((tag, index) => ({ tag, isPrimary: index === 0 }))
    .filter(
      (entry): entry is { tag: OverpassTagFilter & { tagValue: string }; isPrimary: boolean } =>
        entry.tag.tagValue !== undefined &&
        PRIMARY_FEATURE_KEYS.has(conventional(entry.tag.tagKey)) &&
        JOINED_VALUE_PATTERN.test(entry.tag.tagValue),
    );
  const first = joined[0];
  if (!first) return;

  const labels = joined.map(({ tag }) => describeTagChain(tag)).join(', ');
  const subject =
    joined.length === 1
      ? `${labels} was matched as one literal string.`
      : `${labels} were each matched as one literal string.`;
  const example = joinedRegexExample(first.tag);
  const multi = `To match multiple values, send one call per value or use openstreetmap_query_raw with a regex filter such as ${example}.`;

  const semiPrimary = joined.some((entry) => entry.isPrimary && entry.tag.tagValue.includes(';'));
  const semiFilter = joined.some((entry) => !entry.isPrimary && entry.tag.tagValue.includes(';'));
  const listParts: string[] = [];
  if (semiPrimary) {
    listParts.push(
      usedAmenityShortcut
        ? 'pass one value as tag_value with tag_key "amenity" and tag_value_match "list_item"'
        : 'pass one value with tag_value_match "list_item"',
    );
  }
  if (semiFilter) {
    listParts.push('pass one value with match "list_item" on that filter');
  }
  const semi =
    listParts.length > 0
      ? ` To match one item inside a semicolon-delimited tag, ${listParts.join(' or ')}.`
      : '';
  return `${subject} ${multi}${semi}`;
}

/**
 * Empty-result hint when a non-primary tag (primary or `filters[]`) carries a literal `*`
 * value (#158): explains that `*` was matched literally and tells the caller to omit the value
 * (and `tag_value_match`/`match` when `list_item` was set) to match any value for that key.
 * Skips keys whose conventional spelling is in {@link PRIMARY_FEATURE_KEYS} (such as
 * `Amenity=*`), which draw {@link tagRetryHint} instead. Call only on confirmed-empty results.
 */
export function literalWildcardHint(resolved: ResolvedTag): string | undefined {
  const { filters, ...primary } = resolved;
  const matched = [primary, ...(filters ?? [])]
    .map((tag, index) => ({ tag, isPrimary: index === 0 }))
    .filter(
      (entry): entry is { tag: OverpassTagFilter & { tagValue: '*' }; isPrimary: boolean } =>
        entry.tag.tagValue === '*' && !PRIMARY_FEATURE_KEYS.has(conventional(entry.tag.tagKey)),
    );
  const first = matched[0];
  if (!first) return;

  if (matched.length === 1) {
    const label = describeTagChain(first.tag);
    if (first.tag.match === 'list_item') {
      const fields = first.isPrimary
        ? 'tag_value and tag_value_match'
        : 'value and match on that filter';
      return `${label} was matched as a literal "*"; omit ${fields} to match any ${first.tag.tagKey}.`;
    }
    return `${label} was matched as a literal "*"; omit the value to match any ${first.tag.tagKey}.`;
  }

  const labels = matched.map(({ tag }) => describeTagChain(tag)).join(', ');
  const listFields = [
    ...(matched.some((entry) => entry.isPrimary && entry.tag.match === 'list_item')
      ? ['tag_value_match']
      : []),
    ...(matched.some((entry) => !entry.isPrimary && entry.tag.match === 'list_item')
      ? ['match']
      : []),
  ];
  const dropList =
    listFields.length > 0 ? ` Also omit ${listFields.join(' and ')} where list_item was set.` : '';
  return `${labels} were each matched as a literal "*"; omit their values to match any value for those keys.${dropList}`;
}
