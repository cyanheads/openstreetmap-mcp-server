/**
 * @fileoverview Unit tests for the amenity-stray map — values whose `amenity=<v>` is a
 * stray of an established `<key>=<v>` (#84) or an everyday word mapping to an established
 * OSM tag (#162) — and the hint it produces.
 * @module tests/tools/openstreetmap-amenity-strays.test
 */

import { describe, expect, it } from 'vitest';
import {
  AMENITY_STRAY_TAGS,
  amenityStrayHint,
} from '@/mcp-server/tools/definitions/openstreetmap-amenity-strays.js';

/** The #84 same-value strays, each checked on taginfo. */
const PINNED: Record<string, string[]> = {
  tourism: [
    'museum',
    'hotel',
    'hostel',
    'motel',
    'guest_house',
    'camp_site',
    'attraction',
    'viewpoint',
    'gallery',
    'artwork',
    'information',
    'picnic_site',
    'zoo',
    'theme_park',
  ],
  leisure: [
    'park',
    'playground',
    'garden',
    'pitch',
    'stadium',
    'sports_centre',
    'swimming_pool',
    'fitness_centre',
    'golf_course',
    'nature_reserve',
    'marina',
    'dog_park',
    'beach_resort',
  ],
  shop: ['supermarket', 'convenience', 'bakery', 'hairdresser', 'mall', 'department_store'],
  historic: ['castle', 'monument', 'memorial', 'ruins', 'archaeological_site'],
  natural: ['beach', 'peak'],
};

/** The #162 everyday terms + `movie_theatre` fold-in. */
const EVERYDAY_TERMS: readonly (readonly [string, string, string])[] = [
  ['gas_station', 'amenity', 'fuel'],
  ['petrol_station', 'amenity', 'fuel'],
  ['restroom', 'amenity', 'toilets'],
  ['public_restroom', 'amenity', 'toilets'],
  ['drugstore', 'amenity', 'pharmacy'],
  ['coffee_shop', 'amenity', 'cafe'],
  ['water_fountain', 'amenity', 'drinking_water'],
  ['movie_theater', 'amenity', 'cinema'],
  ['movie_theatre', 'amenity', 'cinema'],
  ['police_station', 'amenity', 'police'],
  ['parking_lot', 'amenity', 'parking'],
  ['ev_charging', 'amenity', 'charging_station'],
  ['bike_parking', 'amenity', 'bicycle_parking'],
  ['bike_rental', 'amenity', 'bicycle_rental'],
  ['gym', 'leisure', 'fitness_centre'],
  ['grocery_store', 'shop', 'supermarket'],
  ['convenience_store', 'shop', 'convenience'],
  ['shopping_mall', 'shop', 'mall'],
  ['bookstore', 'shop', 'books'],
  ['liquor_store', 'shop', 'alcohol'],
  ['laundromat', 'shop', 'laundry'],
  ['barber', 'shop', 'hairdresser'],
  ['bus_stop', 'highway', 'bus_stop'],
  ['trailhead', 'highway', 'trailhead'],
  ['train_station', 'railway', 'station'],
  ['subway_station', 'station', 'subway'],
  ['airport', 'aeroway', 'aerodrome'],
];

describe('AMENITY_STRAY_TAGS', () => {
  /** A duplicate source value overwrites in the map, so exact size and entries catch collisions. */
  it('holds all 40 #84 entries and all 27 #162 + movie_theatre entries without collisions', () => {
    const expected = [
      ...Object.entries(PINNED).flatMap(([tagKey, values]) =>
        values.map((value) => [value, { tagKey, tagValue: value }] as const),
      ),
      ...EVERYDAY_TERMS.map(([sent, tagKey, tagValue]) => [sent, { tagKey, tagValue }] as const),
    ];
    expect(expected).toHaveLength(67);
    expect(AMENITY_STRAY_TAGS.size).toBe(67);
    expect([...AMENITY_STRAY_TAGS].sort(([a], [b]) => a.localeCompare(b))).toEqual(
      [...expected].sort(([a], [b]) => a.localeCompare(b)),
    );
  });
});

