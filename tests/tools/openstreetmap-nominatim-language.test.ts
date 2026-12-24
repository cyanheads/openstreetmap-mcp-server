/**
 * @fileoverview Language expansion and request length across Nominatim tools (#146, #155).
 * @module tests/tools/openstreetmap-nominatim-language.test
 */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openstreetmapLookupObjects } from '@/mcp-server/tools/definitions/openstreetmap-lookup-objects.tool.js';
import { openstreetmapReverseGeocode } from '@/mcp-server/tools/definitions/openstreetmap-reverse-geocode.tool.js';
import { openstreetmapSearchPlaces } from '@/mcp-server/tools/definitions/openstreetmap-search-places.tool.js';
import {
  getNominatimService,
  initNominatimService,
} from '@/services/nominatim/nominatim-service.js';

vi.mock('@/config/server-config.js', () => ({
  getServerConfig: () => ({
    nominatimBaseUrl: 'https://nominatim.example.com',
    nominatimUserAgent: 'openstreetmap-mcp-server/test',
  }),
}));

const place = {
  place_id: 7,
  osm_type: 'relation',
  osm_id: 2728438,
  lat: '44.8',
  lon: '20.4',
  display_name: 'Belgrado',
};
const prefs = Array.from(
  { length: 300 },
  (_, i) => `${String.fromCharCode(97 + Math.floor(i / 26), 97 + (i % 26))}_Latn_CA;q=0.8`,
).join(',');
const normal = prefs.replaceAll('_', '-');
const notice =
  'The expanded language list exceeded the URL limit. Nominatim received all requested preferences without the extra script and language fallbacks.';
const urls: URL[] = [];
const starts: number[] = [];
const calls = [
  { tool: openstreetmapSearchPlaces, args: { query: 'Belgrade' } },
  { tool: openstreetmapLookupObjects, args: { osm_ids: ['R2728438'] } },
  { tool: openstreetmapReverseGeocode, args: { lat: 44.8, lon: 20.4 } },
];

const textOf = (content: { type: string; text?: string }[]) =>
  content.flatMap((block) => (block.type === 'text' && block.text ? [block.text] : [])).join('\n');

beforeEach(() => {
  vi.useFakeTimers();
  initNominatimService({} as AppConfig, {} as StorageService);
  urls.length = 0;
  starts.length = 0;
  vi.stubGlobal('fetch', async (input: string | URL) => {
    const url = new URL(input);
    urls.push(url);
    starts.push(Date.now());
    if (url.href.length > 8192) return new Response(null, { status: 414 });
    return Response.json(url.pathname === '/reverse' ? place : [place]);
  });
});

afterEach(() => {
  getNominatimService().dispose();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

for (const { tool, args } of calls) {
  describe(tool.name, () => {
    const call = async (language: string) => {
      const pending = runToolContract(
        tool,
        { ...args, language },
        { context: { tenantId: 'test' } },
      );
      await vi.advanceTimersByTimeAsync(5000);
      const result = await pending;
      return { ...result, text: textOf(result.content) };
    };

    it('leaves a fitting list alone', async () => {
      const result = await call('fr-CA,en;q=0.8');
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).not.toHaveProperty('languageNotice');
      expect(result.text).toContain('Belgrado');
      expect(urls.map((u) => u.searchParams.get('accept-language'))).toEqual(['fr-CA,en;q=0.8']);
    });

    it('keeps all requested preferences when only the added fallbacks overflow the URL', async () => {
      const result = await call(prefs);
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toHaveProperty('languageNotice', notice);
      expect(result.text).toContain(notice);
      expect(result.text).toContain('Belgrado');
      expect(urls).toHaveLength(2);
      expect(urls[0]?.searchParams.get('accept-language')).toMatch(
        /^aa-Latn-CA;q=0.8,aa-Latn;q=0.8,aa;q=0.8,/,
      );
      expect(urls[1]?.searchParams.get('accept-language')).toBe(normal);
      expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(1050);
    });

    it.each([
      [2, `${prefs},${prefs}`],
      [1, 'fr,'.repeat(3000)],
    ] as const)('reports a persistent 414 after %i submissions', async (count, language) => {
      const result = await call(language);
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason: 'request_too_long', retryable: false } },
      });
      expect(result.text).toContain('request_too_long');
      expect(result.text).toMatch(/shorten.*language/i);
      expect(urls).toHaveLength(count);
    });
  });
}

