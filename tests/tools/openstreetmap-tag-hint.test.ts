/**
 * @fileoverview Unit tests for the tag retry hint: the conventional spelling of a primary
 * feature key or value sent capitalized or spaced (#124), composed with the stray-amenity
 * lookup (#84).
 * @module tests/tools/openstreetmap-tag-hint.test
 */

import { describe, expect, it } from 'vitest';
import {
  joinedValueHint,
  literalWildcardHint,
  PRIMARY_FEATURE_KEYS,
  tagRetryHint,
} from '@/mcp-server/tools/definitions/openstreetmap-tag-hint.js';
import { resolveTagInput } from '@/mcp-server/tools/definitions/openstreetmap-tag-input.js';

/** The tool input as `resolveTagInput` resolves it, which is what both tools pass in. */
function resolved(input: Parameters<typeof resolveTagInput>[0]) {
  const tag = resolveTagInput(input);
  if ('error' in tag) throw new Error(`fixture rejected: ${tag.error}`);
  return tag;
}

const spelling = (chain: string) =>
  `OpenStreetMap writes primary feature keys and their values in lowercase with underscores, and tags match exactly; retry with ${chain}.`;

describe('PRIMARY_FEATURE_KEYS', () => {
  it('holds exactly the primary features of the OSM wiki Map features page', () => {
    expect([...PRIMARY_FEATURE_KEYS].sort()).toEqual([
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
  });
});

describe('tagRetryHint', () => {
  it.each([
    {
      label: 'a capitalized amenity value',
      input: { amenity: 'Hospital' },
      chain: 'amenity=hospital',
    },
    {
      label: 'a spaced amenity value',
      input: { amenity: 'fast food' },
      chain: 'amenity=fast_food',
    },
    {
      label: 'a whitespace run of tabs and spaces as one underscore',
      input: { amenity: 'Fast \t Food' },
      chain: 'amenity=fast_food',
    },
    {
      label: 'a no-break space',
      input: { tag_key: 'shop', tag_value: 'ice cream' },
      chain: 'shop=ice_cream',
    },
    { label: 'a capitalized key on its own', input: { tag_key: 'Amenity' }, chain: 'amenity' },
    {
      label: 'a capitalized key with a conventional value',
      input: { tag_key: 'Amenity', tag_value: 'hospital' },
      chain: 'amenity=hospital',
    },
    {
      label: 'a spaced key',
      input: { tag_key: 'Public Transport', tag_value: 'Platform' },
      chain: 'public_transport=platform',
    },
    {
      label: 'a list-item match, kept as one',
      input: { tag_key: 'Shop', tag_value: 'Bakery', tag_value_match: 'list_item' as const },
      chain: 'shop∋bakery',
    },
    {
      label: 'a filter entry, with the primary tag as sent',
      input: { tag_key: 'building', filters: [{ key: 'Shop', value: 'Bakery' }] },
      chain: 'building, shop=bakery',
    },
    {
      label: 'the whole chain, leaving free-text keys as sent',
      input: {
        tag_key: 'Amenity',
        tag_value: 'Cafe',
        filters: [{ key: 'brand', value: 'Starbucks' }, { key: 'Name' }, { key: 'Building' }],
      },
      chain: 'amenity=cafe, brand=Starbucks, Name, building',
    },
    {
      label: 'a hyphenated value, keeping the hyphen',
      input: { tag_key: 'shop', tag_value: 'E-Cigarette' },
      chain: 'shop=e-cigarette',
    },
    {
      label: 'an uppercase letter outside ASCII',
      input: { amenity: 'Ñ' },
      chain: 'amenity=ñ',
    },
  ])('names the conventional spelling for $label', ({ input, chain }) => {
    expect(tagRetryHint(resolved(input))).toBe(spelling(chain));
  });

  /** The stray lookup reads the corrected spelling, so the caller gets one retry, not two. */
  it.each([
    {
      label: 'the amenity shortcut',
      input: { amenity: 'Museum' },
      hint: 'In OpenStreetMap this category is tagged tourism=museum, not amenity=Museum; retry with tag_key "tourism" and tag_value "museum".',
    },
    {
      label: 'a capitalized key',
      input: { tag_key: 'Amenity', tag_value: 'museum' },
      hint: 'In OpenStreetMap this category is tagged tourism=museum, not Amenity=museum; retry with tag_key "tourism" and tag_value "museum".',
    },
    {
      label: 'a spaced value',
      input: { amenity: 'Guest House' },
      hint: 'In OpenStreetMap this category is tagged tourism=guest_house, not amenity=Guest House; retry with tag_key "tourism" and tag_value "guest_house".',
    },
    {
      label: 'a list-item match',
      input: { tag_key: 'amenity', tag_value: 'PARK', tag_value_match: 'list_item' as const },
      hint: 'In OpenStreetMap this category is tagged leisure=park, not amenity=PARK; retry with tag_key "leisure" and tag_value "park".',
    },
    {
      label: 'spaced everyday term Gas Station (#162)',
      input: { amenity: 'Gas Station' },
      hint: 'In OpenStreetMap this category is tagged amenity=fuel, not amenity=Gas Station; retry with tag_key "amenity" and tag_value "fuel".',
    },
    {
      label: 'capitalized key with spaced everyday term Gas Station (#162)',
      input: { tag_key: 'Amenity', tag_value: 'Gas Station' },
      hint: 'In OpenStreetMap this category is tagged amenity=fuel, not Amenity=Gas Station; retry with tag_key "amenity" and tag_value "fuel".',
    },
    {
      label: 'spaced British spelling Movie Theatre (#162)',
      input: { amenity: 'Movie Theatre' },
      hint: 'In OpenStreetMap this category is tagged amenity=cinema, not amenity=Movie Theatre; retry with tag_key "amenity" and tag_value "cinema".',
    },
    {
      label: 'capitalized Gym (#162)',
      input: { amenity: 'Gym' },
      hint: 'In OpenStreetMap this category is tagged leisure=fitness_centre, not amenity=Gym; retry with tag_key "leisure" and tag_value "fitness_centre".',
    },
    {
      label: 'capitalized hyphenated Gas-Station (#162)',
      input: { amenity: 'Gas-Station' },
      hint: 'In OpenStreetMap this category is tagged amenity=fuel, not amenity=Gas-Station; retry with tag_key "amenity" and tag_value "fuel".',
    },
    {
      label: 'spaced-hyphen everyday term gas - station (#162)',
      input: { amenity: 'gas - station' },
      hint: 'In OpenStreetMap this category is tagged amenity=fuel, not amenity=gas - station; retry with tag_key "amenity" and tag_value "fuel".',
    },
  ])('names the stray key once when the corrected value is a stray: $label', ({ input, hint }) => {
    expect(tagRetryHint(resolved(input))).toBe(hint);
  });

  it.each([
    {
      input: { amenity: 'gas_station' },
      hint: 'In OpenStreetMap this category is tagged amenity=fuel, not amenity=gas_station; retry with tag_key "amenity" and tag_value "fuel".',
    },
    {
      input: { amenity: 'movie_theatre' },
      hint: 'In OpenStreetMap this category is tagged amenity=cinema, not amenity=movie_theatre; retry with tag_key "amenity" and tag_value "cinema".',
    },
    {
      input: { amenity: 'subway_station' },
      hint: 'In OpenStreetMap this category is tagged station=subway, not amenity=subway_station; retry with tag_key "station" and tag_value "subway".',
    },
  ])(
    'returns the #162 hint for a conventionally spelled everyday term: $input.amenity',
    ({ input, hint }) => {
      expect(tagRetryHint(resolved(input))).toBe(hint);
    },
  );

  it('returns the #84 hint unchanged for a conventionally spelled stray', () => {
    expect(tagRetryHint(resolved({ amenity: 'museum' }))).toBe(
      'In OpenStreetMap this category is tagged tourism=museum, not amenity=museum; retry with tag_key "tourism" and tag_value "museum".',
    );
  });

  /** #84 reads the primary tag only, so a stray amenity in a filter is spelled, not routed. */
  it('spells a stray amenity filter without routing it to its key', () => {
    expect(
      tagRetryHint(
        resolved({ tag_key: 'building', filters: [{ key: 'Amenity', value: 'Museum' }] }),
      ),
    ).toBe(spelling('building, amenity=museum'));
  });

  it.each([
    { label: 'a conventional spelling', input: { amenity: 'hospital' } },
    { label: 'a conventional chain', input: { amenity: 'cafe', filters: [{ key: 'cuisine' }] } },
    { label: 'a hyphenated value', input: { tag_key: 'shop', tag_value: 'e-cigarette' } },
    { label: 'name', input: { tag_key: 'name', tag_value: "Joe's Diner" } },
    {
      label: 'brand in a filter',
      input: { amenity: 'cafe', filters: [{ key: 'brand', value: 'Starbucks' }] },
    },
    { label: 'a key with legitimate uppercase', input: { tag_key: 'ISO3166-1', tag_value: 'US' } },
    {
      label: 'a capitalized key outside the list',
      input: { tag_key: 'Cuisine', tag_value: 'Pizza' },
    },
    { label: 'an address key', input: { tag_key: 'Addr:Street', tag_value: 'Main Street' } },
    { label: 'an inherited object key', input: { tag_key: 'Constructor', tag_value: 'X' } },
    { label: 'a spaced comma-joined amenity (#152)', input: { amenity: 'cafe, restaurant' } },
    { label: 'a capitalized comma-joined amenity (#152)', input: { amenity: 'Cafe, Restaurant' } },
    { label: 'a spaced pipe-joined amenity (#152)', input: { amenity: 'cafe | restaurant' } },
    {
      label: 'a spaced semicolon-joined primary tag (#152 + #153)',
      input: { tag_key: 'amenity', tag_value: 'cafe; restaurant' },
    },
    {
      label: 'a spaced joined filter value (#152)',
      input: { tag_key: 'building', filters: [{ key: 'shop', value: 'bakery, deli' }] },
    },
  ])('returns nothing for $label', ({ input }) => {
    expect(tagRetryHint(resolved(input))).toBeUndefined();
  });

  it('still respells a capitalized primary key while keeping its joined value unspelled (#152)', () => {
    expect(tagRetryHint(resolved({ tag_key: 'Amenity', tag_value: 'cafe, restaurant' }))).toBe(
      spelling('amenity=cafe, restaurant'),
    );
  });
});

describe('joinedValueHint (#152)', () => {
  it('explains comma-joined primary values with one-call-per-value and query_raw advice', () => {
    expect(joinedValueHint(resolved({ amenity: 'cafe,restaurant' }), true)).toBe(
      'amenity=cafe,restaurant was matched as one literal string. To match multiple values, send one call per value or use openstreetmap_query_raw with a regex filter such as ["amenity"~"^(cafe|restaurant)$"].',
    );
  });

  it('explains pipe-joined primary values and normalizes spaced parts in the regex example', () => {
    expect(joinedValueHint(resolved({ amenity: 'Fast Food | Cafe' }), true)).toBe(
      'amenity=Fast Food | Cafe was matched as one literal string. To match multiple values, send one call per value or use openstreetmap_query_raw with a regex filter such as ["amenity"~"^(fast_food|cafe)$"].',
    );
  });

  it('adds tag_key="amenity" + tag_value + tag_value_match="list_item" advice for semicolon on amenity shortcut (#152 + #153)', () => {
    expect(joinedValueHint(resolved({ amenity: 'cafe;restaurant' }), true)).toBe(
      'amenity=cafe;restaurant was matched as one literal string. To match multiple values, send one call per value or use openstreetmap_query_raw with a regex filter such as ["amenity"~"^(cafe|restaurant)$"]. To match one item inside a semicolon-delimited tag, pass one value as tag_value with tag_key "amenity" and tag_value_match "list_item".',
    );
  });

  it('adds tag_value_match="list_item" advice for semicolon on primary tag_key', () => {
    expect(
      joinedValueHint(resolved({ tag_key: 'amenity', tag_value: 'cafe;restaurant' }), false),
    ).toBe(
      'amenity=cafe;restaurant was matched as one literal string. To match multiple values, send one call per value or use openstreetmap_query_raw with a regex filter such as ["amenity"~"^(cafe|restaurant)$"]. To match one item inside a semicolon-delimited tag, pass one value with tag_value_match "list_item".',
    );
  });

  it('adds match="list_item" advice for semicolon on a filters[] primary key', () => {
    expect(
      joinedValueHint(
        resolved({
          tag_key: 'building',
          filters: [{ key: 'shop', value: 'bakery;deli' }],
        }),
        false,
      ),
    ).toBe(
      'shop=bakery;deli was matched as one literal string. To match multiple values, send one call per value or use openstreetmap_query_raw with a regex filter such as ["shop"~"^(bakery|deli)$"]. To match one item inside a semicolon-delimited tag, pass one value with match "list_item" on that filter.',
    );
  });

  it('names only the joined entry when paired with non-joined filters', () => {
    expect(
      joinedValueHint(
        resolved({
          amenity: 'cafe, restaurant',
          filters: [{ key: 'name', value: "Dick's Drive-In" }],
        }),
        true,
      ),
    ).toBe(
      'amenity=cafe, restaurant was matched as one literal string. To match multiple values, send one call per value or use openstreetmap_query_raw with a regex filter such as ["amenity"~"^(cafe|restaurant)$"].',
    );
  });

  it('falls back to the canonical regex example when a joined value has fewer than two parts or line breaks', () => {
    expect(joinedValueHint(resolved({ amenity: 'cafe,' }), true)).toContain(
      '["amenity"~"^(cafe|restaurant)$"]',
    );
    expect(joinedValueHint(resolved({ amenity: 'cafe,\nrestaurant' }), true)).toContain(
      '["amenity"~"^(cafe|restaurant)$"]',
    );
  });

  it.each([
    { label: 'ordinary primary value', input: { amenity: 'cafe' } },
    { label: 'primary key existence', input: { tag_key: 'amenity' } },
    {
      label: 'non-primary semicolon value (cuisine)',
      input: { tag_key: 'cuisine', tag_value: 'pizza;italian' },
    },
    {
      label: 'non-primary comma value (name)',
      input: { tag_key: 'name', tag_value: 'Smith, Jones & Co' },
    },
    {
      label: 'non-primary semicolon value (opening_hours)',
      input: { tag_key: 'opening_hours', tag_value: 'Mo-Fr 09:00-17:00; Sa 10:00-14:00' },
    },
  ])('returns nothing for $label', ({ input }) => {
    expect(joinedValueHint(resolved(input))).toBeUndefined();
  });
});

describe('literalWildcardHint (#158)', () => {
  it('explains an exact single non-primary * entry on primary or filter (trimmed)', () => {
    expect(literalWildcardHint(resolved({ tag_key: 'cuisine', tag_value: '*' }))).toBe(
      'cuisine=* was matched as a literal "*"; omit the value to match any cuisine.',
    );
    expect(
      literalWildcardHint(
        resolved({ amenity: 'restaurant', filters: [{ key: 'cuisine', value: ' * ' }] }),
      ),
    ).toBe('cuisine=* was matched as a literal "*"; omit the value to match any cuisine.');
  });

  it('tells list_item single entries to drop value and match field', () => {
    expect(
      literalWildcardHint(
        resolved({ tag_key: 'cuisine', tag_value: '*', tag_value_match: 'list_item' }),
      ),
    ).toBe(
      'cuisine∋* was matched as a literal "*"; omit tag_value and tag_value_match to match any cuisine.',
    );
    expect(
      literalWildcardHint(
        resolved({
          amenity: 'restaurant',
          filters: [{ key: 'cuisine', value: '*', match: 'list_item' }],
        }),
      ),
    ).toBe(
      'cuisine∋* was matched as a literal "*"; omit value and match on that filter to match any cuisine.',
    );
  });

  it('lists multiple non-primary * entries in chain order and notes list_item fields when used', () => {
    expect(
      literalWildcardHint(
        resolved({
          amenity: 'restaurant',
          filters: [
            { key: 'cuisine', value: '*' },
            { key: 'wheelchair', value: '*' },
          ],
        }),
      ),
    ).toBe(
      'cuisine=*, wheelchair=* were each matched as a literal "*"; omit their values to match any value for those keys.',
    );
    expect(
      literalWildcardHint(
        resolved({
          tag_key: 'cuisine',
          tag_value: '*',
          tag_value_match: 'list_item',
          filters: [{ key: 'wheelchair', value: '*' }],
        }),
      ),
    ).toBe(
      'cuisine∋*, wheelchair=* were each matched as a literal "*"; omit their values to match any value for those keys. Also omit tag_value_match where list_item was set.',
    );
    expect(
      literalWildcardHint(
        resolved({
          tag_key: 'cuisine',
          tag_value: '*',
          tag_value_match: 'list_item',
          filters: [{ key: 'wheelchair', value: '*', match: 'list_item' }],
        }),
      ),
    ).toBe(
      'cuisine∋*, wheelchair∋* were each matched as a literal "*"; omit their values to match any value for those keys. Also omit tag_value_match and match where list_item was set.',
    );
  });

  it.each([
    { label: 'lowercase primary key amenity=*', input: { amenity: '*' } },
    { label: 'capitalized primary key Amenity=*', input: { tag_key: 'Amenity', tag_value: '*' } },
    {
      label: 'spaced capitalized primary key Public Transport=*',
      input: { tag_key: 'Public Transport', tag_value: '*' },
    },
    {
      label: 'non-primary value containing * alongside text',
      input: { tag_key: 'name', tag_value: '*cafe*' },
    },
    { label: 'non-primary key existence', input: { tag_key: 'cuisine' } },
  ])('returns nothing for $label', ({ input }) => {
    expect(literalWildcardHint(resolved(input))).toBeUndefined();
  });
});
