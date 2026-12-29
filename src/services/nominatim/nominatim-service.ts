/**
 * @fileoverview Nominatim API client with rate limiting, retry, and session caching.
 * @module services/nominatim/nominatim-service
 */

import { createHash } from 'node:crypto';
import type { Context } from '@cyanheads/mcp-ts-core';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { McpError, requestCancelled, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import {
  createPacer,
  defaultIsTransient,
  fetchWithTimeout,
  withRetry,
} from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import { geoJsonDistanceMeters } from '../geo-distance.js';
import type {
  NominatimErrorBody,
  NominatimLookupParams,
  NominatimPlace,
  NominatimReverseParams,
  NominatimSearchParams,
  RawNominatimPlace,
} from './types.js';

/** Cache TTL: 60 minutes (geocoding results rarely change within a session). */
const CACHE_TTL_SECONDS = 3600;

/**
 * Nominatim enforces a strict 1 req/sec limit, so consecutive request starts are
 * held at least this far apart, with 50ms of margin over the policy.
 */
export const MIN_REQUEST_INTERVAL_MS = 1050;

/**
 * One wall-clock budget per call (#121), counted from before the request joins the line:
 * the wait for a slot, every attempt, and every backoff draw on it. Four 30 s attempts plus
 * backoff ran about 128 s against a hung instance, past the 60 s request timeout MCP SDK
 * clients default to, so the caller never saw this server's error. 50 s leaves one full
 * attempt window and a shortened second, and a fast transient ladder — four 503s — fits whole.
 */
const CALL_BUDGET_MS = 50_000;

/**
 * Throttle signatures in a non-JSON Nominatim body. The public instance answers a
 * blocked client with a page naming the usage policy, and a proxy in front of an
 * instance phrases the same refusal its own way — "bandwidth limit exceeded",
 * "too many requests", a bare "you have been blocked" — sometimes as plain text
 * with no markup at all.
 */
const NOMINATIM_THROTTLE_TEXT_PATTERN =
  /rate[\s_-]?limit|too many requests|bandwidth limit|blocked|throttl|usage policy/i;

/**
 * A body that opens a tag — markup where JSON was requested. Tolerates a leading
 * XML declaration: an XHTML error document leads with `<?xml version="1.0" …?>`
 * before the doctype, so a pattern anchored on `<!DOCTYPE`/`<html` misses it.
 */
const MARKUP_DOCUMENT_PATTERN = /^\s*<[?!a-z]/i;

/** Characters of an unrecognized non-JSON body quoted into the error message. */
const NOMINATIM_BODY_EXCERPT_LIMIT = 200;

/**
 * Simplification tolerance in degrees for `/reverse` geometry requests (#164): 0.0001° is
 * ~11 m at the equator, keeping wire sizes small while measuring nearest-point distance to
 * within ~11 m. The geometry itself is stripped before caching and never returned to callers.
 */
const REVERSE_POLYGON_THRESHOLD = '0.0001';

/** Meters per degree at the equator (WGS84), for converting meter tolerances to Nominatim degrees (#165). */
const METERS_PER_DEGREE = 111_320;

/**
 * Returns false for failures that cannot clear inside the retry window, so
 * withRetry surfaces them immediately instead of re-submitting. Exported for
 * unit testing.
 *
 * Composes off the framework's `defaultIsTransient`, which retries only
 * `ServiceUnavailable`, `Timeout`, and `RateLimited` and honors the
 * `data.retryable: false` opt-out and a pacer shed. Every other status therefore
 * surfaces on its first submission — a 401, 403, or 404 from a wrong
 * `OSM_NOMINATIM_BASE_URL` or a blocked client is answered identically every time
 * it is asked (#86). On top of that default, Nominatim refusals that arrive under
 * a retryable code are non-transient too:
 * - reason 'rate_limited' — Nominatim served a throttle document with HTTP 200.
 *   A quota block, not a momentary blip; retrying only adds load.
 * - reason 'upstream_error' — Nominatim served some other non-JSON body with
 *   HTTP 200. An endpoint answering markup or prose where JSON belongs answers
 *   the next three submissions the same way.
 * - status 429 with no Retry-After — same block, signalled by status instead.
 *   When the response *does* carry Retry-After, the error stays transient so
 *   withRetry honors the wait the upstream asked for (and fails fast on its own
 *   when that wait exceeds the retry budget).
 * - status 400 — a parameter Nominatim refuses (#59). Keyed on the status rather
 *   than on the InvalidParams code it maps to: every re-submission sends the
 *   identical rejected request, whatever code the status is classified under.
 */
export function isTransientNominatimError(error: unknown): boolean {
  if (error instanceof McpError) {
    const data = error.data as Record<string, unknown> | undefined;
    const reason = data?.reason;
    if (reason === 'rate_limited' || reason === 'upstream_error') return false;
    if (data?.status === 429 && data.retryAfter === undefined) return false;
    if (data?.status === 400) return false;
  }
  return defaultIsTransient(error);
}

/**
 * The language tag opening one `accept-language` part: leading space, the primary subtag, and
 * the rest of the tag up to its weight or trailing space.
 */
const LANGUAGE_TAG_PATTERN = /^(\s*)([A-Za-z]{2,3})([^;\s]*)/;

/**
 * The `_` script and `_` region right after the primary subtag (`_Hant`, `_US`, `_Hant_TW`,
 * `_419`): the POSIX and ICU spelling of the `-` subtags OSM keys names by (#144).
 */
const UNDERSCORE_SUBTAGS_PATTERN = /^(?:_[A-Z][a-z]{3})?(?:_(?:[A-Z]{2}|\d{3}))?/;

/** The first `-` subtag carrying a digit, after letters or `_` or none, where a tag is cut. */
const DIGIT_SUBTAG_PATTERN = /-[A-Za-z_]*\d/;

/** A four-letter subtag right after the primary subtag, where a script (`Latn`, `Hant`) sits. */
const FOUR_LETTER_SUBTAG_PATTERN = /^-[A-Za-z]{4}(?=[-_]|$)/;

/** A two-letter region subtag at the start of a remaining tail (`-TW`, `-RS`), bounded by `-`, `_`, or end. */
const REGION_SUBTAG_PATTERN = /^-[A-Za-z]{2}(?=[-_]|$)/;

/**
 * Sinophone regions whose bare `zh-<REGION>` tag implies a script OSM keys names by (#155).
 * OSM carries `name:zh-Hant` / `name:zh-Hans` in the hundreds of thousands against a handful of
 * regional keys, so Nominatim would otherwise skip straight to `name:zh`. Kept static rather than
 * `Intl.Locale.maximize()`, which diverges between Bun and Node (e.g. `zh-US`), throws on
 * validator-accepted tails, synthesizes `Hans` for unknown regions, and exceeds the linear CPU
 * ceiling on long lists.
 */
const CHINESE_REGION_SCRIPTS = new Map<string, 'zh-Hant' | 'zh-Hans'>([
  ['TW', 'zh-Hant'],
  ['HK', 'zh-Hant'],
  ['MO', 'zh-Hant'],
  ['CN', 'zh-Hans'],
  ['SG', 'zh-Hans'],
  ['MY', 'zh-Hans'],
]);

/**
 * The ISO 15924 script codes of the IANA language subtag registry (2026-11-18), lowercased. Four
 * letters after the primary subtag are not always a script: `name:roa-tara`, the Wikipedia code
 * for Tarantino, is a name key in use, and a title-cased `roa-Tara` matches nothing.
 */
const SCRIPT_SUBTAGS = new Set(
  'adlm afak aghb ahom arab aran armi armn avst bali bamu bass batk beng berf bhks blis bopo brah brai bugi buhd cakm cans cari cham cher chis chrs cirt copt cpmn cprt cyrl cyrs deva diak dogr dsrt dupl egyd egyh egyp elba elym ethi gara geok geor glag gong gonm goth gran grek gujr gukh guru hanb hang hani hano hans hant hatr hebr hira hluw hmng hmnp hntl hrkt hung inds ital jamo java jpan jurc kali kana kawi khar khmr khoj kitl kits knda kore kpel krai kthi lana laoo latf latg latn leke lepc limb lina linb lisu loma lyci lydi mahj maka mand mani marc maya medf mend merc mero mlym modi mong moon mroo mtei mult mymr nagm nand narb nbat newa nkdb nkgb nkoo nshu ogam olck onao orkh orya osge osma ougr palm pauc pcun pelm perm phag phli phlp phlv phnx piqd plrd prti psin ranj rjng rohg roro runr samr sara sarb saur seal sgnw shaw shrd shui sidd sidt sind sinh sogd sogo sora soyo sund sunu sylo syrc syre syrj syrn tagb takr tale talu taml tang tavt tayo telu teng tfng tglg thaa thai tibt tirh tnsa todr tols toto tutg ugar vaii visp vith wara wcho wole xpeo xsux yezi yiii zanb zinh zmth zsye zsym zxxx zyyy zzzz'.split(
    ' ',
  ),
);

/**
 * Nominatim drops any digit-bearing tag and matches name keys case-sensitively (#134).
 * Convert ICU separators before cutting numeric subtags so es_419 and es-419 agree (#144).
 * When a `zh` tag carries a recognized two-letter region with no explicit script, supply its
 * implied `zh-Hant` or `zh-Hans` fallback while preserving the tag's own region casing (#155).
 */
function normalizeTag(primary: string, tail: string): { tag: string; fallback?: string } {
  const rest = tail.replace(UNDERSCORE_SUBTAGS_PATTERN, (subtags) => subtags.replaceAll('_', '-'));
  const cut = rest.search(DIGIT_SUBTAG_PATTERN);
  const subtags = cut === -1 ? rest : rest.slice(0, cut);
  const script = FOUR_LETTER_SUBTAG_PATTERN.exec(subtags)?.[0].slice(1).toLowerCase();
  if (!script || !SCRIPT_SUBTAGS.has(script)) {
    const tag = primary + subtags;
    if (primary !== 'zh') return { tag };
    const region = REGION_SUBTAG_PATTERN.exec(subtags)?.[0].slice(1).toUpperCase();
    const fallback = region ? CHINESE_REGION_SCRIPTS.get(region) : undefined;
    return fallback ? { tag, fallback } : { tag };
  }
  const prefix = `${primary}-${script.charAt(0).toUpperCase()}${script.slice(1)}`;
  const remaining = subtags.slice(5);
  const tag = prefix + remaining;
  return REGION_SUBTAG_PATTERN.test(remaining) ? { tag, fallback: prefix } : { tag };
}

interface LanguagePreference {
  index: number;
  primary: string;
  suffix: string;
  weight: number;
}

/**
 * Nominatim sorts by descending weight (stable), then inserts the primary after every
 * hyphenated tag unless explicitly listed. For sr-Latn-RS (#146) or zh-TW (#155) we need the
 * script before the primary. Supply the primary ourselves only when this region owns the first
 * fallback to it, or we'd suppress a higher-priority tag's implicit primary. Explicit entries
 * always keep their own weights.
 */
export function toNominatimLanguage(value: string, includeFallbacks = true): string {
  const parts = value.split(',');
  const explicit = new Set<string>();
  const primaries = new Map<string, LanguagePreference>();
  const scripts = new Map<string, LanguagePreference>();
  for (const [index, part] of parts.entries()) {
    parts[index] = part.replace(
      LANGUAGE_TAG_PATTERN,
      (match, space: string, language: string, tail: string) => {
        const primary = language.toLowerCase();
        const { tag, fallback } = normalizeTag(primary, tail);
        if (!includeFallbacks) return space + tag;
        explicit.add(tag);
        if (tag.startsWith(`${primary}-`)) {
          const suffix = part.slice(match.length).trimEnd();
          const weight = suffix ? Number(suffix.slice(suffix.indexOf('=') + 1)) : 1;
          const preference = { index, primary, weight, suffix };
          const best = primaries.get(primary);
          if (!best || weight > best.weight) primaries.set(primary, preference);
          if (fallback) {
            const previous = scripts.get(fallback);
            if (!previous || weight > previous.weight) scripts.set(fallback, preference);
          }
        }
        return space + tag;
      },
    );
  }

  for (const [script, preference] of scripts) {
    const { index, primary, suffix } = preference;
    if (!explicit.has(script)) parts[index] += `,${script}${suffix}`;
    if (!explicit.has(primary) && primaries.get(primary) === preference) {
      parts[index] += `,${primary}${suffix}`;
    }
  }
  return parts.join(',');
}

/**
 * Parses a Nominatim 2xx body, classifying a non-JSON one instead of letting
 * `JSON.parse` throw. A raw `SyntaxError` carries no reason, no recovery, and no
 * status, and withRetry reads it as transient — so an endpoint serving an error
 * document cost four submissions and surfaced as a ValidationError outside the
 * declared contract.
 *
 * The classification is by what the document says, not by the fact that it isn't
 * JSON. A throttle signature is a refusal the caller clears by slowing down.
 * Anything else is a property of the endpoint — an interstitial, a maintenance
 * page, or a site that is not a Nominatim instance because the base URL points
 * somewhere else — which is what the `upstream_error` recovery hint addresses.
 *
 * Unlike Overpass, Nominatim has no OSM3S-style `Error:` line to read a fault
 * out of, so there is no tier between the throttle signature and the body shape.
 */
function parseNominatimBody<T>(text: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    // An excerpt of a markup document is boilerplate — declaration, doctype,
    // <head> — so only a body that leads with its own message is quoted.
    const body = MARKUP_DOCUMENT_PATTERN.test(text)
      ? 'a markup document'
      : `"${text.slice(0, NOMINATIM_BODY_EXCERPT_LIMIT).trim()}"`;

    if (NOMINATIM_THROTTLE_TEXT_PATTERN.test(text)) {
      throw serviceUnavailable(
        `Nominatim refused the request as throttled, answering with ${body} instead of JSON.`,
        { reason: 'rate_limited' },
      );
    }
    throw serviceUnavailable(`Nominatim answered with ${body} instead of JSON.`, {
      reason: 'upstream_error',
    });
  }
}

