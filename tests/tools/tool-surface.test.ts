/**
 * @fileoverview Guards the advertised tool surface — the Nominatim tools use explicit
 * three-token names, the retired two-token names are no longer exposed, the Overpass
 * convenience tools publish their tag-mode requirement and their non-empty element_types
 * constraint, openstreetmap_search_places publishes its query / structured-address
 * requirement, and every tool advertises a closed argument object, all in the inputSchema
 * clients receive. Also budgets the advertised text every client loads per session, and
 * pins the facts prior decisions put on the wire so a tightening pass cannot drop one.
 * @module tests/tools/tool-surface.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { type ErrorContract, JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { describe, expect, it } from 'vitest';
import { openstreetmapLookupObjects } from '@/mcp-server/tools/definitions/openstreetmap-lookup-objects.tool.js';
import { openstreetmapQueryBbox } from '@/mcp-server/tools/definitions/openstreetmap-query-bbox.tool.js';
import { openstreetmapQueryNearby } from '@/mcp-server/tools/definitions/openstreetmap-query-nearby.tool.js';
import { openstreetmapQueryRaw } from '@/mcp-server/tools/definitions/openstreetmap-query-raw.tool.js';
import { openstreetmapReverseGeocode } from '@/mcp-server/tools/definitions/openstreetmap-reverse-geocode.tool.js';
import { openstreetmapSearchPlaces } from '@/mcp-server/tools/definitions/openstreetmap-search-places.tool.js';

const toolNames = [
  openstreetmapSearchPlaces,
  openstreetmapReverseGeocode,
  openstreetmapLookupObjects,
  openstreetmapQueryNearby,
  openstreetmapQueryBbox,
  openstreetmapQueryRaw,
].map((definition) => definition.name);

/**
 * Convert a tool's input the way tools/list does. `@modelcontextprotocol/server` reads the
 * Standard Schema JSON Schema hook at `draft-2020-12` (falling back to `z.toJSONSchema` for
 * a schema library that lacks the hook) and defaults a missing root `type` to `"object"`,
 * so this is the JSON a client parses — asserting on the Zod object instead would pass even
 * if the requirement never reached the wire.
 *
 * The definition's `input` is what `tool()` stored, which is the strictened schema: an
 * unrecognized argument key is rejected and `additionalProperties: false` is advertised.
 */
const SDK_TARGET = 'draft-2020-12';

function advertisedInputSchema(input: unknown): Record<string, unknown> {
  const standard = (input as { '~standard'?: { jsonSchema?: Record<string, unknown> } })[
    '~standard'
  ];
  const hook = standard?.jsonSchema as
    | { input?: (options: { target: string }) => Record<string, unknown> }
    | undefined;
  const result = hook?.input
    ? hook.input({ target: SDK_TARGET })
    : (z.toJSONSchema(input as z.ZodType, {
        target: SDK_TARGET,
        io: 'input',
      }) as unknown as Record<string, unknown>);
  return { type: 'object', ...result };
}

describe('tool surface', () => {
  it('advertises the three-token Nominatim tool names', () => {
    expect(toolNames).toContain('openstreetmap_search_places');
    expect(toolNames).toContain('openstreetmap_reverse_geocode');
    expect(toolNames).toContain('openstreetmap_lookup_objects');
  });

  it('no longer advertises the retired two-token names', () => {
    expect(toolNames).not.toContain('openstreetmap_geocode');
    expect(toolNames).not.toContain('openstreetmap_reverse');
    expect(toolNames).not.toContain('openstreetmap_lookup');
  });

  it('keeps the Overpass tool names unchanged', () => {
    expect(toolNames).toEqual(
      expect.arrayContaining([
        'openstreetmap_query_nearby',
        'openstreetmap_query_bbox',
        'openstreetmap_query_raw',
      ]),
    );
  });
});

/**
 * Tool inputs are closed: an argument key the schema does not declare is rejected by name
 * rather than silently stripped, and `additionalProperties: false` says so on the wire. The
 * three tools that attach `anyOf` metadata declare `.strict()` themselves — Zod's `.strict()`
 * returns an instance outside the metadata registry, so metadata attached after the fact
 * would be dropped when the framework strictened the schema for them.
 */
describe('advertised argument closure', () => {
  it('keeps declared aliases out of the canonical advertised properties (#110)', () => {
    for (const definition of [
      openstreetmapQueryNearby,
      openstreetmapReverseGeocode,
      openstreetmapSearchPlaces,
    ]) {
      const schema = advertisedInputSchema(definition.input);
      const properties = schema.properties as Record<string, unknown>;
      for (const alias of ['latitude', 'longitude', 'radius_m', 'q']) {
        expect(properties).not.toHaveProperty(alias);
      }
      expect(properties).toHaveProperty(definition === openstreetmapSearchPlaces ? 'query' : 'lat');
      expect(schema.additionalProperties).toBe(false);
    }
  });

  const allTools = [
    openstreetmapSearchPlaces,
    openstreetmapReverseGeocode,
    openstreetmapLookupObjects,
    openstreetmapQueryNearby,
    openstreetmapQueryBbox,
    openstreetmapQueryRaw,
  ];

  for (const definition of allTools) {
    it(`advertises additionalProperties: false on ${definition.name}`, () => {
      const schema = advertisedInputSchema(definition.input);
      expect(schema.type).toBe('object');
      expect(schema.additionalProperties).toBe(false);
    });

    it(`rejects an undeclared argument key on ${definition.name}`, () => {
      const parsed = (definition.input as z.ZodType).safeParse({
        __undeclared_key__: 'x',
      });
      expect(parsed.success).toBe(false);
      expect(JSON.stringify(parsed.error?.issues)).toContain('__undeclared_key__');
    });
  }
});

describe('advertised tag-mode requirement', () => {
  const tagTools = [
    {
      definition: openstreetmapQueryNearby,
      geoRequired: ['lat', 'lon'],
      // One spatial mode, so the advertised branches are the two tag modes alone.
      modes: [
        { type: 'object', required: ['amenity'] },
        { type: 'object', required: ['tag_key'] },
      ],
    },
    {
      definition: openstreetmapQueryBbox,
      // #71: the four corners became optional when `within` joined them as a second
      // spatial mode, so nothing is unconditionally required — the mode product below is
      // what states that every call carries one spatial scope and one primary tag.
      geoRequired: undefined,
      modes: [
        { type: 'object', required: ['south', 'west', 'north', 'east', 'amenity'] },
        { type: 'object', required: ['south', 'west', 'north', 'east', 'tag_key'] },
        { type: 'object', required: ['within', 'amenity'] },
        { type: 'object', required: ['within', 'tag_key'] },
      ],
    },
  ];

  for (const { definition, geoRequired, modes } of tagTools) {
    describe(definition.name, () => {
      const schema = advertisedInputSchema(definition.input);

      it('stays an object schema whose required fields are the geographic ones, if any', () => {
        // A top-level union would drop `type: "object"` — the MCP spec requires it, and
        // the SDK swaps a non-object schema for an empty one when serving tools/list.
        expect(schema.type).toBe('object');
        expect(schema.required).toEqual(geoRequired);
      });

      it('keeps amenity, tag_key, and tag_value as flat optional strings', () => {
        const properties = schema.properties as Record<string, { type?: string }>;
        expect(properties.amenity?.type).toBe('string');
        expect(properties.tag_key?.type).toBe('string');
        expect(properties.tag_value?.type).toBe('string');
      });

      it('publishes anyOf over the full mode product, each branch typed', () => {
        expect(schema.anyOf).toEqual(modes);
      });

      it('keeps every branch field in root properties, branches carrying required only', () => {
        const properties = schema.properties as Record<string, unknown>;
        for (const branch of modes) {
          for (const field of branch.required) expect(properties).toHaveProperty(field);
          expect(Object.keys(branch)).toEqual(['type', 'required']);
        }
      });

      it('advertises a bounded AND filter array with optional values', () => {
        const properties = schema.properties as Record<string, Record<string, unknown>>;
        expect(properties.filters).toMatchObject({
          type: 'array',
          maxItems: 5,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['key'],
            properties: {
              key: { type: 'string' },
              value: { type: 'string' },
              match: { type: 'string', enum: ['exact', 'list_item'] },
            },
          },
        });
        expect(properties.tag_key?.description).toContain('omit tag_value');
        expect(properties.tag_value?.description).toContain('blank');
        expect(properties.filters?.description).toContain('AND');
      });

      // #83: exact equality silently undercounts semicolon-list tags, so the option has to
      // be on the wire as a closed enum, and the value fields have to name it.
      it('advertises the list-item match mode on the primary tag and every filter', () => {
        const properties = schema.properties as Record<string, Record<string, unknown>>;
        expect(properties.tag_value_match).toMatchObject({
          type: 'string',
          enum: ['exact', 'list_item'],
        });
        expect(schema.required ?? []).not.toContain('tag_value_match');
        expect(properties.tag_value?.description).toContain('tag_value_match "list_item"');
        expect(properties.filters?.description).toContain('match "list_item"');
      });

      // Regression for #54: an empty array built an Overpass union with no members
      // and returned the guaranteed-empty result as a geographic miss. The
      // constraint has to reach the client, not just the handler.
      it('publishes minItems: 1 on element_types, keeping its default', () => {
        const properties = schema.properties as Record<
          string,
          { type?: string; minItems?: number; default?: unknown }
        >;
        expect(properties.element_types?.type).toBe('array');
        expect(properties.element_types?.minItems).toBe(1);
        // #114: relations are searched by default, so a relation-mapped park is not missed.
        expect(properties.element_types?.default).toEqual(['node', 'way', 'relation']);
        expect((properties.element_types as { description?: string }).description).toContain(
          'Omit the field to search all three; pass ["node", "way"] to leave relations out.',
        );
      });
    });
  }
});

