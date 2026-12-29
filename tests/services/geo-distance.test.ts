/**
 * @fileoverview Unit tests for shared GeoJSON distance helpers in geo-distance.ts (#164).
 * @module tests/services/geo-distance.test
 */

import { describe, expect, it } from 'vitest';
import { geoJsonDistanceMeters, haversineMeters } from '@/services/geo-distance.js';

describe('geoJsonDistanceMeters (#164)', () => {
  describe('Point and MultiPoint', () => {
    it('measures Point using GeoJSON [lon, lat] order and ignores optional altitude', () => {
      const target = { lat: 47.6205, lon: -122.3493 };
      expect(
        geoJsonDistanceMeters({ type: 'Point', coordinates: [-122.3493, 47.6205] }, target),
      ).toBe(0);

      const expected = haversineMeters(47.6205, -122.3493, 47.6215, -122.3493);
      const d = geoJsonDistanceMeters(
        { type: 'Point', coordinates: [-122.3493, 47.6215, 184.5] },
        target,
      );
      expect(d).toBeCloseTo(expected, 6);
    });

    it('returns the minimum haversine distance across valid MultiPoint positions', () => {
      const target = { lat: 0, lon: 0 };
      const d = geoJsonDistanceMeters(
        {
          type: 'MultiPoint',
          coordinates: [
            [1, 0],
            [0.01, 0],
            ['bad', 0],
            [0.5, 0],
          ],
        },
        target,
      );
      expect(d).toBeCloseTo(haversineMeters(0, 0, 0, 0.01), 6);
    });
  });

  describe('LineString and MultiLineString', () => {
    it('measures to the nearest segment point rather than vertices alone', () => {
      const line = {
        type: 'LineString',
        coordinates: [
          [-1, 0.01],
          [1, 0.01],
        ],
      };
      const d = geoJsonDistanceMeters(line, { lat: 0, lon: 0 });
      expect(d).toBeCloseTo(haversineMeters(0, 0, 0.01, 0), 1);
    });

    it('never returns 0 inside a closed LineString unless the point lies on the line', () => {
      const closedLoop = {
        type: 'LineString',
        coordinates: [
          [0, 0],
          [0.02, 0],
          [0.02, 0.02],
          [0, 0.02],
          [0, 0],
        ],
      };
      const inside = geoJsonDistanceMeters(closedLoop, { lat: 0.01, lon: 0.01 });
      expect(inside).toBeDefined();
      expect(inside).toBeGreaterThan(1000);
      expect(inside).toBeCloseTo(haversineMeters(0.01, 0.01, 0.01, 0), 1);

      const onEdge = geoJsonDistanceMeters(closedLoop, { lat: 0, lon: 0.01 });
      expect(onEdge).toBeCloseTo(0, 6);
    });

    it('measures the minimum across MultiLineString segments and never returns 0 inside a closed loop', () => {
      const multi = {
        type: 'MultiLineString',
        coordinates: [
          [
            [0, 0],
            [0.04, 0],
            [0.04, 0.04],
            [0, 0.04],
            [0, 0],
          ],
          [
            [0.01, 0.015],
            [0.03, 0.015],
          ],
        ],
      };
      const d = geoJsonDistanceMeters(multi, { lat: 0.02, lon: 0.02 });
      expect(d).toBeCloseTo(haversineMeters(0.02, 0.02, 0.015, 0.02), 1);
    });
  });

  describe('Polygon with and without interior holes', () => {
    const outerRing = [
      [0, 0],
      [0.1, 0],
      [0.1, 0.1],
      [0, 0.1],
      [0, 0],
    ];
    const holeRing = [
      [0.03, 0.03],
      [0.07, 0.03],
      [0.07, 0.07],
      [0.03, 0.07],
      [0.03, 0.03],
    ];
    const donut = { type: 'Polygon', coordinates: [outerRing, holeRing] };

    it('returns 0 when the point is inside the outer ring and outside any hole', () => {
      expect(geoJsonDistanceMeters(donut, { lat: 0.01, lon: 0.05 })).toBe(0);
      expect(geoJsonDistanceMeters(donut, { lat: 0.05, lon: 0.01 })).toBe(0);
    });

    it('returns positive distance to the hole boundary (not 0) when inside an interior hole', () => {
      const d = geoJsonDistanceMeters(donut, { lat: 0.05, lon: 0.05 });
      expect(d).toBeDefined();
      expect(d).toBeGreaterThan(2000);
      expect(d).toBeCloseTo(haversineMeters(0.05, 0.05, 0.03, 0.05), 1);
    });

    it('returns positive distance to the outer edge when outside the polygon', () => {
      const d = geoJsonDistanceMeters(donut, { lat: 0.12, lon: 0.05 });
      expect(d).toBeCloseTo(haversineMeters(0.12, 0.05, 0.1, 0.05), 1);
    });

    it('does not treat a degenerate 2-point open polygon ring as enclosing a point', () => {
      const degenerate = {
        type: 'Polygon',
        coordinates: [
          [
            [-0.1, 0.05],
            [0.1, 0.05],
          ],
        ],
      };
      const d = geoJsonDistanceMeters(degenerate, { lat: 0, lon: 0 });
      expect(d).toBeDefined();
      expect(d).toBeGreaterThan(5000);
    });
  });

  describe('MultiPolygon, overlapping polygons, islands in holes, and antimeridian Fiji', () => {
    it('returns 0 when inside an island nested inside another polygon hole', () => {
      const outerWithHole = [
        [
          [0, 0],
          [0.1, 0],
          [0.1, 0.1],
          [0, 0.1],
          [0, 0],
        ],
        [
          [0.02, 0.02],
          [0.08, 0.02],
          [0.08, 0.08],
          [0.02, 0.08],
          [0.02, 0.02],
        ],
      ];
      const islandInsideHole = [
        [
          [0.04, 0.04],
          [0.06, 0.04],
          [0.06, 0.06],
          [0.04, 0.06],
          [0.04, 0.04],
        ],
      ];
      const mp = { type: 'MultiPolygon', coordinates: [outerWithHole, islandInsideHole] };

      expect(geoJsonDistanceMeters(mp, { lat: 0.05, lon: 0.05 })).toBe(0);
      const inMoat = geoJsonDistanceMeters(mp, { lat: 0.03, lon: 0.05 });
      expect(inMoat).toBeCloseTo(haversineMeters(0.03, 0.05, 0.02, 0.05), 1);
    });

    it('checks each polygon independently so overlapping polygons do not flip parity', () => {
      const polyA = [
        [
          [0, 0],
          [0.06, 0],
          [0.06, 0.06],
          [0, 0.06],
          [0, 0],
        ],
      ];
      const polyB = [
        [
          [0.02, 0.02],
          [0.08, 0.02],
          [0.08, 0.08],
          [0.02, 0.08],
          [0.02, 0.02],
        ],
      ];
      const mp = { type: 'MultiPolygon', coordinates: [polyA, polyB] };
      expect(geoJsonDistanceMeters(mp, { lat: 0.04, lon: 0.04 })).toBe(0);
    });

    it('handles antimeridian-split Fiji MultiPolygon across ±180°', () => {
      // RFC 7946 splits polygons at ±180° into west-of-180 and east-of--180 halves.
      const fijiSplit = {
        type: 'MultiPolygon',
        coordinates: [
          [
            [
              [177.0, -19.0],
              [180.0, -19.0],
              [180.0, -16.0],
              [177.0, -16.0],
              [177.0, -19.0],
            ],
          ],
          [
            [
              [-180.0, -19.0],
              [-178.0, -19.0],
              [-178.0, -16.0],
              [-180.0, -16.0],
              [-180.0, -19.0],
            ],
          ],
        ],
      };

      expect(geoJsonDistanceMeters(fijiSplit, { lat: -17.5, lon: 179.9 })).toBe(0);
      expect(geoJsonDistanceMeters(fijiSplit, { lat: -17.5, lon: -179.9 })).toBe(0);
      expect(geoJsonDistanceMeters(fijiSplit, { lat: -17.5, lon: 180 })).toBe(0);

      // Separated halves across the antimeridian: measure shortest distance across ±180°.
      const separatedIslands = {
        type: 'MultiPolygon',
        coordinates: [
          [
            [
              [178.0, -18.0],
              [179.5, -18.0],
              [179.5, -16.5],
              [178.0, -16.5],
              [178.0, -18.0],
            ],
          ],
          [
            [
              [-179.8, -18.0],
              [-178.5, -18.0],
              [-178.5, -16.5],
              [-179.8, -16.5],
              [-179.8, -18.0],
            ],
          ],
        ],
      };
      // Query at +179.95 is 0.25° across ±180° from -179.8 vs 0.45° from +179.5.
      const d = geoJsonDistanceMeters(separatedIslands, { lat: -17.0, lon: 179.95 });
      expect(d).toBeCloseTo(haversineMeters(-17.0, 179.95, -17.0, -179.8), 1);
    });
  });

  describe('GeometryCollection including nested collections', () => {
    it('walks nested GeometryCollections (3 levels deep) and returns the minimum distance', () => {
      const nested = {
        type: 'GeometryCollection',
        geometries: [
          { type: 'Point', coordinates: [1.0, 0] },
          {
            type: 'GeometryCollection',
            geometries: [
              { type: 'InvalidType', coordinates: [0, 0] },
              {
                type: 'GeometryCollection',
                geometries: [
                  {
                    type: 'LineString',
                    coordinates: [
                      [0.005, -0.01],
                      [0.005, 0.01],
                    ],
                  },
                ],
              },
            ],
          },
        ],
      };
      const d = geoJsonDistanceMeters(nested, { lat: 0, lon: 0 });
      expect(d).toBeCloseTo(haversineMeters(0, 0, 0, 0.005), 1);
    });

    it('returns 0 when any deeply nested Polygon contains the point', () => {
      const nested = {
        type: 'GeometryCollection',
        geometries: [
          { type: 'Point', coordinates: [5, 5] },
          {
            type: 'GeometryCollection',
            geometries: [
              {
                type: 'Polygon',
                coordinates: [
                  [
                    [-0.01, -0.01],
                    [0.01, -0.01],
                    [0.01, 0.01],
                    [-0.01, 0.01],
                    [-0.01, -0.01],
                  ],
                ],
              },
            ],
          },
        ],
      };
      expect(geoJsonDistanceMeters(nested, { lat: 0, lon: 0 })).toBe(0);
    });

    it('terminates safely on cyclic GeometryCollection references', () => {
      const cyclic: { type: string; geometries: unknown[] } = {
        type: 'GeometryCollection',
        geometries: [{ type: 'Point', coordinates: [0.01, 0] }],
      };
      cyclic.geometries.push(cyclic);
      expect(geoJsonDistanceMeters(cyclic, { lat: 0, lon: 0 })).toBeCloseTo(
        haversineMeters(0, 0, 0, 0.01),
        6,
      );
    });
  });

  describe('absent, unknown, and malformed GeoJSON', () => {
    it.each([
      ['undefined', undefined],
      ['null', null],
      ['string', '{"type":"Point"}'],
      ['number', 42],
      ['array', []],
      ['empty object', {}],
      ['unknown type', { type: 'Feature', geometry: { type: 'Point', coordinates: [0, 0] } }],
      ['Point with NaN', { type: 'Point', coordinates: [Number.NaN, 0] }],
      ['Point with Infinity', { type: 'Point', coordinates: [0, Number.POSITIVE_INFINITY] }],
      ['Point with strings', { type: 'Point', coordinates: ['0', '0'] }],
      ['Point with 1 coordinate', { type: 'Point', coordinates: [0] }],
      ['empty MultiPoint', { type: 'MultiPoint', coordinates: [] }],
      ['empty LineString', { type: 'LineString', coordinates: [] }],
      ['empty MultiLineString', { type: 'MultiLineString', coordinates: [[]] }],
      ['empty Polygon', { type: 'Polygon', coordinates: [[]] }],
      ['empty MultiPolygon', { type: 'MultiPolygon', coordinates: [[[]]] }],
      ['empty GeometryCollection', { type: 'GeometryCollection', geometries: [] }],
    ])('returns undefined for %s', (_label, input) => {
      expect(geoJsonDistanceMeters(input, { lat: 0, lon: 0 })).toBeUndefined();
    });
  });
});