it('preserves the language notice on cache hits and keeps explicit requests separate', async () => {
  const service = getNominatimService();
  const ctx = createMockContext();
  const args = { osm_ids: ['R2728438'], language: prefs };
  const first = service.lookup(args, ctx);
  await vi.advanceTimersByTimeAsync(2000);
  expect(await first).toHaveLength(1);
  const hit = createMockContext();
  const cached = await service.lookup(args, { ...hit, state: ctx.state });
  expect(cached[0]?.display_name).toBe('Belgrado');
  expect(getEnrichment(hit)).toEqual({ languageNotice: notice });
  expect(urls).toHaveLength(2);
  const other = createMockContext();
  const direct = service.lookup(
    { ...args, language: 'sr-Latn-RS,sr-Latn,sr' },
    { ...other, state: ctx.state },
  );
  await vi.advanceTimersByTimeAsync(2000);
  expect(await direct).toHaveLength(1);
  expect(urls).toHaveLength(3);
  expect(getEnrichment(other)).toEqual({});
});

it('keeps the shorter list after a transient failure and never repeats the oversized URL', async () => {
  const sent: (string | null)[] = [];
  vi.stubGlobal('fetch', async (input: string | URL) => {
    sent.push(new URL(input).searchParams.get('accept-language'));
    if (sent.length === 1) return new Response(null, { status: 414 });
    if (sent.length === 2) return new Response(null, { status: 503 });
    return Response.json([place]);
  });
  const ctx = createMockContext();
  const call = getNominatimService().lookup({ osm_ids: ['R2728438'], language: 'sr_Latn_RS' }, ctx);
  await vi.advanceTimersByTimeAsync(5000);
  expect(await call).toHaveLength(1);
  expect(sent).toEqual(['sr-Latn-RS,sr-Latn,sr', 'sr-Latn-RS', 'sr-Latn-RS']);
  expect(getEnrichment(ctx)).toEqual({ languageNotice: notice });
});