/**
 * Regression for #59: the documented `layer` set and the `exclude_place_ids` token
 * format lived in `.describe()` prose only, so a generator reading the schema saw two
 * free-form strings and learned the constraint from a live Nominatim 400.
 *
 * Both are `anyOf` over an empty-string literal and the constrained string — a form
 * client submits the whole schema shape, so an untouched field arrives as `""` and must
 * not be refused. The constraint still has to reach the wire as a `pattern`, which is
 * what a generator reads, so these assertions dig it out of the branch that carries it.
 */
describe('advertised Nominatim parameter constraints (#59)', () => {
  const searchProperties = advertisedInputSchema(openstreetmapSearchPlaces.input)
    .properties as Record<string, Record<string, unknown>>;

  /** The single `pattern` a property advertises, whether flat or inside its `anyOf`. */
  function advertisedPattern(property: Record<string, unknown> | undefined): string {
    const branches = (property?.anyOf as Record<string, unknown>[] | undefined) ?? [property ?? {}];
    const patterns = branches.map((branch) => branch?.pattern).filter(Boolean) as string[];
    expect(patterns).toHaveLength(1);
    return patterns[0]!;
  }

  /** True when the property advertises the empty string as an accepted value. */
  function advertisesEmptyString(property: Record<string, unknown> | undefined): boolean {
    const branches = (property?.anyOf as Record<string, unknown>[] | undefined) ?? [];
    return branches.some((branch) => branch?.const === '');
  }

  it('publishes the layer enum as a pattern on openstreetmap_search_places', () => {
    const pattern = new RegExp(advertisedPattern(searchProperties.layer));
    // Asserted by matching rather than by substring: the pattern spells each name as
    // per-letter character classes, since a JSON-Schema pattern carries no `i` flag.
    for (const layer of ['address', 'poi', 'railway', 'natural', 'manmade']) {
      expect(pattern.test(layer)).toBe(true);
    }
    expect(pattern.test('address,poi')).toBe(true);
    expect(pattern.test('bogus')).toBe(false);
    expect(pattern.test('address,bogus')).toBe(false);
  });

  it('publishes the layer pattern case-insensitively, as Nominatim accepts it', () => {
    const pattern = new RegExp(advertisedPattern(searchProperties.layer));
    expect(pattern.test('ADDRESS')).toBe(true);
    expect(pattern.test('Address, poi')).toBe(true);
    expect(pattern.test('BOGUS')).toBe(false);
  });

  it('publishes the same layer pattern on openstreetmap_reverse_geocode', () => {
    const reverseProperties = advertisedInputSchema(openstreetmapReverseGeocode.input)
      .properties as Record<string, Record<string, unknown>>;
    expect(advertisedPattern(reverseProperties.layer)).toBe(
      advertisedPattern(searchProperties.layer),
    );
  });

  it('advertises the empty string alongside the pattern on both layer fields', () => {
    const reverseProperties = advertisedInputSchema(openstreetmapReverseGeocode.input)
      .properties as Record<string, Record<string, unknown>>;
    expect(advertisesEmptyString(searchProperties.layer)).toBe(true);
    expect(advertisesEmptyString(reverseProperties.layer)).toBe(true);
  });

  it('publishes the exclude_place_ids token pattern on the array items', () => {
    const items = searchProperties.exclude_place_ids?.items as Record<string, unknown>;
    const pattern = new RegExp(advertisedPattern(items));
    expect(pattern.test('N13872184444')).toBe(true);
    expect(pattern.test('325649065')).toBe(true);
    expect(pattern.test('garbage')).toBe(false);
    expect(advertisesEmptyString(items)).toBe(true);
  });

  /** The `language` property of each Nominatim tool, as advertised. */
  const languageProperties = [
    openstreetmapSearchPlaces,
    openstreetmapReverseGeocode,
    openstreetmapLookupObjects,
  ].map(
    (definition) =>
      (
        advertisedInputSchema(definition.input).properties as Record<
          string,
          Record<string, unknown>
        >
      ).language,
  );

  it('publishes one language pattern on all three Nominatim tools, beside "" (#134, #144)', () => {
    const patterns = languageProperties.map(advertisedPattern);
    expect(new Set(patterns).size).toBe(1);
    expect(patterns[0]).toBe(
      String.raw`^\s*(?:(?:\*|[A-Za-z]{2,3}(?:_[A-Z][a-z]{3})?(?:_(?:[A-Z]{2}|\d{3}))?(?:_[a-z]+)*(?:-[A-Za-z0-9_]*)*)(?:;\s*[qQ]\s*=\s*[01](?:\.\d+)?)?\s*)?(?:,\s*(?:(?:\*|[A-Za-z]{2,3}(?:_[A-Z][a-z]{3})?(?:_(?:[A-Z]{2}|\d{3}))?(?:_[a-z]+)*(?:-[A-Za-z0-9_]*)*)(?:;\s*[qQ]\s*=\s*[01](?:\.\d+)?)?\s*)?)*$`,
    );
    for (const property of languageProperties) expect(advertisesEmptyString(property)).toBe(true);
  });

  /**
   * Compiled with no flags, as a client compiles it. Rejected: a part Nominatim cannot read,
   * alone or beside a readable one, since the dropped part changes which name comes back.
   * Accepted: whatever follows a tag's first `-`, an empty subtag or one carrying `_` or a digit,
   * since Nominatim answers such a tag from the part before that `-` and the service cuts a
   * digit-bearing subtag. Before the first `-`, a `_` script in title case and a `_` region of two
   * uppercase letters or three digits, in that order, which the service sends with `-` (#144);
   * then `_` suffixes of lowercase letters, as OSM keys them. A POSIX encoding or modifier
   * (`.UTF-8`, `@latin`) is rejected.
   */
  it('accepts every tag form Nominatim reads and rejects the rest (#134, #144)', () => {
    const pattern = new RegExp(advertisedPattern(languageProperties[0]));
    for (const value of [
      'en',
      'EN',
      'En-us',
      'en-us',
      'en-',
      'EN-',
      'en--us',
      'en-_',
      'en-us_',
      'en-US_X',
      'en-x_Y',
      'en-US_4',
      'zh-Hant_',
      'sr-latn_RM',
      'ja_rm-x_Y',
      'zh-Hant',
      'zh-Hant-TW',
      'sr-Latn',
      'be-tarask',
      'ja_rm',
      'JA_rm',
      'zh_pinyin',
      'yue',
      '*',
      'es-419',
      'en-001',
      'es-419,es;q=0.9',
      'en-US,en;q=0.9,*;q=0.5',
      'ja , en',
      'en,,de',
      'en,',
      'en;q=0',
      'en; q=0.5',
      'en;Q=0.5',
      'en;q = 0.5',
      'en;q=0.125',
      'en;q=1.0',
      '   ',
      // #144: the POSIX and ICU spelling of a script and a region, alone, in a list, weighted.
      'en_US',
      'EN_US',
      'pt_BR',
      'es_419',
      'zh_Hant',
      'sr_Latn',
      'zh_Hant_TW',
      'yue_Hant_HK',
      'ja_RM',
      'ja_RM-x',
      'en_US_x',
      'sr_Latn_rm',
      'en_US-x',
      'en_US;q=0.8,fr',
      'en_US,ja_rm;q=0.5,*;q=0.1',
      // … beside a lowercase `_` suffix, which stays as written.
      'en_us',
      'zh_hant',
    ]) {
      expect(pattern.test(value), value).toBe(true);
    }
    for (const value of [
      'English',
      '!!',
      'x-default',
      'i-klingon',
      'etymology',
      'engl',
      'e',
      '-en',
      'en_',
      'en_-x',
      'ja_rm2',
      // #144: an encoding or modifier suffix, a script or region in another shape, a region
      // before a script, or a second script.
      'en_US.UTF-8',
      'sr_RS@latin',
      'en_Us',
      'zh_HANT',
      'en_USA',
      'en_4190',
      'en_41',
      'en_Abc',
      'zh_Hantx',
      'zh_TW_Hant',
      'zh_Hant_Latn',
      // #134: a weight in another shape or after a space, whatever the tag spelling, and an
      // unreadable part beside a readable one.
      'en;q=.5',
      'en;q=1.',
      'en;q=',
      'en;q=-0.5',
      'en ;q=0.5',
      'zh_Hant ;q=0.5',
      'en;q=2',
      'en,!!',
      '!!,en',
      'English,en',
    ]) {
      expect(pattern.test(value), value).toBe(false);
    }
  });

  /** A rejection message reaches the caller in the error; the advertised schema stays as it was. */
  it('keeps every rejection message off the advertised schema (#133, #134)', () => {
    const reverseProperties = advertisedInputSchema(openstreetmapReverseGeocode.input)
      .properties as Record<string, Record<string, unknown>>;
    const advertised = JSON.stringify([
      searchProperties.countrycodes,
      searchProperties.layer,
      searchProperties.exclude_place_ids,
      reverseProperties.layer,
      ...languageProperties,
    ]);
    expect(advertised).not.toContain('Expected');
  });
});