/**
 * Parses one coordinate off the wire. jsonv2 writes every coordinate as a decimal
 * string, so this is the single place the strings become the numbers the rest of the
 * server works in — and anything that is not a number is a malformed body, classified
 * as `upstream_error` rather than carried onward as a NaN nobody checks.
 *
 * `Number('')` is 0 and `Number(' ')` is 0, so a blank is rejected on the string before
 * the conversion instead of being read as the equator. The parameter is `unknown`
 * because the body is untrusted JSON — `RawNominatimPlace` says what jsonv2 documents,
 * not what a given endpoint actually sent.
 */
function parseCoordinate(value: unknown, field: string, place: RawNominatimPlace): number {
  const parsed = typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN;
  if (!Number.isFinite(parsed)) {
    throw serviceUnavailable(
      `Nominatim returned a non-numeric ${field} (${JSON.stringify(value)}) for place_id ${place.place_id}.`,
      { reason: 'upstream_error' },
    );
  }
  return parsed;
}

/**
 * Extracts a non-empty string-to-string record from an optional Nominatim map field
 * (`extratags`, `namedetails`). Nominatim returns `{}` or `null` when a requested map has
 * no entries, and untrusted endpoints may return non-objects or non-string values; omitting
 * empty or malformed maps here keeps `NominatimPlace` faithful to its type and keeps
 * `structuredContent` and `content[]` in parity.
 */
