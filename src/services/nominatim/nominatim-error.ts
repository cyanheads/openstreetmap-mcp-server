/**
 * @fileoverview Classifies a failed Nominatim request for the tools' error contracts: the
 * cause a rejection's response body states, and a request that got no answer at all.
 * @module services/nominatim/nominatim-error
 */

import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';

/** Cap on upstream detail appended to the error message. */
const UPSTREAM_DETAIL_LIMIT = 300;

/**
 * The `errorSource` values the framework's `fetchWithTimeout` sets when Nominatim never
 * answered: `FetchNetworkErrorWrapper` when the runtime's fetch rejected (connection
 * refused, host not found, reset), `FetchTimeout` when the 30 s exchange deadline fired
 * before the headers or mid-body. `withRetry` keeps the field when it appends the attempt
 * count to the final error.
 */
const UNANSWERED_SOURCES: ReadonlySet<unknown> = new Set([
  'FetchNetworkErrorWrapper',
  'FetchTimeout',
]);

/**
 * True when a Nominatim request failed with no answer from the instance — refused,
 * unresolvable, or timed out (#120).
 *
 * Keyed on `errorSource` rather than the code, because a caller's own deadline arrives
 * with the same `Timeout` code under `FetchSignalTimeout`, and that is the caller's to
 * report. No other caller cancellation carries a source in the set: `FetchAborted`,
 * `NominatimSlotAborted`, and the bare abort reason a cancelled backoff rejects with.
 */
function isNetworkOrTimeoutFailure(error: McpError): boolean {
  return UNANSWERED_SOURCES.has(error.data?.errorSource);
}

/**
 * Extracts the message Nominatim states when it rejects a request.
 *
 * Nominatim answers a bad parameter with JSON rather than the XHTML document
 * Overpass emits, so there is no `Error:` line to scan for — the cause is a field:
 * `{"error":{"code":400,"message":"Parameter 'layer' must be a comma-separated list
 * of: address, poi, railway, natural, manmade"}}`. The `/reverse` endpoint uses the
 * same key with a bare string value (`{"error":"Unable to geocode"}`), so both
 * shapes are read.
 *
 * Returns undefined when the body carries no recognizable error text — a proxy's
 * HTML page, an empty body, a truncated capture — so the caller keeps the bare
 * status message instead of appending boilerplate.
 */
function extractNominatimError(body: unknown): string | undefined {
  if (typeof body !== 'string') return;

  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return;
  }

  const error = (parsed as { error?: unknown } | null)?.error;
  const detail =
    typeof error === 'string'
      ? error
      : typeof (error as { message?: unknown } | null)?.message === 'string'
        ? (error as { message: string }).message
        : undefined;

  const trimmed = detail?.trim();
  if (!trimmed) return;
  return trimmed.length > UPSTREAM_DETAIL_LIMIT
    ? `${trimmed.slice(0, UPSTREAM_DETAIL_LIMIT)}…`
    : trimmed;
}

/** Status and transport failures shared by Nominatim tools. Only search pages by URL. */
export function nominatimErrors(endpoint: 'search' | 'lookup' | 'reverse') {
  return [
    {
      reason: 'invalid_parameters',
      thrownBy: 'service',
      code: JsonRpcErrorCode.InvalidParams,
      severity: 'notice',
      when: 'Nominatim returned HTTP 400, refusing one of the forwarded parameters; its own message names which one.',
      retryable: false,
      recovery:
        'Read the parameter Nominatim named in the message and correct that value before calling again — the identical request is refused identically, so retrying unchanged cannot succeed.',
    },
    {
      reason: 'request_too_long',
      code: JsonRpcErrorCode.InvalidParams,
      severity: 'notice',
      retryable: false,
      thrownBy: 'service',
      when:
        endpoint === 'search'
          ? 'Nominatim returned HTTP 414 because the request URL was too long. Each exclude_place_ids entry increases its length.'
          : 'Nominatim returned HTTP 414 because the request URL was too long.',
      recovery:
        endpoint === 'search'
          ? 'Shorten long query fields or the language list. For a long paging walk, narrow the search with a more specific query, countrycodes, a bounded viewbox, layer, or featureType and start over without exclude_place_ids.'
          : 'Shorten the language list or use a Nominatim instance that accepts longer URLs.',
    },
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Nominatim returned HTTP 429, or HTTP 200 with a throttle document in place of JSON — the one request per second policy was exceeded.',
      retryable: true,
      recovery:
        'Wait several seconds before retrying and keep the call rate at or below one request per second, or point OSM_NOMINATIM_BASE_URL at a private Nominatim instance.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_error',
      thrownBy: 'service',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Nominatim returned a non-2xx status other than 400, 414, or 429, or HTTP 200 with a non-JSON body carrying no throttle signature, or never answered: connection refused, host not found, or timed out.',
      retryable: true,
      recovery:
        'Retry after a short delay. If it persists, verify OSM_NOMINATIM_BASE_URL points at a working Nominatim endpoint — a 404 usually means the base URL is wrong — and check whether the instance is up.',
    },
  ] as const;
}

type NominatimFailure = ReturnType<typeof nominatimErrors>[number]['reason'];

/** Translate HTTP failures once for all three tool contracts. Caller cancellations pass through. */
export function failNominatimRequest(
  error: unknown,
  fail: (reason: NominatimFailure, message: string) => McpError,
  excludedCount?: number,
): never {
  if (!(error instanceof McpError)) throw error;
  const { reason, status, body } = error.data ?? {};
  if (reason === 'rate_limited' || reason === 'upstream_error') throw fail(reason, error.message);
  if (isNetworkOrTimeoutFailure(error)) throw fail('upstream_error', error.message);
  if (reason || typeof status !== 'number') throw error;
  if (status === 400) {
    const detail = extractNominatimError(body);
    throw fail(
      'invalid_parameters',
      detail ? `${error.message} Nominatim rejected the request: ${detail}` : error.message,
    );
  }
  if (status === 414) {
    const exclusions = excludedCount ? ` carrying ${excludedCount} exclude_place_ids` : '';
    throw fail(
      'request_too_long',
      `${error.message} The request URL${exclusions} is longer than this Nominatim instance accepts.`,
    );
  }
  throw fail(status === 429 ? 'rate_limited' : 'upstream_error', error.message);
}