/**
 * #126: `osm_ids` items and `within` advertise the ref grammar as a `pattern`, compiled here
 * from the emitted JSON as a client would compile it. The full form table is the parser's
 * (openstreetmap-osm-ids.test.ts); this proves each pattern reaches the wire and reads one way.
 */
describe('advertised OSM ref patterns (#126)', () => {
  const osmIdItems = (
    advertisedInputSchema(openstreetmapLookupObjects.input).properties as Record<
      string,
      { items?: { type?: string; pattern?: string } }
    >
  ).osm_ids?.items;
  const within = (
    advertisedInputSchema(openstreetmapQueryBbox.input).properties as Record<
      string,
      { anyOf?: { const?: string; pattern?: string }[] }
    >
  ).within;
  const withinPatterns = (within?.anyOf ?? []).flatMap((branch) =>
    branch.pattern ? [branch.pattern] : [],
  );

  const forms = {
    node: ['N240109189', ' n0240109189 ', 'node/240109189', 'https://osm.org/node/240109189'],
    area: [
      'R237385',
      'w13800188',
      '/relation/237385',
      'https://www.openstreetmap.org/relation/237385#map=11/47.61/-122.33',
    ],
    neither: ['node:1', '240109189', 'https://example.com/node/1', 'N1,N2', ''],
  };

  it('puts a string pattern on each osm_ids item and one on within', () => {
    expect(osmIdItems).toMatchObject({ type: 'string', pattern: expect.any(String) });
    expect(withinPatterns).toHaveLength(1);
  });

  it('accepts every ref form on osm_ids and rejects the rest', () => {
    const pattern = new RegExp(osmIdItems?.pattern ?? '');
    for (const raw of [...forms.node, ...forms.area]) expect(pattern.test(raw), raw).toBe(true);
    for (const raw of forms.neither) expect(pattern.test(raw), raw).toBe(false);
  });

  it('accepts only the way and relation forms on within, with "" as its own branch', () => {
    const pattern = new RegExp(withinPatterns[0] ?? '');
    for (const raw of forms.area) expect(pattern.test(raw), raw).toBe(true);
    for (const raw of [...forms.node, ...forms.neither]) expect(pattern.test(raw), raw).toBe(false);
    expect(within?.anyOf).toContainEqual({ type: 'string', const: '' });
  });

  it('uses no lookbehind, lookahead, named group, or inline flag in either pattern', () => {
    for (const pattern of [osmIdItems?.pattern, withinPatterns[0]]) {
      expect(pattern).not.toMatch(/\(\?(?!:)/);
    }
  });
});

/**
 * Regression for #57: every field was optional with no `required`, so an argument
 * generator reading the published schema saw a tool where a call with no arguments at
 * all was valid, and learned otherwise only from the handler's runtime rejection.
 */
describe('advertised search-mode requirement', () => {
  const schema = advertisedInputSchema(openstreetmapSearchPlaces.input);

  it('stays an object schema with no unconditionally-required field', () => {
    // A top-level union would drop `type: "object"` — the MCP spec requires it, and
    // the SDK swaps a non-object schema for an empty one when serving tools/list.
    expect(schema.type).toBe('object');
    // Every field is optional or defaulted, so Zod emits no `required` at the root.
    // The anyOf below is what states the requirement; a root `required` would make
    // one mode mandatory for both.
    expect(schema.required).toBeUndefined();
  });

  it('publishes anyOf over the seven query-mode branches, each branch typed', () => {
    expect(schema.anyOf).toEqual([
      { type: 'object', required: ['query'] },
      { type: 'object', required: ['street'] },
      { type: 'object', required: ['city'] },
      { type: 'object', required: ['county'] },
      { type: 'object', required: ['state'] },
      { type: 'object', required: ['country'] },
      { type: 'object', required: ['postalcode'] },
    ]);
  });

  // A branch declaring its own `properties` generates no request body at all under an
  // OpenAPI converter that builds one model per branch — the arguments are dropped in
  // flight. Every field definition has to stay in the root object.
  it('keeps every field definition in root properties, branches carrying required only', () => {
    const properties = schema.properties as Record<string, { type?: string }>;
    for (const field of ['query', 'street', 'city', 'county', 'state', 'country', 'postalcode']) {
      expect(properties[field]?.type).toBe('string');
    }
    for (const branch of schema.anyOf as Record<string, unknown>[]) {
      expect(Object.keys(branch).sort()).toEqual(['required', 'type']);
    }
  });
});

/**
 * The advertised text every client loads before its first call, measured on the emitted
 * JSON Schema rather than the Zod objects — a `.describe()` that grows only reaches a
 * client through this surface.
 *
 * Coverage is every byte this server authors: the tool `description`, the emitted
 * `inputSchema`, the emitted success schema (`output` extended with `enrichment`, which is
 * where the paging and caveat fields live), and the error-contract `when` clauses the
 * framework concatenates into the `error.data.reason` enum description. The framework's own
 * error envelope, field optionalization, and `examples` array are excluded: they are
 * fixed per tool and no wording change here can move them. The delivered `tools/list` reply
 * is larger for exactly that reason — 54,777 B against a 47,848 B budget when this ceiling
 * was first set.
 *
 * The number is a measured baseline, not a spec. Cutting text is expected; growing past it
 * means a description regrew, and the fix is to justify the new bytes and re-measure, not
 * to raise the ceiling reflexively.
 *
 * Re-measured once since, at 50,760 B, for #71's boundary scope. The 2,912 new bytes are a
 * capability rather than a regrown description: `within` and its `invalid_scope` contract on
 * openstreetmap_query_bbox, the `effectiveArea` and `areasTimestamp` enrichment that report
 * how the boundary resolved and how stale the area database is, and the chaining recipe on
 * the three Nominatim `osm_id` fields plus openstreetmap_query_raw — the ref was already
 * being handed out with nothing saying what consumes it.
 *
 * Re-measured at 51,423 B for #83's list-item match. The new bytes are the
 * `tag_value_match` and per-filter `match` enums on openstreetmap_query_nearby and
 * openstreetmap_query_bbox, the sentence on `tag_value` and `filters` saying exact equality
 * misses semicolon-list values, the `key∋value` form in `effectiveTag`, and the
 * `invalid_tag` condition for a list-item match with no value — without them the
 * undercount reaches the caller as a plausible-looking result.
 *
 * Re-measured at 52,161 B for #84's stray-amenity hint, 738 B over the #83 figure: one
 * sentence on each `amenity` field naming the sibling keys a caller is likely to miss
 * (tourism, leisure, shop, historic, natural), and the `notice` descriptions saying the
 * field now also appears on a page of matches. An `amenity=museum` survey otherwise comes
 * back empty over a city with dozens of museums and reads as "there are none".
 *
 * Re-measured at 52,298 B for #103's nearest-point distance. The new bytes are on
 * openstreetmap_query_nearby's `distance_meters`, which now says what it measures to — the
 * feature's nearest point, 0 inside an area, never 0 for a route — and on `lat`/`lon`, which
 * name the bounding-box center they always were. Without them a caller reads a 0 m park whose
 * coordinates sit a kilometre away as a contradiction.
 *
 * Re-measured at 52,771 B for #104 and #106. 312 B are the `overpass_gateway_timeout` and
 * `overpass_unavailable` `when` clauses on the three Overpass tools, which now say a 504 or
 * 408 whose remark names a busy or stopped dispatcher is the endpoint refusing the query,
 * not the query outrunning a budget — the one place a caller learns that shrinking the
 * query will not help. 161 B are on openstreetmap_query_raw: the `query` sentence naming
 * the `[maxsize:268435456]` it adds when the query carries none, and `effectiveQuery`
 * saying that injection shows there, so a caller reading its own query back can tell the
 * directive did not come from them.
 *
 * Re-measured at 52,942 B for #107, 171 B over the #104/#106 figure: the `result_too_large`
 * `when` clause on the three Overpass tools, 57 B each, now also names the 64 MiB the server
 * reads from one response. It named only the memory remark, so a caller whose response
 * passed the ceiling read a contract that did not describe what happened to it.
 *
 * Re-measured at 54,688 B for #82 and #105. #82's 588 B are on openstreetmap_lookup_objects:
 * `not_found` and the tool description now say the list holds IDs with no Nominatim record,
 * which includes live objects Nominatim does not index, and a `notice` field carries the
 * openstreetmap_query_raw check that tells the two apart. The old wording read as "deleted".
 * #105's 1,158 B are a capability: an over-cap `limit` on four tools and an over-50 `osm_ids`
 * are now served up to the cap instead of rejected, so each `limit` description names its
 * per-call value and the clamp, the four tools gain `limitNotice`, and lookup gains
 * `deferred_ids`; the removed `max_element_bytes` ceiling took its sentence off `maxElementBytes`.
 *
 * Re-measured at 54,817 B, 129 B over, for the center-only fallback on
 * openstreetmap_query_nearby: when the response carrying a survey's geometry passes the 64 MiB
 * read ceiling, the call is served ranked by bounding-box center rather than failing.
 * `distance_meters` now says it can measure to the center, and `notice` says it reports when it
 * did; without them a center distance reads as a nearest-point one.
 *
 * Re-measured at 54,960 B, 143 B over, for openstreetmap_search_places. 151 B are #119's
 * `request_too_long` `when` clause: a long `exclude_place_ids` walk ends on HTTP 414, which
 * read as a retryable `upstream_error`. 13 B are `upstream_error`'s `when` naming the 400 and
 * 414 it no longer covers. #115's rewording of the paging fields, which offer
 * `nextExcludeIds` on every non-empty page rather than only a full one, nets -9 B.
 *
 * Plus 135 B for #117 on openstreetmap_query_bbox: `effectiveArea` now names the boundary a
 * `within` ref reached by its name, boundary, and admin_level tags, and says to check the name,
 * since a mistyped ref resolves to some other boundary as readily as to the intended one.
 *
 * Re-measured at 55,570 B, 475 B over. 397 B are #113 and #114 on openstreetmap_query_nearby:
 * the description says an area containing the point matches at 0 m whatever the radius,
 * `areasTimestamp` dates the area index that check read, `notice` says when the check could not
 * run, and `element_types` says relations are searched unless left out. 64 B are that same
 * `element_types` sentence on openstreetmap_query_bbox. 14 B are `upstream_error`'s `when` on
 * openstreetmap_reverse_geocode and openstreetmap_lookup_objects naming the HTTP 400 that maps to
 * `invalid_parameters` instead.
 *
 * Re-measured at 55,777 B, 207 B over, for #120: 69 B on each of the three Nominatim tools,
 * whose `upstream_error` `when` now also names a request Nominatim never answered (connection
 * refused, host not found, or timed out). Those failures reached the caller as the framework's
 * bare `ServiceUnavailable` or `Timeout`, with no reason and no recovery hint, outside every
 * declared entry.
 *
 * Re-measured at 59,236 B, 3,459 B over. 2,349 B are #125 and #127: `tag_keys` and
 * `effectiveTagKeys` on openstreetmap_query_nearby and openstreetmap_query_bbox, `sort_by` and
 * `unrankedCount` on openstreetmap_query_bbox, and the `elements` sentence stating bbox's default
 * order. 789 B are #126: the ref grammar advertised on `osm_ids` and `within`, the over-range id
 * named in `invalid_id_format` and `invalid_scope`, and `limit` on four tools advertising the
 * safe-integer `maximum` Zod emits for `.int()` in place of 10,000. 170 B are #124's spelling
 * hint in the two `notice` descriptions; 151 B are #123's `query_unsupported` entry on
 * openstreetmap_query_raw.
 *
 * Re-measured at 59,244 B, 8 B over, for #129: `invalid_scope`'s `when` on
 * openstreetmap_query_bbox now names a `within` id of 0, which is refused before any query
 * where it used to reach Overpass and come back as a bare HTTP 400.
 *
 * Re-measured at 61,179 B, 1,935 B over. 1,038 B are #134: `language` on the three Nominatim
 * tools, 346 B each, now advertises the pattern it is validated by and the forms it takes; a
 * value Nominatim could not read used to be dropped with nothing saying so. 546 B are #132: the
 * optional `addresstype` on each result of the same three tools, 182 B each, which is what tells
 * same-name administrative boundaries apart. 137 B are #131 on openstreetmap_query_raw: the
 * description, `max_element_bytes`, and `withheldNotice` now say an element arrives whole unless
 * a budget is set, where a default budget withheld geometry and members the query had printed.
 * 82 B are #136: `notice` on openstreetmap_query_nearby and openstreetmap_query_bbox, 41 B each,
 * names the name search an exact name that matched nothing is pointed to. 27 B are
 * openstreetmap_search_places' `notice`, which said an exhausted walk means the query matched;
 * the server cannot know that of IDs it was only told to exclude. openstreetmap_query_raw's
 * `notice` gave 10 B back, naming the filters and bounds to check in place of the query syntax.
 * 65 B are openstreetmap_reverse_geocode's `no_coverage` `when`, which named open ocean and
 * unmapped territory alone; a zoom or a `layer` without `address` that finds nothing draws it too
 * (#137). 50 B are `max_element_bytes` on openstreetmap_query_raw, which said `withheldNotice`
 * names the offset and budget of every withheld element; it names the first three.
 *
 * Re-measured at 61,443 B, 264 B over, for #144: the `language` pattern on the three Nominatim
 * tools, 88 B each (218 → 306 B of pattern JSON), now accepts a `_` script and a `_` region right
 * after the primary subtag (`zh_Hant`, `en_US`), the POSIX and ICU spelling a caller copies from
 * a locale identifier. It only widens; the rejection message changed too, but it never reaches
 * the advertised schema.
 *
 * Re-measured at 61,447 B, 4 B over, for #141 and #142 on openstreetmap_query_raw. `offset` now
 * names the 25 MiB response-size ceiling beside the 100000-element one, since either leaves a
 * result uncached (+4 B). The description, `max_element_bytes`, and `elements` stop calling the
 * withheld keys arrays, now that a derived element's object `geometry` is withheld too (net 0 B).
 *
 * Re-measured at 61,660 B, 213 B over, for the same ceilings on the other two Overpass tools.
 * openstreetmap_query_bbox's `offset` promised that re-paging costs no extra upstream request,
 * which a result past 100000 elements or 25 MiB breaks; it now names both, as query_raw's does.
 * openstreetmap_query_nearby's names the 100000-element one, the only one a ranked result meets.
 *
 * Re-measured at 61,726 B (+66 B) for #145. The nearby notice also reports candidates
 * across the antimeridian whose distance Overpass supplied too little data to measure.
 *
 * Re-measured at 62,235 B (+509 B) for #146. The three Nominatim tools disclose
 * omitted fallbacks in languageNotice and classify a persistent HTTP 414 as request_too_long.
 *
 * Re-measured at 64,048 B (+1,813 B) for #149, #150, #151, #152, and #153. 428 B are #149 on
 * openstreetmap_query_raw: the optional `snapshot_date` output field (312 B) and `data_timestamp`
 * noting it still reports the endpoint's current database time on a `[date:...]` snapshot query
 * (116 B). 585 B are #150: `osm_id` on the three Nominatim tools (111 B each, 333 B total) and
 * openstreetmap_query_raw's description (108 B) noting `rel(<id>);map_to_area` selects nothing
 * for relations without an Overpass area such as unnamed multipolygons, plus
 * openstreetmap_query_nearby's description (+144 B) clarifying which containing ways and relations
 * match at 0 m versus outline-in-radius. 264 B are #151 on openstreetmap_query_raw: the optional
 * `areasTimestamp` enrichment field. 254 B are #152 on openstreetmap_query_nearby and
 * openstreetmap_query_bbox (127 B each): `amenity`, `tag_value`, and `filters[].value` noting `"*"`
 * resolves to key existence on primary feature keys. 282 B are #153 on the same two tools (141 B
 * each): `filters` and `invalid_tag`'s `when` stating the per-context metacharacter rules
 * (`" \ [ ] ; ( )` in keys; `" \` in exact values; `" \ ;` in `list_item` values). #154 and #155
 * add 0 B to the advertised schema.
 *
 * Re-measured at 70,602 B (+6,554 B) for #156, #159, #160, #161, #162, #163, #164, #165, and #166
 * (#158 adds 0 B to the advertised schema): #161 adds `namedetails` input/output and honest
 * `extratags`/`tagSelectionCaveat` subset wording across all three Nominatim tools; #163 adds
 * `"in"` category phrasing guidance on `openstreetmap_search_places` `query`; #164 adds
 * `distance_meters` (~11 m tolerance) to `openstreetmap_reverse_geocode`; #165 adds
 * `geometry_tolerance_meters` input and `geometry` output to `openstreetmap_lookup_objects`; #159
 * adds `openstreetmap_search_places` guidance to `openstreetmap_query_nearby` `lat`/`lon`; #156
 * updates blank-value key-existence wording on `openstreetmap_query_nearby` and
 * `openstreetmap_query_bbox`; #162 notes everyday `amenity` terms in their `notice` descriptions;
 * #160 adds `extends_outside` and overlap/crossing wording to `openstreetmap_query_bbox`; and #166
 * adds `include_edit_info`, `last_edited`/`version`/`changeset`, and `query_unsupported` to both
 * convenience Overpass tools.
 */
describe('advertised catalog budget', () => {
  const ADVERTISED_TEXT_CEILING_BYTES = 70_631;

  const definitions = [
    openstreetmapSearchPlaces,
    openstreetmapReverseGeocode,
    openstreetmapLookupObjects,
    openstreetmapQueryNearby,
    openstreetmapQueryBbox,
    openstreetmapQueryRaw,
  ];

  /** Serialized UTF-8 bytes — what the value costs on the wire, not its UTF-16 length. */
  function serializedBytes(value: unknown): number {
    return new TextEncoder().encode(JSON.stringify(value)).byteLength;
  }

  /**
   * The success schema as advertised: `output` extended with `enrichment`, which is how
   * the framework merges the two before emission.
   */
  function advertisedOutputSchema(definition: (typeof definitions)[number]): unknown {
    const enrichment = definition.enrichment as z.ZodRawShape | undefined;
    const schema = enrichment ? definition.output.extend(enrichment) : definition.output;
    return z.toJSONSchema(schema as z.ZodType, { target: SDK_TARGET, io: 'output' });
  }

  /** The `when` clauses, in the shape the framework folds into the reason enum. */
  function advertisedErrorReasons(definition: (typeof definitions)[number]): string {
    return (definition.errors ?? []).map((entry) => `\`${entry.reason}\`: ${entry.when}`).join(' ');
  }

  function advertisedBytes(definition: (typeof definitions)[number]): number {
    return serializedBytes({
      name: definition.name,
      title: definition.title,
      description: definition.description,
      inputSchema: advertisedInputSchema(definition.input),
      outputSchema: advertisedOutputSchema(definition),
      errorReasons: advertisedErrorReasons(definition),
    });
  }

  it('keeps the six-tool advertised text within the measured ceiling', () => {
    const total = definitions.reduce((sum, definition) => sum + advertisedBytes(definition), 0);
    expect(total).toBeLessThanOrEqual(ADVERTISED_TEXT_CEILING_BYTES);
  });

  it('keeps openstreetmap_search_places, the heaviest tool, under a third of the budget', () => {
    const heaviest = advertisedBytes(openstreetmapSearchPlaces);
    expect(heaviest).toBeLessThanOrEqual(ADVERTISED_TEXT_CEILING_BYTES / 3);
  });
});

/**
 * The facts prior issues put on the wire, pinned by name rather than by prose length.
 * Every entry is a decision a tightening pass must not quietly undo: #52's per-moment
 * tag-selection signals, #55's `exclude_place_ids` walk, #39's two-case `notice`, #54's
 * `element_types` floor, and the declared error reasons.
 */
describe('advertised facts held by prior decisions', () => {
  const nominatimTools = [
    openstreetmapSearchPlaces,
    openstreetmapReverseGeocode,
    openstreetmapLookupObjects,
  ];

  const allTools = [
    ...nominatimTools,
    openstreetmapQueryNearby,
    openstreetmapQueryBbox,
    openstreetmapQueryRaw,
  ];

  /** The `tagSelectionCaveat` description a Nominatim tool advertises. */
  function caveatDescription(definition: (typeof nominatimTools)[number]): string {
    const field = (definition.enrichment as Record<string, z.ZodType | undefined>)
      .tagSelectionCaveat;
    expect(field).toBeDefined();
    return field?.description ?? '';
  }

  /** An `openstreetmap_search_places` enrichment field description, by key. */
  function searchEnrichmentDescription(key: string): string {
    const field = (openstreetmapSearchPlaces.enrichment as Record<string, z.ZodType | undefined>)[
      key
    ];
    expect(field).toBeDefined();
    return field?.description ?? '';
  }

  /** The advertised `openstreetmap_search_places` input properties, keyed by field name. */
  function searchInputProperties(): Record<string, { description?: string; maximum?: number }> {
    return advertisedInputSchema(openstreetmapSearchPlaces.input).properties as Record<
      string,
      { description?: string; maximum?: number }
    >;
  }

  type OutputSchemaNode = {
    type?: string;
    description?: string;
    required?: string[];
    properties?: Record<string, OutputSchemaNode>;
    items?: OutputSchemaNode;
  };

  /** A tool's emitted output JSON Schema (`io: 'output'`), typed for property assertions. */
  function outputJsonSchema(definition: (typeof allTools)[number]): OutputSchemaNode {
    return z.toJSONSchema(definition.output as z.ZodType, {
      target: SDK_TARGET,
      io: 'output',
    }) as OutputSchemaNode;
  }

  /**
   * Every `extratags` description in the three Nominatim tools' emitted output schemas.
   * Walked rather than indexed: the field sits under `results[].extratags` on two tools and
   * `result.extratags` on the third, and the assertion is about the text, not the path.
   */
  function extratagsOutputDescriptions(): string[] {
    const found: string[] = [];
    const visit = (node: unknown): void => {
      if (Array.isArray(node)) {
        for (const entry of node) visit(entry);
        return;
      }
      if (node === null || typeof node !== 'object') return;
      const record = node as Record<string, unknown>;
      const extratags = (record.properties as Record<string, unknown> | undefined)?.extratags as
        | { description?: string }
        | undefined;
      if (extratags?.description) found.push(extratags.description);
      for (const value of Object.values(record)) visit(value);
    };
    for (const definition of nominatimTools) {
      visit(z.toJSONSchema(definition.output as z.ZodType, { target: SDK_TARGET, io: 'output' }));
    }
    expect(found).toHaveLength(nominatimTools.length);
    return found;
  }

  const OVERPASS_TOOL_NAMES = [
    'openstreetmap_query_nearby',
    'openstreetmap_query_bbox',
    'openstreetmap_query_raw',
  ];

  it('#52: every tagSelectionCaveat field names all three Overpass tools', () => {
    for (const definition of nominatimTools) {
      for (const name of OVERPASS_TOOL_NAMES) {
        expect(caveatDescription(definition)).toContain(name);
      }
    }
  });

  it('#52: every tagSelectionCaveat field keeps the decorates-not-selects distinction', () => {
    for (const definition of nominatimTools) {
      expect(caveatDescription(definition)).toMatch(
        /decorates the returned objects rather than selecting them/i,
      );
    }
  });

  it('#52/#161: the caveat field states its own emission condition, which differs per tool', () => {
    expect(caveatDescription(openstreetmapSearchPlaces)).toContain(
      'Present on every successful response.',
    );
    for (const definition of [openstreetmapReverseGeocode, openstreetmapLookupObjects]) {
      expect(caveatDescription(definition)).toContain(
        'Present when extratags or namedetails was requested.',
      );
    }
  });

  it('#161: every tagSelectionCaveat field states honest tag-subset semantics', () => {
    for (const definition of nominatimTools) {
      const description = caveatDescription(definition);
      expect(description).not.toMatch(/an absent (attribute )?tag describes/i);
      expect(description).toContain('namedetails');
      expect(description).toContain('address/main fields');
      expect(description).toContain('unimported keys');
      expect(description).toContain('openstreetmap_query_raw');
    }
  });

  it('#52: every extratags output field names physical attribute tags', () => {
    for (const description of extratagsOutputDescriptions()) {
      for (const tag of ['surface', 'tracktype', 'sac_scale', 'ele', 'access']) {
        expect(description).toContain(tag);
      }
    }
  });

  it('#52/#161: every extratags output field states honest subset and absence semantics', () => {
    for (const description of extratagsOutputDescriptions()) {
      expect(description).not.toMatch(/an absent (attribute )?tag describes/i);
      expect(description).toContain('namedetails');
      expect(description).toContain('address/primary tags');
      expect(description).toContain('unimported keys');
      expect(description).toContain('openstreetmap_query_raw');
    }
  });

  it('#161: all three Nominatim tools advertise namedetails input and output', () => {
    for (const definition of nominatimTools) {
      const inputProps = advertisedInputSchema(definition.input).properties as Record<
        string,
        { type?: string; default?: unknown; description?: string }
      >;
      expect(inputProps.namedetails).toMatchObject({ type: 'boolean', default: false });
      expect(inputProps.namedetails?.description).toContain('extratags');

      const outSchema = outputJsonSchema(definition);
      const itemProps =
        outSchema.properties?.result?.properties ??
        outSchema.properties?.results?.items?.properties;
      expect(itemProps?.namedetails?.type).toBe('object');
      expect(itemProps?.namedetails?.description).toContain('openstreetmap_query_raw');
    }
  });

  it('#163: search_places query description covers "in" category phrasing and hierarchy rules', () => {
    const queryDescription = searchInputProperties().query?.description ?? '';
    for (const phrase of [
      '"pharmacy in Seattle"',
      'best-ranked',
      'openstreetmap_query_bbox',
      'within',
      'Beinecke Library, New Haven',
    ]) {
      expect(queryDescription).toContain(phrase);
    }
  });

  it('#164: reverse_geocode advertises distance_meters and its ~11 m simplification tolerance', () => {
    expect(openstreetmapReverseGeocode.description).toContain('distance_meters');
    expect(openstreetmapReverseGeocode.description).toContain('~11 m');
    const outSchema = outputJsonSchema(openstreetmapReverseGeocode);
    expect(outSchema.properties?.result?.properties?.distance_meters?.type).toBe('number');
    expect(outSchema.properties?.result?.properties?.distance_meters?.description).toContain(
      '~11 m',
    );
    expect(outSchema.properties?.result?.required ?? []).not.toContain('distance_meters');
  });

  it('#165: lookup_objects advertises geometry_tolerance_meters input and geometry output', () => {
    const inputSchema = advertisedInputSchema(openstreetmapLookupObjects.input);
    const inputProps = inputSchema.properties as Record<
      string,
      { type?: string; minimum?: number; default?: unknown; description?: string }
    >;
    expect(inputProps.geometry_tolerance_meters).toMatchObject({ type: 'number', minimum: 0 });
    expect(inputProps.geometry_tolerance_meters).not.toHaveProperty('default');
    expect(inputSchema.required ?? []).not.toContain('geometry_tolerance_meters');

    const outSchema = outputJsonSchema(openstreetmapLookupObjects);
    expect(outSchema.properties?.results?.items?.properties?.geometry?.type).toBe('object');
    expect(outSchema.properties?.results?.items?.required ?? []).not.toContain('geometry');
  });

  it('#159: query_nearby advertises required lat/lon pointing to openstreetmap_search_places', () => {
    const inputSchema = advertisedInputSchema(openstreetmapQueryNearby.input);
    expect(inputSchema.required).toEqual(['lat', 'lon']);
    const inputProps = inputSchema.properties as Record<string, { description?: string }>;
    expect(inputProps.lat?.description).toContain('openstreetmap_search_places');
    expect(inputProps.lon?.description).toContain('openstreetmap_search_places');
  });

  it('#160/#166: convenience Overpass tools advertise include_edit_info, edit metadata, and extends_outside', () => {
    for (const definition of [openstreetmapQueryNearby, openstreetmapQueryBbox]) {
      const inputSchema = advertisedInputSchema(definition.input);
      const inputProps = inputSchema.properties as Record<
        string,
        { type?: string; default?: unknown; description?: string }
      >;
      expect(inputProps.include_edit_info).toMatchObject({ type: 'boolean', default: false });
      expect(inputSchema.required ?? []).not.toContain('include_edit_info');

      const outSchema = outputJsonSchema(definition);
      const itemProps = outSchema.properties?.elements?.items?.properties;
      const itemRequired = outSchema.properties?.elements?.items?.required ?? [];
      expect(itemProps?.last_edited?.type).toBe('string');
      expect(itemProps?.version?.type).toBe('number');
      expect(itemProps?.changeset?.type).toBe('number');
      for (const field of ['last_edited', 'version', 'changeset']) {
        expect(itemRequired).not.toContain(field);
      }

      if (definition === openstreetmapQueryBbox) {
        expect(itemProps?.extends_outside?.type).toBe('boolean');
        expect(itemRequired).not.toContain('extends_outside');
      } else {
        expect(itemProps).not.toHaveProperty('extends_outside');
      }
    }
  });

  it('#39: the search_places notice field documents the cap case and the exhausted case', () => {
    const description = searchEnrichmentDescription('notice');
    expect(description).toContain('capped');
    expect(description).toContain('exhausted');
  });

  it('#39: the notice field says to tell the two cases apart by truncated and the count', () => {
    const description = searchEnrichmentDescription('notice');
    expect(description).toMatch(/truncated and the result count/i);
    expect(description).toMatch(/not by this field's presence/i);
  });

  it('#55: exclude_place_ids names the nextExcludeIds retrieval mechanism', () => {
    expect(searchInputProperties().exclude_place_ids?.description).toContain('nextExcludeIds');
  });

  it('#55: exclude_place_ids names the zero-result termination signal', () => {
    expect(searchInputProperties().exclude_place_ids?.description).toMatch(/returns zero results/i);
  });

  it('#55: nextExcludeIds points back at exclude_place_ids and names its token forms', () => {
    const description = searchEnrichmentDescription('nextExcludeIds');
    expect(description).toContain('exclude_place_ids');
    expect(description).toContain('N/W/R + osm_id');
    expect(description).toContain('place_id');
  });

  it('#55: truncated states the probe and that absence is not exhaustion', () => {
    const description = searchEnrichmentDescription('truncated');
    expect(description).toMatch(/probe/i);
    expect(description).toMatch(/relevance cutoff/i);
    expect(description).toMatch(/absence is not exhaustion/i);
  });

  /**
   * #55 pinned `maximum: 40` here. #105 moved the 40 from a schema rejection to a clamp, so
   * the 40 lives in the description, which says what a larger value gets. A count input takes
   * no `.max()` above its clamp, so the advertised `maximum` is the bound Zod emits for every
   * `.int()`, `Number.MAX_SAFE_INTEGER`, and no authored ceiling.
   */
  it('#55/#105: the limit field names the 40-result ceiling and the clamp above it', () => {
    const limit = searchInputProperties().limit;
    expect(limit?.maximum).toBe(Number.MAX_SAFE_INTEGER);
    expect(limit?.description).toContain(
      "up to 40 (Nominatim's own ceiling); a larger value is served as 40 and limitNotice says so",
    );
  });

  /**
   * #105: the advertised schema loosens only the output-size bounds — `osm_ids` `maxItems`
   * 50 → 500, `limit` and `max_element_bytes` lose their authored `maximum` — and each
   * description states the per-call value and what a larger one gets.
   */
  it('#105: osm_ids advertises maxItems 500 and the 50-per-call deferral', () => {
    const osmIds = (
      advertisedInputSchema(openstreetmapLookupObjects.input).properties as Record<
        string,
        { maxItems?: number; description?: string }
      >
    ).osm_ids;
    expect(osmIds?.maxItems).toBe(500);
    expect(osmIds?.description).toContain(
      'the first 50 unique IDs are looked up per call, the rest returned under deferred_ids',
    );
  });

  it('#105: each Overpass limit advertises the 500 clamp and no authored maximum', () => {
    for (const definition of [
      openstreetmapQueryNearby,
      openstreetmapQueryBbox,
      openstreetmapQueryRaw,
    ]) {
      const limit = (
        advertisedInputSchema(definition.input).properties as Record<
          string,
          { maximum?: number; minimum?: number; description?: string }
        >
      ).limit;
      expect(limit?.maximum).toBe(Number.MAX_SAFE_INTEGER);
      expect(limit?.minimum).toBe(1);
      expect(limit?.description).toContain(
        'up to 500 per call; a larger value is served as 500 and limitNotice says so',
      );
    }
  });

  /**
   * Zod emits every `.int()` with `maximum: Number.MAX_SAFE_INTEGER` (offset carries the
   * same), so "no maximum" on the wire is that integer bound and no authored ceiling.
   */
  it('#105: max_element_bytes advertises its floor and no authored maximum', () => {
    const properties = advertisedInputSchema(openstreetmapQueryRaw.input).properties as Record<
      string,
      { minimum?: number; maximum?: number }
    >;
    expect(properties.max_element_bytes?.minimum).toBe(1_000);
    expect(properties.max_element_bytes?.maximum).toBe(Number.MAX_SAFE_INTEGER);
    expect(properties.offset?.maximum).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('#131: max_element_bytes advertises no default, and both texts say elements arrive whole', () => {
    const field = (
      advertisedInputSchema(openstreetmapQueryRaw.input).properties as Record<
        string,
        { default?: unknown; description?: string }
      >
    ).max_element_bytes;
    expect(field).not.toHaveProperty('default');
    expect(field?.description).toContain('Omitted, every element arrives whole.');
    expect(field?.description).toContain(
      'withheldNotice then names the budget that returns the whole page',
    );
    expect(openstreetmapQueryRaw.description).toContain(
      'Every element arrives whole unless max_element_bytes is set',
    );
  });

  it('#54: element_types keeps its minItems floor and says why an empty array is rejected', () => {
    for (const definition of [openstreetmapQueryBbox, openstreetmapQueryNearby]) {
      const properties = advertisedInputSchema(definition.input).properties as Record<
        string,
        { minItems?: number; description?: string }
      >;
      expect(properties.element_types?.minItems).toBe(1);
      expect(properties.element_types?.description).toMatch(
        /an empty array is rejected because it can only match nothing/i,
      );
    }
  });

  it('#84: amenity names the sibling keys and notice says it can appear on any page', () => {
    for (const definition of [openstreetmapQueryNearby, openstreetmapQueryBbox]) {
      const properties = advertisedInputSchema(definition.input).properties as Record<
        string,
        { description?: string }
      >;
      for (const key of ['tourism', 'leisure', 'shop', 'historic', 'natural']) {
        expect(properties.amenity?.description).toContain(key);
      }
      expect(properties.amenity?.description).toContain('tag_key and tag_value');
      const notice = (definition.enrichment as Record<string, z.ZodType | undefined>).notice;
      expect(notice?.description).toContain('On any page');
      expect(notice?.description).not.toContain('Absent when results were returned');
    }
  });

  it.each([
    { tool: openstreetmapQueryRaw, ceilings: ['100000 elements', '25 MiB'] },
    { tool: openstreetmapQueryBbox, ceilings: ['100000 elements', '25 MiB'] },
    { tool: openstreetmapQueryNearby, ceilings: ['100000 elements'] },
  ])('keeps the $tool.name cache ceilings literal on the offset field', ({ tool, ceilings }) => {
    const properties = advertisedInputSchema(tool.input).properties as Record<
      string,
      { description?: string }
    >;
    for (const ceiling of ceilings) expect(properties.offset?.description).toContain(ceiling);
    expect(properties.offset?.description).toContain('served uncached');
  });

  it('still declares every error reason each tool shipped with', () => {
    const declared = {
      openstreetmap_search_places: [
        'no_results',
        'conflicting_query_mode',
        'missing_query_mode',
        'bounded_without_viewbox',
        'invalid_viewbox',
        'invalid_parameters',
        'request_too_long',
        'rate_limited',
        'upstream_error',
      ],
      openstreetmap_reverse_geocode: [
        'no_coverage',
        'invalid_parameters',
        'request_too_long',
        'rate_limited',
        'upstream_error',
      ],
      openstreetmap_lookup_objects: [
        'invalid_id_format',
        'invalid_parameters',
        'request_too_long',
        'rate_limited',
        'upstream_error',
      ],
      openstreetmap_query_nearby: [
        'invalid_tag',
        'query_timeout',
        'result_too_large',
        'rate_limited',
        'upstream_error',
        'overpass_gateway_timeout',
        'overpass_unavailable',
        'endpoints_exhausted',
        'endpoints_unavailable',
        'endpoints_rejected',
        'query_unsupported',
        'pacer_shed',
      ],
      openstreetmap_query_bbox: [
        'invalid_scope',
        'invalid_bbox',
        'invalid_tag',
        'query_timeout',
        'result_too_large',
        'rate_limited',
        'upstream_error',
        'overpass_gateway_timeout',
        'overpass_unavailable',
        'endpoints_exhausted',
        'endpoints_unavailable',
        'endpoints_rejected',
        'query_unsupported',
        'pacer_shed',
      ],
      openstreetmap_query_raw: [
        'query_error',
        'query_timeout',
        'result_too_large',
        'rate_limited',
        'upstream_error',
        'overpass_gateway_timeout',
        'overpass_unavailable',
        'endpoints_exhausted',
        'endpoints_unavailable',
        'endpoints_rejected',
        'query_unsupported',
        'pacer_shed',
      ],
    } as const;

    for (const definition of allTools) {
      const reasons = (definition.errors ?? []).map((entry) => entry.reason);
      expect(reasons).toEqual(declared[definition.name as keyof typeof declared]);
    }
  });

  /**
   * #138: the level each declared reason's `Error in tool:` record logs at. An outcome the request
   * alone decides — the same call draws it on every attempt — declares `notice`; one that upstream
   * availability, throttling, load, or a misconfigured endpoint decides keeps the default `error`.
   * `query_timeout` is wall-clock, which load moves, and `upstream_error` on the Overpass tools
   * also carries dispatcher outages, so both keep `error`.
   */
  it('logs each declared reason at its pinned level (#138)', () => {
    const levels = {
      openstreetmap_search_places: {
        no_results: 'notice',
        conflicting_query_mode: 'notice',
        missing_query_mode: 'notice',
        bounded_without_viewbox: 'notice',
        invalid_viewbox: 'notice',
        invalid_parameters: 'notice',
        request_too_long: 'notice',
        rate_limited: 'error',
        upstream_error: 'error',
      },
      openstreetmap_reverse_geocode: {
        no_coverage: 'notice',
        invalid_parameters: 'notice',
        request_too_long: 'notice',
        rate_limited: 'error',
        upstream_error: 'error',
      },
      openstreetmap_lookup_objects: {
        invalid_id_format: 'notice',
        invalid_parameters: 'notice',
        request_too_long: 'notice',
        rate_limited: 'error',
        upstream_error: 'error',
      },
      openstreetmap_query_nearby: {
        invalid_tag: 'notice',
        query_timeout: 'error',
        result_too_large: 'notice',
        rate_limited: 'error',
        upstream_error: 'error',
        overpass_gateway_timeout: 'error',
        overpass_unavailable: 'error',
        endpoints_exhausted: 'error',
        endpoints_unavailable: 'error',
        endpoints_rejected: 'error',
        query_unsupported: 'notice',
        pacer_shed: 'error',
      },
      openstreetmap_query_bbox: {
        invalid_scope: 'notice',
        invalid_bbox: 'notice',
        invalid_tag: 'notice',
        query_timeout: 'error',
        result_too_large: 'notice',
        rate_limited: 'error',
        upstream_error: 'error',
        overpass_gateway_timeout: 'error',
        overpass_unavailable: 'error',
        endpoints_exhausted: 'error',
        endpoints_unavailable: 'error',
        endpoints_rejected: 'error',
        query_unsupported: 'notice',
        pacer_shed: 'error',
      },
      openstreetmap_query_raw: {
        query_error: 'notice',
        query_timeout: 'error',
        result_too_large: 'notice',
        rate_limited: 'error',
        upstream_error: 'error',
        overpass_gateway_timeout: 'error',
        overpass_unavailable: 'error',
        endpoints_exhausted: 'error',
        endpoints_unavailable: 'error',
        endpoints_rejected: 'error',
        query_unsupported: 'notice',
        pacer_shed: 'error',
      },
    } as const;

    for (const definition of allTools) {
      // An entry with no `severity` logs at `error`, the only level `severity` cannot name.
      const entries: readonly ErrorContract[] = definition.errors ?? [];
      expect(
        Object.fromEntries(entries.map((entry) => [entry.reason, entry.severity ?? 'error'])),
      ).toEqual(levels[definition.name as keyof typeof levels]);
    }
  });

  /**
   * #87: an all-refused call is an endpoint configuration fault, not a property of
   * the query, so every Overpass tool gives the caller the same next step for it —
   * unlike the size-dependent hints, which name each tool's own scope parameters.
   */
  it('#87: declares endpoints_rejected identically on all three Overpass tools', () => {
    const entries = [openstreetmapQueryNearby, openstreetmapQueryBbox, openstreetmapQueryRaw].map(
      (definition) => definition.errors?.find((entry) => entry.reason === 'endpoints_rejected'),
    );
    for (const entry of entries) {
      expect(entry).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        retryable: false,
        thrownBy: 'service',
      });
    }
    expect(new Set(entries.map((entry) => entry?.recovery)).size).toBe(1);
    expect(new Set(entries.map((entry) => entry?.when)).size).toBe(1);
    const hint = entries[0]?.recovery ?? '';
    for (const fact of ['404', '401', '403', 'OSM_OVERPASS_BASE_URL', 'OSM_OVERPASS_ENDPOINTS']) {
      expect(hint).toContain(fact);
    }
  });

  it('gives every declared reason a condition and a remedy of its own', () => {
    for (const definition of allTools) {
      for (const entry of definition.errors ?? []) {
        expect(entry.when.trim().length).toBeGreaterThan(0);
        // The linter's own floor for a hint that names an action rather than gesturing at one.
        expect(entry.recovery.trim().split(/\s+/).length).toBeGreaterThanOrEqual(5);
      }
    }
  });
});

/**
 * `thrownBy: 'service'` is lint-only: it tells `error-contract-unthrown` that a reason is
 * produced below the handler. Every handler here also re-throws through a computed reason,
 * which makes the linter skip the definition entirely, so these rules are enforced here
 * instead. A marker on a reason the handler throws itself would hide a dead entry; a marker
 * that differs between tools sharing one service means one of them is wrong.
 */
describe('error-contract provenance markers', () => {
  const siblingGroups = {
    nominatim: [openstreetmapSearchPlaces, openstreetmapReverseGeocode, openstreetmapLookupObjects],
    overpass: [openstreetmapQueryNearby, openstreetmapQueryBbox, openstreetmapQueryRaw],
  };

  /** Widened to the framework's entry type: an unmarked entry's literal type has no `thrownBy`. */
  const entriesOf = (definition: { errors?: readonly ErrorContract[] }): readonly ErrorContract[] =>
    definition.errors ?? [];

  for (const [service, definitions] of Object.entries(siblingGroups)) {
    it(`marks a reason identically on every ${service} tool that declares it`, () => {
      const markings = new Map<string, boolean>();
      for (const definition of definitions) {
        for (const entry of entriesOf(definition)) {
          const marked = entry.thrownBy === 'service';
          expect(marked, entry.reason).toBe(markings.get(entry.reason) ?? marked);
          markings.set(entry.reason, marked);
        }
      }
    });

    it(`never marks a reason a ${service} handler throws through a literal ctx.fail`, () => {
      for (const definition of definitions) {
        const source = definition.handler.toString();
        for (const entry of entriesOf(definition)) {
          if (entry.thrownBy !== 'service') continue;
          expect(source).not.toMatch(new RegExp(`ctx\\.fail\\(\\s*['"]${entry.reason}['"]`));
        }
      }
    });
  }
});

/**
 * #125 and #127 as clients receive them: `tag_keys` carries its 50-key ceiling and no floor,
 * since `[]` reads as the full tag set; `sort_by` is a closed object whose order defaults to
 * desc; and the order the bbox features arrive in is stated on the wire, where a short page
 * otherwise reads as a ranking.
 */
describe('advertised tag projection and ranking (#125, #127)', () => {
  type JsonSchema = {
    type?: string;
    description?: string;
    maxItems?: number;
    minItems?: number;
    items?: JsonSchema;
    properties?: Record<string, JsonSchema>;
    required?: string[];
    additionalProperties?: unknown;
    enum?: string[];
    default?: unknown;
  };
  const inputProperties = (definition: { input: unknown }) =>
    advertisedInputSchema(definition.input).properties as Record<string, JsonSchema>;
  const outputSchema = (definition: { output: unknown }) =>
    z.toJSONSchema(definition.output as z.ZodType, {
      target: SDK_TARGET,
      io: 'output',
    }) as JsonSchema;

  it('advertises tag_keys as a string list of at most 50, with no floor, on both tools', () => {
    for (const definition of [openstreetmapQueryNearby, openstreetmapQueryBbox]) {
      const tagKeys = inputProperties(definition).tag_keys;
      expect(tagKeys).toMatchObject({ type: 'array', maxItems: 50, items: { type: 'string' } });
      expect(tagKeys).not.toHaveProperty('minItems');
      expect(tagKeys?.description).toContain('no wildcards');
      expect(tagKeys?.description).toContain('Omitted or [] returns the full tag set');
      expect(advertisedInputSchema(definition.input).required ?? []).not.toContain('tag_keys');
    }
  });

  it('advertises sort_by on openstreetmap_query_bbox alone, as a closed object', () => {
    expect(inputProperties(openstreetmapQueryNearby)).not.toHaveProperty('sort_by');
    const sortBy = inputProperties(openstreetmapQueryBbox).sort_by;
    expect(sortBy).toMatchObject({
      type: 'object',
      additionalProperties: false,
      required: ['key'],
      properties: {
        key: { type: 'string' },
        order: { type: 'string', enum: ['desc', 'asc'], default: 'desc' },
      },
    });
    expect(sortBy?.description).toContain('before offset and limit apply');
    expect(sortBy?.description).toContain('unrankedCount');
  });

  it('states the default bbox order, and that sort_by ranks the whole set before paging', () => {
    const elements = outputSchema(openstreetmapQueryBbox).properties?.elements;
    expect(elements?.description).toContain(
      'nodes, then ways, then relations, each by ascending OSM id',
    );
    expect(elements?.description).toContain('sort_by');
    expect(inputProperties(openstreetmapQueryBbox).offset?.description).toContain(
      'sort_by ranks the whole set before the page is cut',
    );
  });

  it('names tag_keys where the full tag set is promised', () => {
    for (const definition of [openstreetmapQueryNearby, openstreetmapQueryBbox]) {
      expect(definition.description).toContain('full OSM tag set');
      expect(definition.description).toContain('tag_keys');
      const tags = outputSchema(definition).properties?.elements?.items?.properties?.tags;
      expect(tags?.description).toContain('tag_keys');
      const enrichment = definition.enrichment as Record<string, z.ZodType | undefined>;
      expect(enrichment.effectiveTagKeys?.description).toContain('Present only when tag_keys');
    }
    const unranked = (openstreetmapQueryBbox.enrichment as Record<string, z.ZodType | undefined>)
      .unrankedCount;
    expect(unranked?.description).toContain('Present whenever sort_by applies');
  });
});