function parseStringMap(value: unknown): Record<string, string> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const entries = Object.entries(value as Record<string, unknown>).filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string',
  );
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

/** Returns `value` when it is a non-null plain GeoJSON object, or `undefined` otherwise. */
function parseGeoJson(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Converts a wire record to the domain shape. The bounding box keeps Nominatim's own
 * [south, north, west, east] order — only the element type changes. `geojson` is always
 * stripped unless `includeGeoJson` is set, so reverse-geocode geometries never enter the
 * cache or reach callers.
 */
function parsePlace(
  raw: RawNominatimPlace,
  options?: { includeGeoJson?: boolean },
): NominatimPlace {
  const { lat, lon, boundingbox, extratags, namedetails, geojson, ...rest } = raw;
  const parsedExtratags = parseStringMap(extratags);
  const parsedNamedetails = parseStringMap(namedetails);
  const parsedGeoJson = options?.includeGeoJson ? parseGeoJson(geojson) : undefined;
  return {
    ...rest,
    lat: parseCoordinate(lat, 'lat', raw),
    lon: parseCoordinate(lon, 'lon', raw),
    ...(boundingbox
      ? {
          boundingbox: boundingbox.map((value, index) =>
            parseCoordinate(value, `boundingbox[${index}]`, raw),
          ) as [number, number, number, number],
        }
      : {}),
    ...(parsedExtratags ? { extratags: parsedExtratags } : {}),
    ...(parsedNamedetails ? { namedetails: parsedNamedetails } : {}),
    ...(parsedGeoJson ? { geojson: parsedGeoJson } : {}),
  };
}

export class NominatimService {
  /**
   * One FIFO line for every request this service sends, retries included, holding
   * consecutive starts `MIN_REQUEST_INTERVAL_MS` apart. Spacing is by start time,
   * so a slow response never delays the next request, and N callers that arrive
   * together are released one interval apart rather than all at once.
   */
  private readonly pacer = createPacer({
    name: 'nominatim',
    minStartGapMs: MIN_REQUEST_INTERVAL_MS,
  });

  // config and storage reserved for future use (private instance auth, custom storage)
  constructor(_config: AppConfig, _storage: StorageService) {}

  /** Clears the pacer's dispatch timer and rejects any caller still in line. */
  dispose(): void {
    this.pacer.dispose();
  }

  private userAgent(): string {
    return getServerConfig().nominatimUserAgent;
  }

  private baseUrl(): string {
    return getServerConfig().nominatimBaseUrl;
  }

  /**
   * One request ladder under the call's budget ({@link CALL_BUDGET_MS}). `withRetry`
   * starts the clock, and each attempt's signal — the budget plus the caller's cancellation
   * — reaches the line and the request, so the wait for a slot, every attempt, and every
   * backoff are charged to it.
   *
   * The budget running out is the instance not answering in time, so it leaves as
   * `upstream_error`, the reason every Nominatim tool declares for a request Nominatim never
   * answered (#120); the framework's own expiry carries a reason no tool declares. A caller
   * cancellation outranks the budget inside `withRetry` and passes through untouched, and a
   * Retry-After that outlasts what is left fails at once with its status, as it always has.
   */
  private async request<Wire, Result>(
    path: 'lookup' | 'reverse' | 'search',
    params: Record<string, string>,
    ctx: Context,
    parse: (body: Wire) => Result,
  ): Promise<Result> {
    const hash = createHash('sha256').update(JSON.stringify(params)).digest('hex').slice(0, 16);
    const cacheKey = `nominatim/${path}/v2/${hash}`;
    let entry = await ctx.state.get<{ result: Result; withoutFallbacks: boolean }>(cacheKey);
    if (entry != null) {
      ctx.log.debug(`Nominatim ${path} cache hit`, { cacheKey });
    } else {
      const language = params['accept-language'];
      if (language) params['accept-language'] = toNominatimLanguage(language);
      let withoutFallbacks = false;
      const attempt = async ({ signal }: { signal: AbortSignal }) => {
        try {
          return await this.fetchJson<Wire>(path, params, ctx, signal);
        } catch (error) {
          if (
            !language ||
            withoutFallbacks ||
            !(error instanceof McpError) ||
            error.data?.status !== 414
          )
            throw error;
          /**
           * #146: script fallbacks can push an otherwise valid URL over the instance's limit.
           * Keep every requested preference. A later transient retry must use this shorter
           * request too, on the same pacer and deadline.
           */
          const requested = toNominatimLanguage(language, false);
          if (requested === params['accept-language']) throw error;
          params['accept-language'] = requested;
          withoutFallbacks = true;
          return this.fetchJson<Wire>(path, params, ctx, signal);
        }
      };
      const body = await withRetry(attempt, {
        operation: `nominatim.${path}`,
        context: ctx,
        baseDelayMs: 1100,
        isTransient: isTransientNominatimError,
        signal: ctx.signal,
        deadlineMs: CALL_BUDGET_MS,
      }).catch((error: unknown) => {
        if (error instanceof McpError && error.data?.reason === 'retry_deadline_exceeded') {
          throw serviceUnavailable(
            `Nominatim did not answer within the ${CALL_BUDGET_MS}ms budget for this call.`,
            { reason: 'upstream_error' },
            { cause: error },
          );
        }
        throw error;
      });
      entry = { result: parse(body), withoutFallbacks };
      await ctx.state.set(cacheKey, entry, { ttl: CACHE_TTL_SECONDS });
    }
    if (entry.withoutFallbacks) {
      ctx.enrich({
        languageNotice:
          'The expanded language list exceeded the URL limit. Nominatim received all requested preferences without the extra script and language fallbacks.',
      });
    }
    return entry.result;
  }

  /**
   * One attempt: a slot in the line, then the request. `signal` is the attempt's own,
   * carrying the call's budget as well as the caller's cancellation.
   */
  private async fetchJson<T>(
    path: string,
    params: Record<string, string>,
    ctx: Context,
    signal: AbortSignal,
  ): Promise<T> {
    // A leading-slash path is absolute and would replace the base's own path, so
    // endpoints are joined relative against a slash-terminated base — that keeps
    // any prefix in OSM_NOMINATIM_BASE_URL (e.g. https://host/nominatim) intact.
    const base = this.baseUrl();
    const url = new URL(path, base.endsWith('/') ? base : `${base}/`);
    url.searchParams.set('format', 'jsonv2');
    url.searchParams.set('addressdetails', '1');
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== '') {
        url.searchParams.set(key, value);
      }
    }

    const response = await this.pacer
      .run(
        (slot) =>
          fetchWithTimeout(url.toString(), 30_000, ctx, {
            headers: {
              'User-Agent': this.userAgent(),
              Accept: 'application/json',
            },
            signal: slot,
          }),
        { signal },
      )
      .catch((error: unknown) => {
        // A caller that leaves the line is rejected with its signal's own reason,
        // which names neither this service nor the wait. The budget running out there
        // is rejected with the budget's reason, which `withRetry` reports as its expiry.
        if (ctx.signal?.aborted && error === ctx.signal.reason) {
          throw requestCancelled('Nominatim request was aborted while waiting for its slot.', {
            errorSource: 'NominatimSlotAborted',
          });
        }
        throw error;
      });

    return parseNominatimBody<T>(await response.text());
  }

  search(params: NominatimSearchParams, ctx: Context): Promise<NominatimPlace[]> {
    const queryParams: Record<string, string> = {};
    const setIfTruthy = (key: string, val: string | number | boolean | undefined) => {
      if (val) queryParams[key] = String(val);
    };
    setIfTruthy('q', params.q);
    setIfTruthy('street', params.street);
    setIfTruthy('city', params.city);
    setIfTruthy('county', params.county);
    setIfTruthy('state', params.state);
    setIfTruthy('country', params.country);
    setIfTruthy('postalcode', params.postalcode);
    setIfTruthy('limit', params.limit);
    setIfTruthy('countrycodes', params.countrycodes);
    setIfTruthy('layer', params.layer);
    // Nominatim reads this parameter camel-cased and drops unknown params, so the
    // all-lowercase form silently disables the filter.
    setIfTruthy('featureType', params.featureType);
    if (params.extratags) queryParams.extratags = '1';
    if (params.namedetails) queryParams.namedetails = '1';
    setIfTruthy('accept-language', params.language);
    // A viewbox alone biases ranking; bounded=1 turns it into a hard filter. Sent as
    // a bare flag rather than bounded=0, which Nominatim would read as unset anyway.
    setIfTruthy('viewbox', params.viewbox);
    if (params.bounded) queryParams.bounded = '1';
    // Comma-joined list Nominatim honors to drop already-seen matches and promote
    // the next-best ones (mirrors the osm_ids.join(',') pattern used in lookup()).
    if (params.excludePlaceIds?.length) {
      queryParams.exclude_place_ids = params.excludePlaceIds.join(',');
    }

    ctx.log.info('Nominatim search', { params });

    return this.request('search', queryParams, ctx, (places: RawNominatimPlace[]) =>
      places.map((place) => parsePlace(place)),
    );
  }

  reverse(
    params: NominatimReverseParams,
    ctx: Context,
  ): Promise<NominatimPlace | NominatimErrorBody> {
    const queryParams: Record<string, string> = {
      lat: String(params.lat),
      lon: String(params.lon),
      polygon_geojson: '1',
      polygon_threshold: REVERSE_POLYGON_THRESHOLD,
    };
    if (params.zoom !== undefined) queryParams.zoom = String(params.zoom);
    if (params.layer) queryParams.layer = params.layer;
    if (params.extratags) queryParams.extratags = '1';
    if (params.namedetails) queryParams.namedetails = '1';
    if (params.language) queryParams['accept-language'] = params.language;

    ctx.log.info('Nominatim reverse', { lat: params.lat, lon: params.lon });

    return this.request(
      'reverse',
      queryParams,
      ctx,
      (body: RawNominatimPlace | NominatimErrorBody) => {
        if ('error' in body) return body;
        const place = parsePlace(body);
        const distanceMeters = geoJsonDistanceMeters(body.geojson, {
          lat: params.lat,
          lon: params.lon,
        });
        return distanceMeters !== undefined ? { ...place, distanceMeters } : place;
      },
    );
  }

  lookup(params: NominatimLookupParams, ctx: Context): Promise<NominatimPlace[]> {
    const toleranceMeters = params.geometryToleranceMeters;
    const includeGeoJson = toleranceMeters !== undefined;
    const queryParams: Record<string, string> = {
      osm_ids: params.osm_ids.join(','),
    };
    if (params.extratags) queryParams.extratags = '1';
    if (params.namedetails) queryParams.namedetails = '1';
    if (params.language) queryParams['accept-language'] = params.language;
    if (toleranceMeters !== undefined) {
      queryParams.polygon_geojson = '1';
      queryParams.polygon_threshold = String(toleranceMeters / METERS_PER_DEGREE);
    }

    ctx.log.info('Nominatim lookup', { osm_ids: params.osm_ids });

    return this.request('lookup', queryParams, ctx, (places: RawNominatimPlace[]) =>
      places.map((place) => parsePlace(place, { includeGeoJson })),
    );
  }
}

// --- Init/accessor pattern ---

let _service: NominatimService | undefined;

export function initNominatimService(config: AppConfig, storage: StorageService): void {
  _service = new NominatimService(config, storage);
}

export function getNominatimService(): NominatimService {
  if (!_service) {
    throw new Error('NominatimService not initialized — call initNominatimService() in setup()');
  }
  return _service;
}