describe('regional Chinese script fallback (#155)', () => {
  // Raw Nominatim /lookup captures for Guangzhou (R3287346) and Taipei (R1293250).
  const lookupUnexpanded = [
    {
      place_id: 238395653,
      osm_type: 'relation',
      osm_id: 3287346,
      lat: '23.1288429',
      lon: '113.2589581',
      category: 'boundary',
      type: 'administrative',
      place_rank: 10,
      importance: 0.7006602807661199,
      addresstype: 'city',
      name: '广州市',
      display_name: '广州市, 广东省, 中国',
      address: { city: '广州市', state: '广东省', country: '中国', country_code: 'cn' },
      boundingbox: ['22.5607978', '23.9356989', '112.9523727', '114.0552990'],
    },
    {
      place_id: 231668959,
      osm_type: 'relation',
      osm_id: 1293250,
      lat: '25.0375198',
      lon: '121.5636796',
      category: 'boundary',
      type: 'administrative',
      place_rank: 7,
      importance: 0.7098064222524881,
      addresstype: 'city',
      name: '臺北市',
      display_name: '臺北市, 三張犁次分區, 臺灣',
      address: { city: '臺北市', subdistrict: '三張犁次分區', country: '臺灣', country_code: 'tw' },
      boundingbox: ['24.9605158', '25.2102648', '121.4571436', '121.6659425'],
    },
  ];
  const lookupHant = [
    {
      ...lookupUnexpanded[0]!,
      place_id: 237835769,
      name: '廣州市',
      display_name: '廣州市, 廣東省, 中國',
      address: { city: '廣州市', state: '廣東省', country: '中國', country_code: 'cn' },
    },
    { ...lookupUnexpanded[1]!, place_id: 231159944 },
  ];
  const lookupHans = [
    lookupUnexpanded[0]!,
    {
      ...lookupUnexpanded[1]!,
      name: '台北市',
      display_name: '台北市, 三張犁次分區, 台湾',
      address: { city: '台北市', subdistrict: '三張犁次分區', country: '台湾', country_code: 'tw' },
    },
  ];

  it.each([
    ['zh-TW', 'zh-TW,zh-Hant,zh', '廣州市', '臺北市'],
    ['zh-HK', 'zh-HK,zh-Hant,zh', '廣州市', '臺北市'],
    ['zh-CN', 'zh-CN,zh-Hans,zh', '广州市', '台北市'],
    ['zh-SG', 'zh-SG,zh-Hans,zh', '广州市', '台北市'],
  ] as const)(
    'returns %s names in both structuredContent and content via implied script fallback',
    async (language, expectedAccept, guangzhou, taipei) => {
      vi.stubGlobal('fetch', async (input: string | URL) => {
        const url = new URL(input);
        urls.push(url);
        const accept = url.searchParams.get('accept-language') ?? '';
        if (accept.includes('zh-Hant')) return Response.json(lookupHant);
        if (accept.includes('zh-Hans')) return Response.json(lookupHans);
        return Response.json(lookupUnexpanded);
      });

      const pending = runToolContract(
        openstreetmapLookupObjects,
        { osm_ids: ['R3287346', 'R1293250'], language },
        { context: { tenantId: 'test' } },
      );
      await vi.advanceTimersByTimeAsync(2000);
      const result = await pending;
      const text = textOf(result.content);

      expect(result.isError).toBeFalsy();
      expect(urls.map((u) => u.searchParams.get('accept-language'))).toEqual([expectedAccept]);
      expect(result.structuredContent).not.toHaveProperty('languageNotice');
      expect(result.structuredContent).toMatchObject({
        results: [
          { osm_id: 3287346, name: guangzhou },
          { osm_id: 1293250, name: taipei },
        ],
      });
      expect(text).toContain(guangzhou);
      expect(text).toContain(taipei);
    },
  );

  it('handles empty lookup results and rejects invalid regional Chinese encodings', async () => {
    vi.stubGlobal('fetch', async (input: string | URL) => {
      urls.push(new URL(input));
      return Response.json([]);
    });

    const emptyPending = runToolContract(
      openstreetmapLookupObjects,
      { osm_ids: ['R3287346'], language: 'zh-TW' },
      { context: { tenantId: 'test' } },
    );
    await vi.advanceTimersByTimeAsync(2000);
    const empty = await emptyPending;
    expect(empty.isError).toBeFalsy();
    expect(urls.map((u) => u.searchParams.get('accept-language'))).toEqual(['zh-TW,zh-Hant,zh']);
    expect(empty.structuredContent).toMatchObject({ results: [], not_found: ['R3287346'] });
    expect(empty.structuredContent).not.toHaveProperty('languageNotice');
    expect(textOf(empty.content)).toContain('R3287346');

    const invalid = await runToolContract(
      openstreetmapLookupObjects,
      { osm_ids: ['R3287346'], language: 'zh_TW.UTF-8' },
      { context: { tenantId: 'test' } },
    );
    expect(invalid.isError).toBe(true);
    expect(invalid.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams },
    });
    expect(urls).toHaveLength(1);
  });

  for (const { tool, args } of calls) {
    it(`strips inferred Chinese script fallback on HTTP 414 for ${tool.name}`, async () => {
      const sent: (string | null)[] = [];
      vi.stubGlobal('fetch', async (input: string | URL) => {
        const url = new URL(input);
        sent.push(url.searchParams.get('accept-language'));
        if (sent.length === 1) return new Response(null, { status: 414 });
        return Response.json(url.pathname === '/reverse' ? place : [place]);
      });

      const pending = runToolContract(
        tool,
        { ...args, language: 'zh_TW' },
        { context: { tenantId: 'test' } },
      );
      await vi.advanceTimersByTimeAsync(5000);
      const result = await pending;
      const text = textOf(result.content);

      expect(result.isError).toBeFalsy();
      expect(sent).toEqual(['zh-TW,zh-Hant,zh', 'zh-TW']);
      expect(result.structuredContent).toHaveProperty('languageNotice', notice);
      expect(text).toContain(notice);
      expect(text).toContain('Belgrado');
    });
  }

  it('keeps stripped regional Chinese preferences across a transient 503 after HTTP 414', async () => {
    const sent: (string | null)[] = [];
    vi.stubGlobal('fetch', async (input: string | URL) => {
      sent.push(new URL(input).searchParams.get('accept-language'));
      if (sent.length === 1) return new Response(null, { status: 414 });
      if (sent.length === 2) return new Response(null, { status: 503 });
      return Response.json([place]);
    });

    const ctx = createMockContext();
    const pending = getNominatimService().lookup({ osm_ids: ['R2728438'], language: 'zh_CN' }, ctx);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await pending).toHaveLength(1);
    expect(sent).toEqual(['zh-CN,zh-Hans,zh', 'zh-CN', 'zh-CN']);
    expect(getEnrichment(ctx)).toEqual({ languageNotice: notice });
  });
});
