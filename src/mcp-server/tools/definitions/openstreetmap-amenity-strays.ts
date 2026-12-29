/**
 * @fileoverview Values whose `amenity=<v>` is a stray of an established tag under another key
 * (#84) or an everyday word that maps to a real OpenStreetMap tag (#162), and the notice hint
 * naming that tag, shared by openstreetmap_query_nearby and openstreetmap_query_bbox.
 * @module mcp-server/tools/definitions/openstreetmap-amenity-strays
 */

import type { OverpassTagFilter } from '@/services/overpass/types.js';

/** The established OSM tag an `amenity=<v>` stray or everyday word maps to. */
export interface AmenityStrayTarget {
  readonly tagKey: string;
  readonly tagValue: string;
}

/**
 * Same-value strays (#84): each entry is a value whose `amenity=<v>` holds under 0.15% of
 * `<key>=<v>` on taginfo, with `<key>=<v>` on at least 9,000 features. Museums are the
 * pattern — `tourism=museum` carries 111,484, `amenity=museum` 119 — so a museum survey
 * built on `amenity` comes back empty, or holding a few mistagged features, and reads as
 * "none here".
 */
const STRAY_VALUES_BY_KEY: Readonly<Record<string, readonly string[]>> = {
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

/**
 * Everyday words sent as `amenity=<v>` that map to an established single-tag OSM category
 * under `amenity` or another key (#162). Each source value has ≤ 24 `amenity` uses worldwide
 * on taginfo; multi-filter categories such as `church` / `mosque` stay out.
 */
const EVERYDAY_AMENITY_TERMS: Readonly<Record<string, AmenityStrayTarget>> = {
  gas_station: { tagKey: 'amenity', tagValue: 'fuel' },
  petrol_station: { tagKey: 'amenity', tagValue: 'fuel' },
  restroom: { tagKey: 'amenity', tagValue: 'toilets' },
  public_restroom: { tagKey: 'amenity', tagValue: 'toilets' },
  drugstore: { tagKey: 'amenity', tagValue: 'pharmacy' },
  coffee_shop: { tagKey: 'amenity', tagValue: 'cafe' },
  water_fountain: { tagKey: 'amenity', tagValue: 'drinking_water' },
  movie_theater: { tagKey: 'amenity', tagValue: 'cinema' },
  movie_theatre: { tagKey: 'amenity', tagValue: 'cinema' },
  police_station: { tagKey: 'amenity', tagValue: 'police' },
  parking_lot: { tagKey: 'amenity', tagValue: 'parking' },
  ev_charging: { tagKey: 'amenity', tagValue: 'charging_station' },
  bike_parking: { tagKey: 'amenity', tagValue: 'bicycle_parking' },
  bike_rental: { tagKey: 'amenity', tagValue: 'bicycle_rental' },
  gym: { tagKey: 'leisure', tagValue: 'fitness_centre' },
  grocery_store: { tagKey: 'shop', tagValue: 'supermarket' },
  convenience_store: { tagKey: 'shop', tagValue: 'convenience' },
  shopping_mall: { tagKey: 'shop', tagValue: 'mall' },
  bookstore: { tagKey: 'shop', tagValue: 'books' },
  liquor_store: { tagKey: 'shop', tagValue: 'alcohol' },
  laundromat: { tagKey: 'shop', tagValue: 'laundry' },
  barber: { tagKey: 'shop', tagValue: 'hairdresser' },
  bus_stop: { tagKey: 'highway', tagValue: 'bus_stop' },
  trailhead: { tagKey: 'highway', tagValue: 'trailhead' },
  train_station: { tagKey: 'railway', tagValue: 'station' },
  subway_station: { tagKey: 'station', tagValue: 'subway' },
  airport: { tagKey: 'aeroway', tagValue: 'aerodrome' },
};

/** Stray or everyday `amenity` value → the `{ tagKey, tagValue }` OpenStreetMap uses. */
export const AMENITY_STRAY_TAGS: ReadonlyMap<string, AmenityStrayTarget> = new Map([
  ...Object.entries(STRAY_VALUES_BY_KEY).flatMap(([tagKey, values]) =>
    values.map((tagValue) => [tagValue, { tagKey, tagValue }] as const),
  ),
  ...Object.entries(EVERYDAY_AMENITY_TERMS),
]);

/**
 * The retry hint for a primary tag that is `amenity=<v>` with `<v>` in the map (folding
 * hyphens to underscores on lookup so `gas-station` or `guest-house` resolves in one retry),
 * else `undefined`. Reads key and value only, so a list-item match on the tag triggers it too.
 * `sent` is the tag as the caller spelled it, named in the "not …" clause when the lookup ran
 * on its conventional spelling (#124). Advisory: the query and its results are never changed,
 * only the notice.
 */
export function amenityStrayHint(
  { tagKey, tagValue }: OverpassTagFilter,
  sent: OverpassTagFilter = { tagKey, tagValue },
): string | undefined {
  if (tagKey !== 'amenity' || tagValue === undefined) return;
  const target =
    AMENITY_STRAY_TAGS.get(tagValue) ?? AMENITY_STRAY_TAGS.get(tagValue.replace(/[-_]+/g, '_'));
  if (!target) return;
  return `In OpenStreetMap this category is tagged ${target.tagKey}=${target.tagValue}, not ${sent.tagKey}=${sent.tagValue}; retry with tag_key "${target.tagKey}" and tag_value "${target.tagValue}".`;
}
