/**
 * @fileoverview Language expansion and request length across Nominatim tools (#146).
 * @module tests/tools/openstreetmap-nominatim-language.test
 */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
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
      const text = result.content
        .flatMap((block) => (block.type === 'text' ? [block.text] : []))
        .join('\n');
      return { ...result, text };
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
