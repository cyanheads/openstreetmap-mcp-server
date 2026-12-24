/**
 * @fileoverview Tests for Overpass QL settings-block `[date:]` parsing (#149),
 * including comment/quote handling, last-wins semantics, malformed inputs, and
 * linear CPU scaling over adversarial shapes.
 * @module tests/services/overpass/overpass-ql.test
 */

import { describe, expect, it } from 'vitest';
import { extractOverpassSnapshotDate, qlRegexLiteral } from '@/services/overpass/overpass-ql.js';

describe('qlRegexLiteral (#153)', () => {
  it.each([
    ['plain text', 'plain text'],
    ['a.b^c$d*e+f?g{2}h|i', String.raw`a\\.b\\^c\\$d\\*e\\+f\\?g\\{2}h\\|i`],
    ['HEYTEA (South Lake Union)', String.raw`HEYTEA \\(South Lake Union\\)`],
    ['test [1]', String.raw`test \\[1\\]`],
    ['a(b)[c]{2}d', String.raw`a\\(b\\)\\[c\\]\\{2}d`],
    ['pizza;italian', 'pizza;italian'],
  ])('escapes POSIX ERE specials for quoted Overpass QL regex: %j', (input, expected) => {
    expect(qlRegexLiteral(input)).toBe(expected);
  });
});