describe('amenityStrayHint', () => {
  it.each(Object.entries(PINNED).flatMap(([key, values]) => values.map((value) => [value, key])))(
    'routes amenity=%s to %s',
    (value, key) => {
      expect(amenityStrayHint({ tagKey: 'amenity', tagValue: value })).toBe(
        `In OpenStreetMap this category is tagged ${key}=${value}, not amenity=${value}; retry with tag_key "${key}" and tag_value "${value}".`,
      );
    },
  );

  it('reads key and value only, so a list-item match on the tag triggers it too', () => {
    expect(amenityStrayHint({ tagKey: 'amenity', tagValue: 'park', match: 'list_item' })).toBe(
      'In OpenStreetMap this category is tagged leisure=park, not amenity=park; retry with tag_key "leisure" and tag_value "park".',
    );
  });

  it.each([
    { label: 'an unmapped amenity value', tag: { tagKey: 'amenity', tagValue: 'restaurant' } },
    { label: 'amenity key existence', tag: { tagKey: 'amenity' } },
    { label: 'the target tag itself', tag: { tagKey: 'tourism', tagValue: 'museum' } },
    { label: 'a mapped value under another key', tag: { tagKey: 'shop', tagValue: 'museum' } },
    { label: 'a value differing only in case', tag: { tagKey: 'amenity', tagValue: 'Museum' } },
    { label: 'an inherited object key', tag: { tagKey: 'amenity', tagValue: 'constructor' } },
    {
      label: 'church (multi-filter place_of_worship stays out)',
      tag: { tagKey: 'amenity', tagValue: 'church' },
    },
    {
      label: 'mosque (multi-filter place_of_worship stays out)',
      tag: { tagKey: 'amenity', tagValue: 'mosque' },
    },
  ])('returns nothing for $label', ({ tag }) => {
    expect(amenityStrayHint(tag)).toBeUndefined();
  });

  it.each(EVERYDAY_TERMS)(
    'routes everyday term amenity=%s to %s=%s (#162)',
    (sentValue, tagKey, tagValue) => {
      expect(amenityStrayHint({ tagKey: 'amenity', tagValue: sentValue })).toBe(
        `In OpenStreetMap this category is tagged ${tagKey}=${tagValue}, not amenity=${sentValue}; retry with tag_key "${tagKey}" and tag_value "${tagValue}".`,
      );
    },
  );

  it('triggers on list_item for an everyday term (#162)', () => {
    expect(
      amenityStrayHint({ tagKey: 'amenity', tagValue: 'gas_station', match: 'list_item' }),
    ).toBe(
      'In OpenStreetMap this category is tagged amenity=fuel, not amenity=gas_station; retry with tag_key "amenity" and tag_value "fuel".',
    );
  });

  it.each([
    ['gas-station', 'amenity', 'fuel'],
    ['coffee-shop', 'amenity', 'cafe'],
    ['movie-theatre', 'amenity', 'cinema'],
    ['bus-stop', 'highway', 'bus_stop'],
    ['guest-house', 'tourism', 'guest_house'],
    ['gas---station', 'amenity', 'fuel'],
  ])(
    'routes hyphenated stray or everyday amenity=%s to %s=%s while leaving non-stray hyphenated values alone',
    (sentValue, tagKey, tagValue) => {
      expect(amenityStrayHint({ tagKey: 'amenity', tagValue: sentValue })).toBe(
        `In OpenStreetMap this category is tagged ${tagKey}=${tagValue}, not amenity=${sentValue}; retry with tag_key "${tagKey}" and tag_value "${tagValue}".`,
      );
    },
  );

  it('ignores non-stray hyphenated amenity values and leading/trailing hyphen variants', () => {
    expect(amenityStrayHint({ tagKey: 'amenity', tagValue: 'drive-through' })).toBeUndefined();
    expect(amenityStrayHint({ tagKey: 'amenity', tagValue: '-gas-station-' })).toBeUndefined();
  });
});