describe('extractOverpassSnapshotDate (#149)', () => {
  it('extracts double-quoted and single-quoted [date:...] values', () => {
    expect(
      extractOverpassSnapshotDate(
        '[out:json][timeout:60][date:"2020-01-01T00:00:00Z"];node(1);out;',
      ),
    ).toBe('2020-01-01T00:00:00Z');
    expect(
      extractOverpassSnapshotDate(
        "[out:json][timeout:15][ date : '2020-01-01T00:00:00Z' ];node(580219227);out meta;",
      ),
    ).toBe('2020-01-01T00:00:00Z');
  });

  it('tolerates arbitrary whitespace around brackets, key, colon, and value', () => {
    expect(
      extractOverpassSnapshotDate(
        '  \n\t [out:json] \n [ \t date \r\n : \t "2019-06-15T12:30:00Z" \n ] ; node(1); out;',
      ),
    ).toBe('2019-06-15T12:30:00Z');
  });

  it('ignores block and line comments outside and inside brackets', () => {
    expect(
      extractOverpassSnapshotDate(
        '/* [date:"2012-01-01T00:00:00Z"] */\n[out:json][timeout:15][/* c */date/* c */:/* c */"2020-01-01T00:00:00Z"/* c */];node(580219227);out meta;',
      ),
    ).toBe('2020-01-01T00:00:00Z');
    expect(
      extractOverpassSnapshotDate(
        '// [date:"2012-01-01T00:00:00Z"];\n[out:json][// c\ndate// c\n:// c\n\'2021-02-03T04:05:06Z\'// c\n];node(1);out;',
      ),
    ).toBe('2021-02-03T04:05:06Z');
    expect(
      extractOverpassSnapshotDate(
        '/* [date:"2012-01-01T00:00:00Z"]; */[out:json][date:"2020-01-01T00:00:00Z"];node(1);out;',
      ),
    ).toBe('2020-01-01T00:00:00Z');
  });

  it('ignores [date:...] appearing solely inside comments', () => {
    expect(
      extractOverpassSnapshotDate('/* [date:"2020-01-01T00:00:00Z"] */[out:json];node(1);out;'),
    ).toBeUndefined();
    expect(
      extractOverpassSnapshotDate('// [date:"2020-01-01T00:00:00Z"]\n[out:json];node(1);out;'),
    ).toBeUndefined();
  });

  it('applies last-wins semantics across repeated [date:...] directives', () => {
    expect(
      extractOverpassSnapshotDate(
        '[out:json][timeout:15][date:"2015-01-01T00:00:00Z"][date:"2020-01-01T00:00:00Z"];node(580219227);out meta;',
      ),
    ).toBe('2020-01-01T00:00:00Z');
    expect(
      extractOverpassSnapshotDate(
        '[date:"2015-01-01T00:00:00Z"][out:json][date:\'2018-05-01T00:00:00Z\'][date:"2022-09-01T00:00:00Z"];node(1);out;',
      ),
    ).toBe('2022-09-01T00:00:00Z');
  });

  it('returns undefined for empty [date:""] / [date:\'\'] and lets it clear an earlier date', () => {
    expect(extractOverpassSnapshotDate('[out:json][date:""];node(1);out;')).toBeUndefined();
    expect(extractOverpassSnapshotDate("[out:json][date:''];node(1);out;")).toBeUndefined();
    expect(
      extractOverpassSnapshotDate('[out:json][date:"2020-01-01T00:00:00Z"][date:""];node(1);out;'),
    ).toBeUndefined();
    expect(
      extractOverpassSnapshotDate(
        '[out:json][date:"2020-01-01T00:00:00Z"][date:\'\'];node(1);out;',
      ),
    ).toBeUndefined();
    expect(
      extractOverpassSnapshotDate('[out:json][date:""][date:"2020-01-01T00:00:00Z"];node(1);out;'),
    ).toBe('2020-01-01T00:00:00Z');
  });

  it('requires case-sensitive lowercase date keyword', () => {
    expect(
      extractOverpassSnapshotDate('[out:json][DATE:"2020-01-01T00:00:00Z"];node(1);out;'),
    ).toBeUndefined();
    expect(
      extractOverpassSnapshotDate('[out:json][Date:"2020-01-01T00:00:00Z"];node(1);out;'),
    ).toBeUndefined();
    expect(
      extractOverpassSnapshotDate('[out:json][date_extra:"2020-01-01T00:00:00Z"];node(1);out;'),
    ).toBeUndefined();
  });

  it('ignores [diff:], [adiff:], and body literals after the settings-block semicolon', () => {
    expect(
      extractOverpassSnapshotDate('[out:json][diff:"2020-01-01T00:00:00Z"];node(1);out;'),
    ).toBeUndefined();
    expect(
      extractOverpassSnapshotDate(
        '[out:json][adiff:"2020-01-01T00:00:00Z","2021-01-01T00:00:00Z"];node(1);out;',
      ),
    ).toBeUndefined();
    expect(
      extractOverpassSnapshotDate(
        '[out:json];node["note"="[date:\\"2020-01-01T00:00:00Z\\"]"];out;',
      ),
    ).toBeUndefined();
    expect(
      extractOverpassSnapshotDate('[out:json];retro("2020-01-01T00:00:00Z"){node(1);out;};'),
    ).toBeUndefined();
    expect(
      extractOverpassSnapshotDate('[out:json];[date:"2020-01-01T00:00:00Z"];node(1);out;'),
    ).toBeUndefined();
  });

  it('does not end the settings block at semicolons inside quoted settings strings', () => {
    expect(
      extractOverpassSnapshotDate(
        '[out:csv(::id; "a;b")][date:"2020-01-01T00:00:00Z"];node(1);out;',
      ),
    ).toBe('2020-01-01T00:00:00Z');
    expect(
      extractOverpassSnapshotDate('[out:csv("a\\";b")][date:"2020-01-01T00:00:00Z"];node(1);out;'),
    ).toBe('2020-01-01T00:00:00Z');
    expect(
      extractOverpassSnapshotDate('[out:json][date:"2020-01-01;00:00:00Z"];node(1);out;'),
    ).toBe('2020-01-01;00:00:00Z');
  });

  it('handles backslash escapes inside quoted date values', () => {
    expect(
      extractOverpassSnapshotDate('[out:json][date:"2020-01-01\\"T00:00:00Z"];node(1);out;'),
    ).toBe('2020-01-01"T00:00:00Z');
    expect(
      extractOverpassSnapshotDate("[out:json][date:'2020-01-01\\'T00:00:00Z'];node(1);out;"),
    ).toBe("2020-01-01'T00:00:00Z");
    expect(extractOverpassSnapshotDate('[out:json][date:"2020\\\\01"];node(1);out;')).toBe(
      '2020\\01',
    );
  });

  it('handles malformed, unterminated, and empty inputs safely without throwing', () => {
    expect(extractOverpassSnapshotDate('')).toBeUndefined();
    expect(
      extractOverpassSnapshotDate('/* unterminated comment [date:"2020-01-01T00:00:00Z"]'),
    ).toBeUndefined();
    expect(
      extractOverpassSnapshotDate('// unterminated line comment [date:"2020-01-01T00:00:00Z"]'),
    ).toBeUndefined();
    expect(extractOverpassSnapshotDate('[out:json][date:"2020-01-01T00:00:00Z')).toBeUndefined();
    expect(extractOverpassSnapshotDate('[out:json][date:"2020-01-01T00:00:00Z"')).toBeUndefined();
    expect(
      extractOverpassSnapshotDate('[out:json][date:"2020-01-01T00:00:00Z" extra];'),
    ).toBeUndefined();
    expect(extractOverpassSnapshotDate('[out:json][date:2020-01-01T00:00:00Z];')).toBeUndefined();
    expect(extractOverpassSnapshotDate('[out:json][date:];')).toBeUndefined();
    expect(extractOverpassSnapshotDate('[out:json][date:"2020\\')).toBeUndefined();
    expect(
      extractOverpassSnapshotDate('[out:json][foo [date:"2020-01-01T00:00:00Z"]];'),
    ).toBeUndefined();
    expect(
      extractOverpassSnapshotDate('[out:json;node["x"="[date:\\"2020-01-01T00:00:00Z\\"]"];'),
    ).toBeUndefined();
  });
});

/**
 * Caller-sized Overpass QL text reaches {@link extractOverpassSnapshotDate} whole,
 * so its cost over adversarial shapes is held linear. Measured in this thread's CPU
 * time, never wall clock: each size is timed beside a fresh baseline, a batch of calls
 * per measurement, and the least growth across pairs is held under 4× linear — 256
 * across the 64× span (5k → 320k) — with an absolute ceiling of 1 µs per character.
 */
describe('extractOverpassSnapshotDate cost (#149)', () => {
  const BASE_CHARS = 5_000;
  const MAX_CHARS = 320_000;
  const BATCH_CHARS = 160_000;
  const PAIRS = 5;

  function cpuMicrosPerCall(ql: string, expected: string | undefined): number {
    const calls = Math.max(1, Math.round(BATCH_CHARS / ql.length));
    const start = process.threadCpuUsage();
    let last: string | undefined;
    for (let call = 0; call < calls; call++) {
      last = extractOverpassSnapshotDate(ql);
    }
    const spent = process.threadCpuUsage(start);
    expect(last).toBe(expected);
    return (spent.user + spent.system) / calls;
  }

  it.each([
    {
      shape: 'repeated unclosed [date: openers',
      make: (n: number) => '[date:'.repeat(Math.floor(n / 6)),
      expected: undefined,
    },
    {
      shape: 'repeated unclosed /* openers',
      make: (n: number) => '/*'.repeat(Math.floor(n / 2)),
      expected: undefined,
    },
    {
      shape: 'nested brackets',
      make: (n: number) => '['.repeat(Math.floor(n / 2)) + ']'.repeat(Math.floor(n / 2)),
      expected: undefined,
    },
    {
      shape: "long single line '/*x*/[a:1]' ending '\\ny'",
      make: (n: number) => `${'/*x*/[a:1]'.repeat(Math.floor(n / 10))}\ny`,
      expected: undefined,
    },
    {
      shape: "long single line '/*x*/[a:1]' followed by [date:]",
      make: (n: number) =>
        `${'/*x*/[a:1]'.repeat(Math.floor(n / 10))}[date:"2020-01-01T00:00:00Z"];`,
      expected: '2020-01-01T00:00:00Z',
    },
    {
      shape: "repeated '  \\r\\n' line breaks",
      make: (n: number) => '  \r\n'.repeat(Math.floor(n / 4)),
      expected: undefined,
    },
  ])(
    'stays linear over $shape',
    ({ make, expected }) => {
      const base = make(BASE_CHARS);
      cpuMicrosPerCall(base, expected);
      for (let chars = BASE_CHARS * 2; chars <= MAX_CHARS; chars *= 2) {
        const input = make(chars);
        let growth = Number.POSITIVE_INFINITY;
        let perCall = Number.POSITIVE_INFINITY;
        for (let pair = 0; pair < PAIRS; pair++) {
          const baseline = cpuMicrosPerCall(base, expected);
          const spent = cpuMicrosPerCall(input, expected);
          perCall = Math.min(perCall, spent);
          growth = Math.min(growth, spent / baseline);
        }
        expect(growth, `${chars} characters`).toBeLessThan(4 * (chars / BASE_CHARS));
        expect(perCall, `${chars} characters, µs per call`).toBeLessThan(chars);
      }
    },
    0,
  );
});
