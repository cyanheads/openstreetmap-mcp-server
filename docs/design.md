# openstreetmap-mcp-server — Design

## MCP Surface

### Tools

| Name | Description | Key Inputs | Annotations |
|:-----|:------------|:-----------|:------------|
| `openstreetmap_search_places` | Forward geocoding: convert a place name or address to coordinates and structured place data. Supports free-form and structured address input. | `query` (free-form) OR structured fields (`street`, `city`, `state`, `country`, `postalcode`); `limit`, `countrycodes`, `layer`, `featureType` | `readOnlyHint: true` |
| `openstreetmap_reverse_geocode` | Reverse geocoding: convert lat/lon to the nearest address or place. Returns the closest OSM object with full address breakdown. | `lat`, `lon`, `zoom` (detail level 3–18), `layer` | `readOnlyHint: true` |
| `openstreetmap_lookup_objects` | Look up address details for specific OSM objects by their IDs. Useful when an OSM node/way/relation ID is already known. | `osm_ids` (up to 500 entries, each an N/W/R ref, `node/<id>` path, or openstreetmap.org URL; 50 unique looked up per call, the rest deferred) | `readOnlyHint: true` |
| `openstreetmap_query_nearby` | Find OSM features within a radius around a point. The primary convenience tool for "what's near X?" spatial queries. Covers nodes, ways, and relations. | `lat`, `lon`, `radius_meters`, `amenity` or `tag_key` (optional `tag_value`, `tag_value_match`), `filters`, `tag_keys`, `limit`, `offset` | `readOnlyHint: true` |
| `openstreetmap_query_bbox` | Find OSM features inside an area. Useful for area surveys, not proximity searches. Two scopes, one per call: a bounding box, or a named OSM boundary. | `south`, `west`, `north`, `east` **or** `within`; `amenity` or `tag_key` (optional `tag_value`, `tag_value_match`), `filters`, `tag_keys`, `sort_by`, `limit`, `offset` | `readOnlyHint: true` |
| `openstreetmap_query_raw` | Execute a raw Overpass QL query for advanced spatial queries the convenience tools don't cover. | `query` (Overpass QL string), `limit`, `offset`, `max_element_bytes`, `timeout_seconds` | `readOnlyHint: true` |

### Resources

None — this server is tool-only. Geocoding results are point-in-time lookups with no stable addressable identity that would benefit from resource URIs. All data is accessible via tools.

### Prompts

None — the domain is data/action oriented. Tool descriptions are sufficient to guide agent usage.

---

## Overview

An MCP server bridging OpenStreetMap's two primary data APIs into a unified geocoding and spatial query interface. Nominatim handles text-to-coordinates and coordinates-to-text; Overpass handles "what exists at/near/within this location?" Both are free, require no API keys, and together cover the full range of location-resolution workflows agents need.

Primary use cases:
- Resolving place names to coordinates before calling other servers (NWS weather, earthquake data, GBIF biodiversity)
- Address parsing and validation
- Finding points of interest within a geographic area
- Reverse geocoding coordinates back to human-readable addresses

Global coverage. Read-only.

---

## Requirements

- Forward geocoding: free-form text and structured address queries via Nominatim `/search`
- Reverse geocoding: lat/lon → address/place via Nominatim `/reverse`, with zoom-level detail control
- OSM ID lookup: address details for known OSM node/way/relation IDs via Nominatim `/lookup`
- Spatial POI search: find features by tag within a radius (around filter) via Overpass
- Spatial bbox search: find features by tag within a bounding box via Overpass
- Raw Overpass QL: full query expressiveness for advanced use cases
- No authentication required for either API
- Nominatim public instance: max 1 req/sec; valid User-Agent required
- Overpass public instances: one query in flight per user — no parallel runs, and no spreading load across servers — up to 10,000 queries/day and 1 GB/day; the slot count `/api/status` reports is the dispatcher's per-IP ceiling, not that rule
- No bulk geocoding patterns (systematic grids, exhaustive POI downloads)
- Must not autocomplete — Nominatim explicitly forbids autocomplete use
- Must cache results in `ctx.state` to avoid redundant requests to the same query within a session
- Attribution: data © OpenStreetMap contributors, ODbL 1.0

---

## Services

| Service | Wraps | Used By |
|:--------|:------|:--------|
| `NominatimService` | Nominatim API (nominatim.openstreetmap.org) | `openstreetmap_search_places`, `openstreetmap_reverse_geocode`, `openstreetmap_lookup_objects` |
| `OverpassService` | Overpass API (overpass-api.de/api/interpreter) | `openstreetmap_query_nearby`, `openstreetmap_query_bbox`, `openstreetmap_query_raw` |

Both services are stateless HTTP clients with retry logic and session-level result caching via `ctx.state`.

---

## Config

| Env Var | Required | Description |
|:--------|:---------|:------------|
| `OSM_NOMINATIM_BASE_URL` | No | Override the Nominatim endpoint (default: `https://nominatim.openstreetmap.org`). Use when running a private instance. |
| `OSM_OVERPASS_BASE_URL` | No | Pin every query to one Overpass endpoint, disabling mirror failover (default: unset). What a private-instance deployment wants. `OSM_OVERPASS_MAX_CONCURRENCY` sizes it; a `\|N` suffix fails startup. |
| `OSM_OVERPASS_ENDPOINTS` | No | Comma-separated ordered failover list (default: `https://overpass-api.de/api/interpreter` — one entry, so no failover). A failure advances to the next entry inside the same tool call. An entry written `url\|N` gets N slots of its own and, past the first entry, adds N to the capacity new calls can use — for an instance whose operator allows parallel queries, never a public instance such as the FOSSGIS servers, maps.mail.ru, or overpass.private.coffee; an unsuffixed later entry is failover only. A `\|` inside a URL is written `%7C`. Ignored when `OSM_OVERPASS_BASE_URL` is set. |
| `OSM_OVERPASS_MAX_CONCURRENCY` | No | Slots per endpoint for the pin and every unsuffixed entry (default: `1`, the one query in flight the public instances allow per user; raise it only for an instance whose operator allows parallel queries). Submissions past an endpoint's slots queue locally, for at most 30 s per call in total. |
| `OSM_USER_AGENT` | No | Identifies the application to Nominatim (default: `openstreetmap-mcp-server/<version>`). Must be set if the default violates the operator's policy. |

---

## Implementation Order

1. Config and server setup (`server-config.ts` with its optional env vars)
2. `NominatimService` — HTTP client, retry, response normalization, session cache
3. `OverpassService` — HTTP client, Overpass QL builder helpers, retry, session cache
4. `openstreetmap_search_places` tool
5. `openstreetmap_reverse_geocode` tool
6. `openstreetmap_lookup_objects` tool
7. `openstreetmap_query_nearby` tool
8. `openstreetmap_query_bbox` tool
9. `openstreetmap_query_raw` tool

Each tool is independently testable after its service is in place.

---

## Domain Mapping

### Nominatim operations

| Operation | Endpoint | Notes |
|:----------|:---------|:------|
| Forward geocode (free-form) | `GET /search?q=...&format=jsonv2` | Up to 40 results; returns importance score for ranking |
| Forward geocode (structured) | `GET /search?street=...&city=...&format=jsonv2` | Cannot combine with `q` |
| Reverse geocode | `GET /reverse?lat=...&lon=...&format=jsonv2` | Returns exactly one result or error |
| OSM ID lookup | `GET /lookup?osm_ids=N123,W456&format=jsonv2` | Up to 50 IDs per request; prefixed N/W/R |

All Nominatim requests: `format=jsonv2`, `addressdetails=1` by default. `extratags=1` optional (adds wikipedia, opening_hours, phone, etc.).

**Response shape (jsonv2)** — `lat`, `lon` and `boundingbox` arrive as decimal strings padded to seven places, and the service parses them to numbers at the response boundary, so this shape never leaves `nominatim-service`:
```json
{
  "place_id": 324761213,
  "osm_type": "way",
  "osm_id": 12903132,
  "lat": "47.6205131",
  "lon": "-122.3493036",
  "category": "man_made",
  "type": "tower",
  "place_rank": 30,
  "importance": 0.439,
  "addresstype": "man_made",
  "name": "Space Needle",
  "display_name": "Space Needle, 400, Broad Street, ..., Seattle, ...",
  "address": {
    "man_made": "Space Needle",
    "house_number": "400",
    "road": "Broad Street",
    "city": "Seattle",
    "county": "King County",
    "state": "Washington",
    "postcode": "98109",
    "country": "United States",
    "country_code": "us"
  },
  "boundingbox": ["47.6203", "47.6207", "-122.3496", "-122.3491"],
  "extratags": { "phone": "+1-206-905-2100", "website": "...", "wikidata": "Q5317" }
}
```

Observed field sparsity: `name` is absent for address-only results; `extratags` present only when requested; `address` contents vary by feature type (not normalized).

### Overpass operations

All queries POST to `/api/interpreter` with `Content-Type: application/x-www-form-urlencoded`, body `data=<query>`.

**Endpoint selection and failover.** `OSM_OVERPASS_BASE_URL` pins one endpoint when set; otherwise the ordered `OSM_OVERPASS_ENDPOINTS` list applies, defaulting to a single entry so failover is off unless an operator opts in. A new call's first submission goes to the first entry that takes new calls (the first entry, or a later one sized with `|N`), has not failed this call, and has a free slot by the in-flight count the service keeps per entry. Only an entry cooling down (below) can leave that choice empty; the call then takes the first eligible entry with a free slot, else waits at the first eligible entry. That one eligibility check — not faulted in this call, not cooling down — is what routing and rotation both consult.

A failure the call can recover from walks straight to the next eligible entry the call has not tried, inside the same `withRetry` attempt: no backoff, because that host has not been asked yet. Only once every eligible entry has been tried does the failure reach `withRetry`, whose backoff precedes the return to the next eligible entry after the last one used, wrapping past the end of the list — so the first entry stays the preferred endpoint and one that shed load a moment ago gets another chance. A caller that cancels during that backoff ends as `RequestCancelled` (`OverpassAborted`), as one cancelling mid-request does; `withRetry` itself rejects there with the signal's bare reason. The walk asks every entry once however long the list; the call's submissions stay capped at `max(4, entries)`, `withRetry`'s default four attempts or one per entry, and a call that hits the cap reports it in `withRetry`'s exhaustion shape counted in submissions, carrying the last failure it retried rather than whatever the last submission met: the cap can land on one entry's own refusal while the entries that shed load stay eligible, and that refusal speaks for one host and carries no reason the tools declare.

Each failed submission that another follows — the walk's move to an untried entry, the return after a backoff, or the first submission of a follow-on query (`openstreetmap_query_nearby`'s center-only fallback past the read ceiling, or its re-run without the containment arm, both below) — logs one warning, `Overpass endpoint attempt failed`, as the next submission goes out: inside one round of attempts ahead of that submission's `Overpass retry submitting to endpoint` line, and for a follow-on right after the info line that names the follow-on. It carries the failed entry's label, the submission number within its round, the error's message, `status` (or `responseStatus` for a body cut off mid-read), `reason`, `errorSource`, the `endpointFaultOf` detail when the failure is an endpoint fault, the milliseconds the submission took, slot wait included, and whether the host is now cooling down. The record is held on the call's `CallRecord`, which every round of attempts shares, until then, so a failure no submission follows — the one a call ends on, which its own error carries — is never logged as one moved past. Without it a keyed provider listed first whose credential lapsed showed only as `servingEndpoint` naming a mirror. The record holds the scrubbed message and server-authored fields, never the URL, the captured body, or the cause chain, since `ctx.log` also reaches the client.

`isTransientOverpassError` is what keeps a deterministic failure on one endpoint: it composes off the framework's `defaultIsTransient`, so only `ServiceUnavailable`, `Timeout`, and `RateLimited` retry at all, and on top of that a `query_timeout`, `result_too_large`, HTTP 400, or a query-describing `upstream_error` remark ends the call, so no other endpoint is asked. A 5xx other than 501 rotates — that is the endpoint shedding load, not refusing the call — except a 504 an OSM3S dispatcher refused the query with, which is an instance fault (below).

Six failures are *endpoint*-scoped rather than call-scoped, so a call-local wrapper in `attempts` handles them separately: a throttle (HTTP 429 without `Retry-After`, or a throttle document), a status refusal the query did not cause (a 401, 403, 404, a redirect, any other status below 500 except 400 that the framework does not retry, or a 501, the host not implementing what it was asked — the QL travels in the body, so such a status describes the host; the POST is sent with `redirect: 'manual'`, so a keyed provider's redirect to its docs page arrives as its own 3xx rather than as an HTML page read as a throttle, and a 307/308 never re-posts the query to the host `Location` names), a connection-level rejection (refused, unresolvable, or a blackhole the OS gave up on), a per-attempt client deadline, an instance fault: an `upstream_error` whose text carries a recognized OSM3S dispatcher signature, or an HTTP 504 or 408 whose extracted `Error:` line carries it (OSM3S sends a 504 only when its dispatcher could not admit the query, or is turned off; a query that outran its own `[timeout:N]` answers 200, so a 504 without that line is a proxy's and stays a retried load-shed), and unsupported data: an `upstream_error` whose OSM3S remark says the instance has no museum or meta files (`no attic data` for a `[date:]`, `[diff:]`, or `[adiff:]` query, `no meta data` for `out meta`), read ahead of the instance signature because that remark's `open64:` line carries it too. An unsupported host stays in the call's own map and starts no cross-call cooldown, since it serves current-data queries. Such a host is recorded in a per-call fault map, rotation skips it for the rest of the call, and the call ends once every endpoint is in the map. With one endpoint configured the map fills on the first fault, so the single-endpoint fail-fast is unchanged. The map is a closure local, not service state, so concurrent calls never see each other's rotation.

The client deadline is on that list because, before HTTP headers arrive, Bun's `fetch` cannot distinguish a handshake that never completed from a query accepted and held — it exposes no connect-phase timeout, and its socket `timeout` option is an idle timer that resets on every byte, so any value short enough to catch a blackhole would also abort a healthy long query. The faulting decision does not need the distinction: a host given a full attempt window and re-asked would get only the budget's remainder, which cannot succeed where the whole window did not.

Timeout diagnostics do distinguish response stages: silence retains `no answer inside its <N>ms attempt window`; a successful response with an unfinished body reports its HTTP status and incomplete body transfer. If any endpoint responded, the all-deadline aggregate says no endpoint completed the query. Both retain `endpoints_exhausted`; routing, retry counts, cancellation, and host memory are unchanged. A stalled non-2xx body retains its HTTP status classification.

The map records *what* each endpoint did, not merely that it failed, because `withRetry` rethrows the raw error once the predicate turns it down — so the terminal error would otherwise be whichever attempt happened to fail last. A call whose faults are all of one kind that already ends on a true error keeps that error untouched: all-throttled stays `rate_limited`, and an OSM3S dispatcher fault on every host stays `upstream_error` carrying the remark its recovery hint tells the caller to read — or, when the hosts refused with a 504 or 408, that status error, which the tools map to `overpass_unavailable`. The shapes that reach the caller with no reason at all are composed instead — a status refusal on every host as `endpoints_rejected` (`ServiceUnavailable`, `retryable: false`: the query is fine and the next call gets the same answers until the endpoint configuration changes), no attic data or metadata on every host as `query_unsupported` (`ServiceUnavailable`, `retryable: false`, declared on `openstreetmap_query_raw` only: every configured host answers the same until the query or the endpoint list changes; its message reads `No configured Overpass endpoint holds the data this query reads — https://overpass.example: no attic data.`), all-unanswered as `endpoints_exhausted`, and a connection refusal, an unreachable host, or any mix as `endpoints_unavailable` — each message naming every endpoint and its outcome (`https://overpass-api.de: HTTP 504 (busy); https://mirror.example: connection refused`), so a caller can tell "every host refused this server" from "every host was unavailable" from "every host was too slow for this query". A failed call that ends on any other reason keeps that reason, since a host that shed load or throttled may hold the data, and its message gains `Endpoints without the data this query reads — <origin>: no attic data.`; an `endpoints_unavailable` summary reads `<origin>: no attic data` where it would read `instance fault`.

**Cross-call host memory.** Two of those faults describe the host rather than the call, so the service remembers them per configured entry: a connection-level failure with no HTTP response (refused, unresolvable, reset, connect timeout), and silence through a full attempt window the budget did not clamp — on Linux the OS connect timeout (131 s) outlasts the 90 s window, so a blackhole only ever surfaces as that silence. A clamped window says little about the host and is not remembered. The entry cools down for 30 s, doubling per consecutive remembered fault up to 10 min; a fault arriving while it already cools is the same outage and leaves the record as it is. Any HTTP response from the host, whatever its status, clears the record. Once a cooldown lapses one call at a time probes the host; the calls arriving with it keep skipping it. Inside a call a cooling entry counts as already faulted, so the call never submits to it while a live entry remains and ends once every entry is faulted or cooling, its composed message naming the cooling entry's remembered outcome with `(cooling down)`. A call that finds every entry cooling at its start still submits once, to the entry cooling longest that no probe holds, so one configured endpoint — or `OSM_OVERPASS_BASE_URL` — routes exactly as before, and a lapsed host keeps to its one probe while another entry can take that submission. Throttles, 5xx, status refusals, and instance faults, `Dispatcher_Client::request_read_and_idx::duplicate_query` included (OSM3S refusing a query text it holds three unexpired copies of, from any client), and a busy dispatcher's 504 (the load of the moment, not the host's reachability), stay call-scoped. The record lives on the entry, built once per service, and `postQuery` keeps it, since only the request knows whether the host answered at all.

A connection failure is labelled by the system code read along the error's `cause` chain — Bun sets it on the `TypeError` itself, Node one level deeper on `TypeError('fetch failed').cause`; the walk stops after four levels, so a chain that loops back reads `unreachable` rather than holding the event loop — and by the time it took: Bun reports an instant refusal and the OS giving up on a host that never answered (75 s on macOS) alike, as `ConnectionRefused` before Bun 1.4.3 and `ECONNREFUSED` from it, so either code arriving 10 s or more after the request started reads `no connection within <elapsed>ms`, as does Node's own 10 s `UND_ERR_CONNECT_TIMEOUT`.

**Endpoint names.** Every surface that names an endpoint — `servedBy` and the cache entry holding it, `error.data.url`, the composed messages, and the retry log line and failed-attempt warning, which also reach the client as `notifications/message` — goes through one exported helper, `endpointLabel`, which reduces the configured URL to its origin (scheme, host, port; never the path, query, fragment, or userinfo). Every keyed public provider takes its API key in the path, so origin plus path published the key. Two entries on one origin append their 1-based list position (`https://overpass.example.com (entry 2)`) so a composed message keeps them apart. The request itself goes to the full configured URL, and `http.client.request.duration` keeps `server.address` as the bare host.

**Quoted upstream text.** The label covers what the server names; the server also quotes what the upstream wrote — a non-2xx body (`body`, `responseBody`, and the `Error:` lines the tools read out of it), the status line (`statusText` and the message `httpErrorFromResponse` builds from it), `Retry-After`, a non-JSON 200's `Error:` lines or excerpt, and a JSON `remark` — and a keyed endpoint can quote its own request path there. One exported helper, `endpointScrubber`, built once over every configured endpoint, replaces each verbatim occurrence of an entry's path (not a bare `/`), query string, username, and password with `…`, longest first, and keeps the rest of the text. It runs where the text is first read, before anything wraps, logs, or chains it: `postQuery` rebuilds the status error from the scrubbed message and response-derived data, then adds the server's own `url`, `operation`, and `errorSource`; `parseOverpassBody` scrubs a body that failed to parse before extracting or excerpting, so neither cap can split a quote; the remark is scrubbed before it is classified. So the message, `structuredContent.error.data`, `content[]`, `withRetry`'s retry line, and the cause chain of the `Error in tool:` record all read the scrubbed text. A capture cut at its 4000-byte limit ends in `…` and can stop inside a quote, so a stub of two or more characters that opens a fragment and runs into that mark goes too. Node's `fetch` refuses a URL carrying credentials with the whole URL in its message, so a rejection whose message the scrub changes is restated, keeping the `name`, `code`, and `cause` its fault label is read from. What is not recognized: a key an endpoint echoes in another form — the key segment alone, re-encoded, or in another case. The scrub runs only on failure paths; a successful response is never scanned.

Five properties bound the cost:

- **Identical queries in flight share one submission.** After a cache miss and before the line, a call checks its cancellation once more — everything from the line to `fetch` runs synchronously once a submission starts, so a cancel that landed during the cache read would otherwise be seen only after the request went out — then looks up its tenant plus cache key (`overpass/<sha256>`, or `overpass/nearest/<sha256>` for an around query ranked by nearest point) in a service map of submissions in flight, and attaches to one it finds. The shared submission takes the one place in the line and runs on its own `AbortController` under the budget its query text derives, timed from its start, so no waiter's cancellation or budget drives it. A waiter that leaves ends at once as `RequestCancelled` while the rest stay attached; the last one out removes the map entry and aborts the submission with its own reason, so a lone caller's cancellation ends as it always has. The result and every terminal error, a `pacer_shed` included, reach every attached waiter; errors are never cached. The result is cached once, through a waiter still attached — `ctx.state` rejects once its own caller has aborted. A write that fails costs only the cache: it is logged as a warning through that waiter and every waiter still gets the result, unless every waiter left during the write, so the last one out is never handed a success. The entry leaves the map after that write, so a later arrival finds either the cache or a fresh submission. Each waiter listens on a signal derived from its own, so a signal reused across many calls carries no listener for them; an entry holds its controller, the dispatch promise, and its set of attached contexts, and nothing once settled.
- **Slots per endpoint, and one line a call keeps its place in.** Each entry has its own framework `createPacer({ maxConcurrent })`, capped at its `|N` or `OSM_OVERPASS_MAX_CONCURRENCY` and named by its `endpointLabel`, so no path or key reaches `mcp.pacer.name` or a shed message. A server-wide FIFO line (the `overpass` pacer) admits the first entry's slots plus every later `|N` entry's; an unsuffixed later entry adds none, so an existing list keeps the concurrency and data provenance it always had and a listed mirror is failover only unless sized, which is for an instance whose operator allows parallel queries. At the default cap of 1 with no `|N` entry the line admits one call, so one query is in flight across every endpoint, failover included. A URL listed twice keeps its first entry, since a second slot line for one host would let a call re-ask a host that had just refused or shed it. A call joins the line once, after the cache and in-flight checks, and keeps its place through every attempt, backoff, and failover, so a backlog is served in arrival order. A submission takes its entry's slot for the request alone, waiting there when the entry is full; each admitted call holds at most one entry slot, so an admitted call always finds a free slot on some entry that takes new calls. Every slot wait in a call — the line and any entry — draws on one 30 s allowance; past it the call sheds as the framework's `pacer_shed` (`RateLimited`, `shedKind`, `retryAfter`), which the three Overpass tools declare and pass through. The service floors `retryAfter` at the 30 s the call waited, since an entry's own queue may have seen only the last seconds of that wait, and names the wait in the message, which a `content[]`-only client reads in place of error data. A shed after a failover comes from a call that already reached an endpoint, so the contract does not claim the query was never sent. A caller that cancels while waiting leaves the queue as `RequestCancelled` (`OverpassSlotAborted`), and `dispose()` rejects the waiters of every pacer.
- **One time budget across attempts.** The total is one clock from the moment the call joins the line: the line wait comes off it, and `withRetry` gets the rest as its `deadlineMs`, one clock over every attempt, every entry-slot wait, and backoff, which aborts the attempt in flight when it runs out and fails a backoff that would outlast it rather than sleeping it out. Each submission derives its deadline from `min(remaining budget, per-attempt ceiling)`, measured after its entry slot is granted so the queue wait counts against it. The 30 s wait allowance is shorter than the smallest budget, so the line wait alone never outlasts one. Both the ceiling and the total budget derive from the `[timeout:N]` the query carries — `max(90s, N + 30s)` per attempt and `max(120s, per-attempt + 30s)` in total — so a caller asking Overpass for more time is actually waited for. Reading the directive out of the QL covers a value a caller wrote into the query string themselves, which no input schema can reach. Both layers widen only, so a query that fits the flat budget today keeps it exactly. When nothing is left, the call fails with `endpoints_exhausted` rather than submitting. The service marks it `retryable: false`, since the call has no attempt left, but the three tools restate it through `ctx.fail`, so callers see the contract's `retryable: true`: a smaller query, or a later call with a fresh budget, can still succeed. The framework's own `retry_deadline_exceeded` expiry is reported in that declared shape, and an attempt the budget cut short is recorded as the unanswered fault it is, so a fault set it completes still composes. The per-attempt window is what an unanswered attempt now costs a call outright — the host is faulted, so it is never re-asked — which bounds the worst case at one window per configured endpoint; the total budget cuts even that off, so a long list of hanging mirrors cannot multiply one window by its length. Remembered across calls, that window is paid once per cooldown rather than once per call.
- **One response is read up to 64 MiB.** The output caps bound what a caller receives, not what the server buffers and parses, and parsing holds about ten times the body (a 54 MB nearby response peaked at 510 MB RSS). A successful body is read through its stream rather than `response.text()`: a `Content-Length` over 67,108,864 bytes is refused before anything is read, and every body is counted in decoded bytes as it arrives and cancelled at the chunk that passes the ceiling, so the runtime drops the connection instead of draining it. Either ends as `result_too_large` (`errorSource: OverpassResponseTooLarge`, `maxBytes`), with a message naming the ceiling. The size belongs to the query, so it is neither retried nor sent to another endpoint, and it is not an endpoint fault. A caller cancelling mid-body still ends as `RequestCancelled`; a client deadline firing mid-body remains an `unanswered` endpoint fault for routing, with a diagnostic naming the unfinished body. The chunks are copied into one doubling buffer and decoded once, so a character split between chunks decodes whole and the text is byte-identical to `response.text()`. `openstreetmap_query_nearby` alone answers a ceiling hit on its geometry prints with one more request, the center-only match (see the around query below).
- **The serving endpoint is reported and cached.** `servedBy` is the endpoint's `endpointLabel` — its origin, never the path or query a provider's key rides in — and is stored with the cached response, so a cache hit names the endpoint that produced the data rather than the one the reading call would have tried first.

**Radius query (around filter):**
```
[out:json][timeout:25][maxsize:268435456];
is_in(47.6062,-122.3321)->.inside;
(
  node["amenity"="hospital"](around:3000,47.6062,-122.3321);
  way["amenity"="hospital"](around:3000,47.6062,-122.3321);
  relation["amenity"="hospital"](around:3000,47.6062,-122.3321);
  way(pivot.inside)["amenity"="hospital"];
  relation(pivot.inside)["amenity"="hospital"];
)->.matched;
(node.matched;way.matched;);
out center tags;
rel.matched;
out bb tags;
make nearby_nearest;
out;
way.matched;
out ids geom(47.5789300,-122.3725677,47.6334700,-122.2916323);
rel.matched->.rels;
foreach.rels->.r(.r out ids;way(r.r)(47.5789300,-122.3725677,47.6334700,-122.2916323);out ids geom(47.5789300,-122.3725677,47.6334700,-122.2916323);node(r.r)(47.5789300,-122.3725677,47.6334700,-122.2916323);out skel;);
make nearby_strip;
out;
way.matched(if:is_closed())["area"!="no"](47.6061999,-122.3321001,90.0000000,-122.3320999);
out ids geom(47.6061999,-122.3321001,90.0000000,-122.3320999);
rel.matched["type"~"^(multipolygon|boundary)$"](47.6061999,-122.3321001,90.0000000,-122.3320999)->.areas;
foreach.areas->.r(.r out ids;way(r.r)(47.6061999,-122.3321001,90.0000000,-122.3320999);out ids geom(47.6061999,-122.3321001,90.0000000,-122.3320999););
```

Every convenience query declares `[maxsize:268435456]` (256 MiB) in its settings line. Overpass reserves a query's declared maxsize, not what it uses, and its dispatcher admits a query only while that fits in half the space no other query has claimed; the omitted default of 536870912 bytes was refused as "probably too busy" under load where the same query declaring 256 MiB was admitted in about a second. Overpass charges the sets a query holds, never its prints, so the geometry prints below cost only the small sets they select: under 1 MiB as measured.

**Antimeridian crossings.** Overpass can miss tiles where `around` extends beyond ±180°. When the circle reaches the antimeridian, the query applies the same filters to the opposite side of the box, using all longitudes when the clip spans them. It prints the native matches first, then a `nearby_extra` separator and the box matches left after subtracting the native set. Both sets share the geometry prints. Only the extra records need a distance check, so a center-only retry cannot discard a native match whose outline reaches the circle. If a distance is unavailable, `notice` counts the unchecked candidates separately from confirmed matches, including on an empty page.

Everything after the record print feeds `distance_meters` and never reaches the output or the cache. After the `nearby_nearest` separator comes every matched way clipped to a box holding the circle, then each matched relation as a bare header followed by its member ways and nodes that touch that box; after `nearby_strip`, the area elements whose boundary crosses the meridian north of the point, clipped to that strip, relations again as header plus member ways. Relations go through their member ways because Overpass clips a relation's own `out geom(box)` by vertex — a member segment crossing the box with both ends outside prints as `null` — while a way print keeps every segment that touches the box. A nodes-only query ends at `out center tags;`. The geometry prints read the matched set as `.matched`: the union's own name when relations are searched, otherwise a copy of `_` taken after the print with `(._;)->.matched;`.

**Containing areas.** `around` selects a way or relation only when part of its outline lies inside the radius, so an area holding the point whose edges lie farther out — the park or city the point is in — never matched. When ways or relations are searched, the query opens with `is_in(lat,lon)->.inside;` and the union gains one `pivot` line per searched way or relation type carrying the same tag chain. In Overpass 0.7.57 through 0.7.62, the version `overpass-api.de` runs, `is_in` returns every closed way covering the point, computed from the way data whatever its tags, plus the areas holding it in the area database, whose rules (`src/rules/areas.osm3s`) build areas from relations alone: named multipolygons and boundaries, `admin_level` plus `name`, and postal codes. So `way(pivot.inside)` reaches any closed way around the point and `relation(pivot.inside)` only the relations those rules index. A match through the arm is measured like any other, so an area containing the point reads 0 m, the nearest any match can be. On a page ranked by center after the geometry response passed the read ceiling, it reads its bounding-box center's distance like every way and relation there, which the center-ranked `notice` discloses. `is_in` runs before the union, never inside it: a union collects every sub-statement's result, redirected or not, so inside it every area and closed way covering the point would match whatever its tags. No node is an area, so a nodes-only query sends no `is_in` and its text is unchanged from 0.7.0. A query that read the area database carries `timestamp_areas_base` in its response, which the tool reports as `areasTimestamp`.

**Past the read ceiling.** The prints can carry a way-heavy survey past the 64 MiB read ceiling where the records alone fit. When the around query ends `OverpassResponseTooLarge`, the service runs `buildAroundCenterQuery` — the same match block, containment arm included, ending at its record print — once, inside the call's line slot and remaining budget, and ranks its records by distance to the node, the way's center, or the midpoint of the relation's bounds. The result carries `rankedByCenter`, and the tool appends a `notice` sentence saying ways and relations were measured to their bounding-box center. The out-of-memory remark gets no fallback: the center-only query runs the same match. A center-only response past the ceiling ends `result_too_large`; a cancellation during either request ends `RequestCancelled`. The result is cached under the center-only query's key, and the around query's key holds `{ centerOnly: true }`, so a repeat goes straight to the center-only query, cached or not. A nodes-only query is already center-only and has no fallback.

**An endpoint that refuses the area lookup.** `is_in` needs the endpoint's area dispatcher as well as its base one, and OSM3S admits such a query at both. An endpoint with no area database answers every `is_in` query HTTP 504 `The dispatcher (i.e. the database management system) is turned off.`, naming no dispatcher; a busy or throttling area dispatcher names its shared file, `/osm3s_areas` or with the version `/osm3s_v0.7.62_areas`, in a 504 ending `request_read_and_idx::timeout` or a 429 ending `request_read_and_idx::rate_limited`. `isAreaDispatcherRefusal` recognizes those three `Error:` lines, and `endpointFaultOf` marks the fault they raise — an instance fault for the 504 or 408, a throttle for a 429 without `Retry-After` — `areaDispatcher`. A line naming the base share (`_osm_base`) is the base dispatcher's and ends the call as it did in 0.7.0. When a call's attempts end with such a fault recorded, `dispatch` runs the same query without the arm once — the 0.7.0 text from `buildAroundRankFrom`'s `uncontained` pair, or its center-only form when the call already fell back past the read ceiling — in the same line slot and remaining budget, even with one endpoint configured. Only the hosts that refused the area lookup leave the call's fault record, so the re-run can reach them again but never a host that throttled or refused the call itself. The result carries `containmentUnchecked`, and the tool appends a `notice` sentence: `Areas containing the point were not checked because the Overpass endpoint could not run the area lookup; an area around the point is listed only where its outline lies within radius_meters.` It is cached under the key of the query asked for, flag included, so a repeat inside the TTL gets the same notice. A 429 from the area dispatcher re-runs as well as a busy 504: 0.7.0 never asked that dispatcher, and a call 0.7.0 answered must still answer. There is one re-run at most, so its own failure ends the call, and none after a cancellation or when no endpoint is left to take it.

**Bbox query:**
```
[out:json][timeout:25][maxsize:268435456];
(
  node["leisure"="park"](47.6,-122.34,47.62,-122.31);
  way["leisure"="park"](47.6,-122.34,47.62,-122.31);
  relation["leisure"="park"](47.6,-122.34,47.62,-122.31);
)->.matched;
(node.matched;way.matched;);
out center tags;
rel.matched;
out bb tags;
```

**Response shape:**
```json
{
  "version": 0.6,
  "osm3s": { "timestamp_osm_base": "2026-11-23T22:20:34Z" },
  "elements": [
    {
      "type": "way",
      "id": 169511257,
      "center": { "lat": 47.6043096, "lon": -122.3238285 },
      "tags": {
        "name": "Harborview Medical Center",
        "amenity": "doctors",
        "beds": "413",
        "phone": "+1-206-744-3000"
      }
    }
  ]
}
```

Nodes have `lat`/`lon` directly; ways have `center` (from `out center`), the midpoint of a box that never wraps; relations have `bounds` (from `out bb`), and the service reports the midpoint of that box as their `lat`/`lon`: the mean of `minlat` and `maxlat`, and the mean of `minlon` and `maxlon`, which gains 180° when `minlon` is greater than `maxlon` and the mean is at or below 0 and loses 180° when it is above (Overpass's own `Bbox_Double::center_lon`), to 7 decimals. Overpass wraps a relation's bounds whenever its members span 180° of longitude or more, so `out center`, which takes the plain mean of the wrapped longitudes, puts such a relation 180° away. A way printed without `center`, or a relation without `bounds`, has no `lat`/`lon`. Tags are OSM key/value strings — values are always strings, including numbers. Verified with real requests.

---

## Tool Design Details

### `openstreetmap_search_places`

**Input:**

```ts
z.object({
  // Free-form or structured — validated in handler (mutually exclusive)
  query: z.string().optional()
    .describe('Free-form search string, e.g. "Space Needle Seattle" or "1600 Pennsylvania Ave NW, Washington DC". Not combinable with the structured address fields. ...'),
  street: z.string().optional()
    .describe('House number and street name (structured query). Use with city/state/country fields. Cannot be combined with query.'),
  city: z.string().optional()
    .describe('City name (structured query).'),
  county: z.string().optional()
    .describe('County or district (structured query).'),
  state: z.string().optional()
    .describe('State or province (structured query).'),
  country: z.string().optional()
    .describe('Country name or ISO 3166-1 alpha-2 code (structured query).'),
  postalcode: z.string().optional()
    .describe('Postal or ZIP code (structured query).'),
  limit: z.number().int().min(1).default(5)
    .describe("Maximum results to return, up to 40 (Nominatim's own ceiling); a larger value is served as 40 and limitNotice says so. Nominatim may return fewer at its relevance cutoff; nextExcludeIds pages past it."),
  // The alpha-2 constraint is advertised as a JSON-Schema pattern rather than prose
  // alone, because Nominatim's failure here is silent: it discards a token it cannot
  // parse and answers HTTP 200 with the search run unfiltered, so an alpha-3 code, a
  // semicolon list, or a country name widened the query to the whole world. Any casing
  // and spaces around the commas are tolerated (Nominatim honors both), and an empty
  // string is paired in so a form client's untouched field is treated as omitted. The
  // rejection carries NOMINATIM_COUNTRYCODE_MESSAGE, which names the accepted form where
  // Zod's default would print the pattern source; the message stays out of the advertised
  // schema, which carries the pattern alone.
  countrycodes: z.union([z.literal(''), z.string().regex(NOMINATIM_COUNTRYCODE_PATTERN, { error: NOMINATIM_COUNTRYCODE_MESSAGE })]).optional()
    .describe('Restrict results to one or more countries: comma-separated ISO 3166-1 alpha-2 codes (e.g. "us,ca"), any casing, optional spaces around the commas. Any other form — alpha-3, a semicolon list, a country name — is rejected rather than silently dropped upstream. A well-formed code for a country that does not exist matches nothing. An empty value counts as omitted. Prefer this over the structured country field for filtering.'),
  // Bias results toward an area. Bias only unless `bounded` is set, and unlike
  // openstreetmap_query_bbox's box this one may not cross the antimeridian.
  viewbox: z.object({
    west: z.number().min(-180).max(180).describe('Western boundary longitude. Must be strictly less than east.'),
    south: z.number().min(-90).max(90).describe('Southern boundary latitude. Must be strictly less than north.'),
    east: z.number().min(-180).max(180).describe('Eastern boundary longitude. Must be strictly greater than west.'),
    north: z.number().min(-90).max(90).describe('Northern boundary latitude. Must be strictly greater than south.'),
  }).optional()
    .describe('Rectangular area to bias results toward, disambiguating a name that repeats worldwide (a creek in one watershed, a street in one municipality). Narrower than countrycodes. Bias only by default: a better match outside the box is still returned. Set bounded for a hard restriction. Unlike openstreetmap_query_bbox this box may not cross the antimeridian — west must be less than east and south less than north, or the call is rejected.'),
  bounded: z.boolean().optional()
    .describe('Restrict results to the viewbox instead of merely biasing toward it. Requires viewbox — setting it alone is rejected rather than ignored.'),
  // The documented layer set is advertised as a JSON-Schema pattern rather than prose
  // alone. A comma-separated list rather than a bare enum: Nominatim documents the
  // parameter as one, and openstreetmap_reverse_geocode matches `address,poi` by default.
  // Case-insensitive (Nominatim accepts any casing) and paired with an empty-string
  // literal, so a form client's untouched field is accepted and treated as omitted.
  // NOMINATIM_LAYER_MESSAGE names the five layers in the rejection.
  layer: z.union([z.literal(''), z.string().regex(NOMINATIM_LAYER_PATTERN, { error: NOMINATIM_LAYER_MESSAGE })]).optional()
    .describe('Filter by data layer: one of address, poi, railway, natural, manmade, or a comma-separated list of them, in any casing. Any other name is rejected here, not upstream; an empty value counts as omitted. Default: no restriction.'),
  featureType: z.enum(['country', 'state', 'city', 'settlement']).optional()
    .describe('Restrict results to a geographic feature type. Automatically implies the address layer.'),
  extratags: z.boolean().default(false)
    .describe("Include the matched object's extra OSM tags — contact and metadata (phone, website, opening_hours, wikidata) and physical attributes (surface, tracktype, sac_scale, ele, access). An absent tag describes that object, not OpenStreetMap. Increases response size."),
  // Shared by the three Nominatim tools (see below this schema).
  language: nominatimLanguageInput,
  // Each token is an OSM ref (N/W/R + id) or a bare Nominatim place_id — the two forms
  // this tool's own `nextExcludeIds` emits. Anything else is refused upstream as
  // `Invalid exclude ID: <token>`, so the format is advertised as a pattern. The handler
  // trims each token and uppercases the ref prefix, matching openstreetmap_lookup_objects;
  // a blank entry excludes nothing and is dropped rather than forwarded or rejected.
  exclude_place_ids: z.array(z.union([z.literal(''), z.string().regex(NOMINATIM_EXCLUDE_ID_PATTERN, { error: NOMINATIM_EXCLUDE_ID_MESSAGE })])).optional()
    .describe("OSM refs (N/W/R + id) or Nominatim place_ids to drop from results. Page toward further matches by passing back the previous page's nextExcludeIds; the walk ends when a page returns zero results with an exhaustion notice."),
})
```

**Truncation semantics.** Nominatim's `/search` reports no total anywhere — the body is
a bare array, and the headers carry neither `X-Total-Count` nor `Link` — so a page that
exactly fills `limit` cannot be told from a shorter set by size alone. The handler
requests `limit + 1` in the same call and reads the extra row's presence as the signal,
dropping it before returning; the caller never sees more than `limit`. `truncated` is
therefore a confirmed observation rather than an inference from page size. The probe
costs no additional request against the 1 req/sec budget, and is honest at the tool's
own 40-result ceiling: measured on two queries (`q=pharmacy`, `q=school`), a request
for 41 is served in full — the documented 40 maximum is not enforced as a hard clip.

What the probe proves is bounded. It reads Nominatim's own relevance cutoff, not the end
of the matching set: the docs state that excluding ids "would cause the search to return
other, less accurate, matches (if possible)", and `q=pharmacy&limit=11` returns 10 rows
while excluding those 10 ids returns 10 more. So `truncated` means a further match exists
at this query's cutoff, and `nextExcludeIds` is emitted on every page that returned
results, full or short. A page below `limit` stops at that same cutoff: `q=pharmacy` at
`limit: 40` answers 10 rows, and excluding them answers 40 more. Gating the paging token
on the probe, and then on a full page, ended walks that still had results in them. Only
the exhausted page — empty after `exclude_place_ids` — carries no token.

That page is a success with `total: 0` and a `notice`: `No matches remain for "<effectiveQuery>" once the N excluded IDs are dropped. If they came from earlier pages of this query, paging is complete: stop rather than rewriting the query.` (`ID is` and `it came` for one). `exclude_place_ids` is a general drop list, so the server cannot tell a finished walk from a query that matched nothing but the excluded IDs, and the notice does not call the query correct. The notice and the truncation guidance render on `content[]` through `renderNoticeMarkdown`, declared as `enrichmentTrailer.notice.render`: each line is quoted on its own and escaped, so a query such as `*a*` or `<b>` reads back as written from a CommonMark parse of the quote, while `structuredContent.notice` stays as composed.

A walk's request URL grows by one ref per excluded result, and the instance caps its
length. The public instance answers a 700-ref walk with HTTP 414. Once any automatic
language fallbacks are out of the URL, a 414 fails as `request_too_long` with a hint to narrow the query and start it over without
`exclude_place_ids`: a narrower query that resends the accumulated list is refused the same
way. There is no pre-request cap, since the ceiling belongs to the configured instance.

**Output:**

```ts
z.object({
  results: z.array(z.object({
    place_id: z.number().describe('Nominatim internal place ID. Stable cross-server reference: osm_type+osm_id.'),
    osm_type: z.enum(['node', 'way', 'relation']).optional().describe('OSM object type.'),
    osm_id: z.number().optional().describe('OSM object ID. Combine with osm_type for openstreetmap_lookup_objects.'),
    lat: z.number().describe('Latitude in WGS84 decimal degrees.'),
    lon: z.number().describe('Longitude in WGS84 decimal degrees.'),
    display_name: z.string().describe('Full human-readable address string.'),
    name: z.string().optional().describe('Feature name; absent for address-only results.'),
    category: z.string().optional().describe('OSM feature category (e.g. "amenity", "man_made").'),
    type: z.string().optional().describe('OSM feature type within category (e.g. "hospital", "tower").'),
    addresstype: z.string().optional().describe("Nominatim's address label: an administrative boundary's level (e.g. state, county, city); otherwise usually repeats type or category."),
    importance: z.number().optional().describe('Nominatim relevance score (0–1). Higher is more globally prominent.'),
    address: z.record(z.string(), z.string()).optional().describe('Structured address breakdown, keys varying by feature type and country: house_number, road, suburb, city, state, postcode, country, country_code.'),
    boundingbox: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional()
      .describe('Bounding box as [south, north, west, east] in WGS84 decimal degrees.'),
    extratags: z.record(z.string(), z.string()).optional().describe('Extra OSM tags this object carries — contact and metadata (phone, website, opening_hours, wikidata) and physical attributes (surface, tracktype, sac_scale, ele, access). Present only when extratags was requested; an absent tag describes this object, not OpenStreetMap.'),
  })).describe('Geocoding results, ordered by Nominatim relevance (importance score descending).'),
  total: z.number().describe('Number of results returned.'),
  attribution: z.string().describe('Required data attribution: Data © OpenStreetMap contributors, ODbL 1.0.'),
})
```

**`addresstype`** (also on `openstreetmap_reverse_geocode` and `openstreetmap_lookup_objects`, with one description on all three) passes Nominatim's label through as sent and is absent when the upstream record carries none, or carries anything but a string: never an empty string, never `type` copied in, and never a value that fails the call on the output schema. For an administrative boundary it is the level (`state`, `county`, `city`, `country`); elsewhere it usually repeats `type` or `category` (`highway/secondary` → `secondary`, `man_made/tower` → `man_made`). A search for `Washington` with `countrycodes: "us"` returns R5396194 as `city`, R165479 as `state`, and R1837751 as `county`, which no other field tells apart. `format()` writes `**Address type:** <value>` through the shared `appendPlaceLines`, directly after the `**Category:**` line (or in its slot when a result has no category), escaped as the category is.

**Errors:**

```ts
errors: [
  // A miss with a narrowing filter sent (countrycodes, layer, featureType, a bounded
  // viewbox) keeps this reason, appends the filters to the message in that order
  // (`No places found for "Seattle" with countrycodes=xx, bounded viewbox (west 2, …)`),
  // and carries a throw-site hint to relax or drop them before changing the query.
  // An unfiltered structured miss carries a throw-site hint too, naming the most specific
  // structured field sent (street, postalcode, city, county, state, country, in that order):
  // with two or more fields, "check the spelling of each, drop the most specific one and retry,
  // or send the address as a free-form query"; with one, "check the spelling of <field>, or send
  // it as a free-form query". The declared `recovery` below serves free-form misses.
  {
    reason: 'no_results',
    code: JsonRpcErrorCode.NotFound,
    severity: 'notice',
    when: 'No places matched, and no exclude_place_ids were supplied — an exhausted paging walk returns success with zero results instead.',
    recovery: 'Drop any intermediate qualifier token (a parent institution or campus between the POI and the city) and retry as "name, city", check spelling, or switch to the structured address fields.',
  },
  {
    reason: 'conflicting_query_mode',
    code: JsonRpcErrorCode.ValidationError,
    severity: 'notice',
    when: 'query and at least one structured address field were both supplied; the two modes are mutually exclusive.',
    recovery: 'Send one mode only: keep query and drop every structured address field, or drop query and keep the structured fields (street, city, county, state, country, postalcode).',
  },
  {
    reason: 'missing_query_mode',
    code: JsonRpcErrorCode.ValidationError,
    severity: 'notice',
    when: 'Neither query nor any structured address field was supplied.',
    recovery: 'Supply one of the two modes: the query parameter for a free-form search ("Space Needle Seattle"), or at least one structured address field (street, city, county, state, country, postalcode).',
  },
  {
    reason: 'bounded_without_viewbox',
    code: JsonRpcErrorCode.ValidationError,
    severity: 'notice',
    when: 'bounded was set without a viewbox for it to restrict results to',
    recovery: 'Supply a viewbox with west, south, east and north for bounded to restrict results to, or drop bounded to search without an area restriction.',
  },
  {
    reason: 'invalid_viewbox',
    code: JsonRpcErrorCode.ValidationError,
    severity: 'notice',
    when: 'The viewbox is inverted or degenerate: west at or beyond east, or south at or beyond north',
    recovery: 'Order the corners so west is strictly less than east and south strictly less than north. A box spanning the antimeridian cannot be expressed here — split it into one call east of 180 and one west of it.',
  },
  {
    reason: 'invalid_parameters',
    code: JsonRpcErrorCode.InvalidParams,
    severity: 'notice',
    when: 'Nominatim returned HTTP 400, refusing one of the forwarded parameters; its own message names which one',
    retryable: false,
    recovery: 'Read the parameter Nominatim named in the message and correct that value before calling again — the identical request is refused identically, so retrying unchanged cannot succeed.',
  },
  {
    reason: 'request_too_long',
    code: JsonRpcErrorCode.InvalidParams,
    severity: 'notice',
    when: 'Nominatim returned HTTP 414 because the request URL was too long. Each exclude_place_ids entry increases its length.',
    retryable: false,
    recovery: 'Shorten long query fields or the language list. For a long paging walk, narrow the search with a more specific query, countrycodes, a bounded viewbox, layer, or featureType and start over without exclude_place_ids.',
  },
  {
    reason: 'rate_limited',
    code: JsonRpcErrorCode.ServiceUnavailable,
    when: 'Nominatim returned HTTP 429, or HTTP 200 with a throttle document in place of JSON — the one request per second policy was exceeded',
    retryable: true,
    recovery: 'Wait several seconds before retrying and keep the call rate at or below one request per second, or point OSM_NOMINATIM_BASE_URL at a private Nominatim instance.',
  },
  {
    reason: 'upstream_error',
    code: JsonRpcErrorCode.ServiceUnavailable,
    when: 'Nominatim returned a non-2xx status other than 400, 414, or 429, or HTTP 200 with a non-JSON body carrying no throttle signature, or never answered: connection refused, host not found, or timed out',
    retryable: true,
    recovery: 'Retry after a short delay. If it persists, verify OSM_NOMINATIM_BASE_URL points at a working Nominatim endpoint — a 404 usually means the base URL is wrong — and check whether the instance is up.',
  },
]
```

**Annotations:** `readOnlyHint: true`, `idempotentHint: true`, `openWorldHint: true`

---

### `openstreetmap_reverse_geocode`

**Input:**

```ts
z.object({
  lat: z.number().min(-90).max(90).describe('Latitude in WGS84 decimal degrees.'),
  lon: z.number().min(-180).max(180).describe('Longitude in WGS84 decimal degrees.'),
  zoom: z.number().int().min(3).max(18).default(18)
    .describe('Address detail level, roughly corresponding to map zoom. 18=building, 16=street, 14=neighbourhood, 12=town, 10=city, 8=county, 5=state, 3=country.'),
  // Same shape, pattern, and rejection message as openstreetmap_search_places' layer field.
  layer: z.union([z.literal(''), z.string().regex(NOMINATIM_LAYER_PATTERN, { error: NOMINATIM_LAYER_MESSAGE })]).optional()
    .describe('Restrict which OSM layer is matched: one of address, poi, railway, natural, manmade, or a comma-separated list of them, in any casing. Any other name is rejected here, not upstream; an empty value counts as omitted. Default: address,poi.'),
  extratags: z.boolean().default(false)
    .describe("Include the matched object's extra OSM tags — contact and metadata (phone, website, opening_hours, wikidata) and physical attributes (surface, tracktype, sac_scale, ele, access). An absent tag describes that object, not OpenStreetMap."),
  language: nominatimLanguageInput,
})
```

`nominatimLanguageInput` is one definition shared by the three Nominatim tools:

```ts
z.union([
  z.literal(''),
  z.string().regex(NOMINATIM_LANGUAGE_PATTERN, { error: NOMINATIM_LANGUAGE_MESSAGE })
    .describe('A tag ("en", "zh-Hant") or a comma-separated, optionally weighted list ("fr,en;q=0.8").'),
]).optional()
  .describe('Language for names. Default: the local OSM language.')
```

A part is `*` or a tag with a two- or three-letter primary subtag in any case, then the POSIX and ICU spelling of a script and a region: an optional `_` script of four letters in title case (`zh_Hant`), then an optional `_` region of two uppercase letters or three digits (`en_US`, `es_419`), in the order ICU writes them (`zh_Hant_TW`); then lowercase `_` suffixes (`ja_rm`), then `-` subtags of letters, digits, and `_`, with an optional `;q=` weight of 0 or 1 plus decimals. Spaces, empty parts (`en,,de`), a `-` subtag that is empty or holds a `_` (`en-`, `en-US_x`, which Nominatim answers from the part before the first `-`), and a blank value are accepted, and the handler drops a blank before the request is built. `*` is accepted although Nominatim drops it: the wildcard asks for any language, which is the local name Nominatim falls back to. A language name (`English`), a malformed token (`!!`, `x-default`), a POSIX encoding or modifier suffix (`en_US.UTF-8`, `sr_RS@latin`), a `_` script or region in the wrong case or length (`en_Us`, `zh_HANT`, `en_USA`, `en_4190`), a malformed weight (`en;q=.5`), and a list holding one unreadable part beside a readable one (`en,!!`, `English,en`) are rejected as `invalid_arguments` before any request: `Expected a language tag with a two- or three-letter primary subtag ("en", "zh-Hant", "en_US", "ja_rm"), or a comma-separated list of them, each optionally weighted ("fr;q=0.8"); a language name ("English") or an encoding or modifier suffix ("en_US.UTF-8", "sr_RS@latin") is not one.` Nominatim drops a part it cannot read and answers HTTP 200 in the local language, so nothing upstream says the preference was lost.

`toNominatimLanguage` rewrites each part for `accept-language` on `/search`, `/reverse`, and `/lookup`: an `_` script and `_` region right after the primary subtag take a `-` first, so each value is forwarded as its hyphen spelling is (`en_US` → `en-US`, `EN_US` → `en-US`, `zh_Hant_TW` → `zh-Hant-TW,zh-Hant,zh`, `es_419` → `es`); the primary subtag is lowercased, a four-letter subtag right after it that is an ISO 15924 script code is title-cased as OSM name keys spell it, and the tag is cut before its first `-` subtag carrying a digit (`EN` → `en`, `sr-latn` → `sr-Latn`, `es-419` → `es`, `en-001;q=0.8` → `en;q=0.8`, `de-CH-1996` → `de-CH`); weights, spacing, empty parts, `*`, a lowercase `_` suffix (`ja_rm`, `en_us`), and the case of every other subtag go as given: a region, a variant, and four letters that are no script (`roa-tara`, which OSM keys in lowercase). A well-formed tag an object has no name for (`ko_rm`, `eng`) is still answered silently without that language, and jsonv2 does not report which language was applied.

Nominatim sorts preferences by descending weight, breaking ties in input order. For a tag it cannot match, it tries the primary language directly unless the list already contains that primary. This skips `name:sr-Latn` on a request for `sr-Latn-RS`, and skips `name:zh-Hant` / `name:zh-Hans` on bare Chinese regional tags (`zh-TW` → `name:zh` directly). The service therefore supplies `sr-Latn-RS,sr-Latn,sr` at the original weight, and maps bare two-letter Chinese regions through a static 6-region table (`CHINESE_REGION_SCRIPTS` in `nominatim-service.ts`: `TW`, `HK`, `MO` → `zh-Hant`; `CN`, `SG`, `MY` → `zh-Hans`) to supply `<tag>,<implied-script>,zh` while preserving the tag's own region casing. Keeping the regional tag first preserves exact matches. The map is static rather than `Intl.Locale.maximize()`, which diverges between Bun and Node (e.g. `zh-US`), throws on validator-accepted tails, synthesizes `Hans` for unknown regions, and exceeds the linear CPU ceiling on long lists. An explicit script or primary keeps its position and weight, and an earlier preference for the same language keeps its own primary fallback.

If Nominatim refuses the expanded URL with HTTP 414, the service sends the normalized preferences without the generated additions. Both requests share one pacer and deadline. The cache holds the result and the fallback decision so `languageNotice` reaches both output surfaces even on a cache hit. A 414 with no additions left fails as `request_too_long` on all three tools.

**Output:**

```ts
z.object({
  result: z.object({
    place_id: z.number().describe('Nominatim internal place ID.'),
    osm_type: z.enum(['node', 'way', 'relation']).optional(),
    osm_id: z.number().optional(),
    lat: z.number().describe('Latitude in WGS84 decimal degrees.'),
    lon: z.number().describe('Longitude in WGS84 decimal degrees.'),
    display_name: z.string().describe('Full human-readable address.'),
    name: z.string().optional().describe('Feature name, if the result is a named place.'),
    category: z.string().optional(),
    type: z.string().optional(),
    addresstype: z.string().optional().describe("Nominatim's address label: an administrative boundary's level (e.g. state, county, city); otherwise usually repeats type or category."),
    address: z.record(z.string(), z.string()).optional()
      .describe('Structured address, keys varying by feature type: house_number, road, suburb, city, state, postcode, country, country_code.'),
    boundingbox: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional()
      .describe('Bounding box as [south, north, west, east] in WGS84 decimal degrees.'),
    extratags: z.record(z.string(), z.string()).optional(),
  }).describe('The closest matching OSM object at the given coordinates.'),
  attribution: z.string().describe('Required data attribution.'),
})
```

**Note:** Nominatim reverse geocoding finds the *closest* suitable OSM object, not necessarily the object whose polygon the coordinate falls in. In dense areas the result may differ from the expected address. For building-level accuracy, use zoom=18.

**Implementation note:** When no OSM data covers the given coordinates, Nominatim returns HTTP 200 with body `{"error": "Unable to geocode"}` — not an empty or null response. The handler must detect this `error` key and throw `no_coverage`; it should not return a null result object.

**Errors:**

```ts
errors: [
  {
    reason: 'no_coverage',
    code: JsonRpcErrorCode.NotFound,
    severity: 'notice',
    when: 'Nominatim returns {"error": "Unable to geocode"} for the zoom and layers sent — no OSM data at the given coordinates (e.g., open ocean or unmapped territory) or no object in the requested layers',
    recovery: 'Verify the coordinates (latitude, longitude in WGS84 decimal degrees). A lower zoom never finds a result where a higher one found none; zoom 18 searches every level.',
  },
  {
    reason: 'invalid_parameters',
    code: JsonRpcErrorCode.InvalidParams,
    severity: 'notice',
    when: 'Nominatim returned HTTP 400, refusing one of the forwarded parameters; its own message names which one',
    retryable: false,
    recovery: 'Read the parameter Nominatim named in the message and correct that value before calling again — the identical request is refused identically, so retrying unchanged cannot succeed.',
  },
  {
    reason: 'request_too_long',
    code: JsonRpcErrorCode.InvalidParams,
    severity: 'notice',
    when: 'Nominatim returned HTTP 414 because the request URL was too long.',
    retryable: false,
    recovery: 'Shorten the language list or use a Nominatim instance that accepts longer URLs.',
  },
  {
    reason: 'rate_limited',
    code: JsonRpcErrorCode.ServiceUnavailable,
    when: 'Nominatim returned HTTP 429, or HTTP 200 with a throttle document in place of JSON — the one request per second policy was exceeded',
    retryable: true,
    recovery: 'Wait several seconds before retrying and keep the call rate at or below one request per second, or point OSM_NOMINATIM_BASE_URL at a private Nominatim instance.',
  },
  {
    reason: 'upstream_error',
    code: JsonRpcErrorCode.ServiceUnavailable,
    when: 'Nominatim returned a non-2xx status other than 400, 414, or 429, or HTTP 200 with a non-JSON body carrying no throttle signature, or never answered: connection refused, host not found, or timed out',
    retryable: true,
    recovery: 'Retry after a short delay. If it persists, verify OSM_NOMINATIM_BASE_URL points at a working Nominatim endpoint — a 404 usually means the base URL is wrong — and check whether the instance is up.',
  },
]
```

The declared `recovery` is the static fallback. The throw site sends a hint built from the zoom and layer the call used: a zoom clause, then a cause clause. Below zoom 18: `Retry at zoom 18, which searches every level zoom <zoom> does and finer ones; a lower zoom never finds a result where a higher one found none.` At zoom 18, which an omitted `zoom` also sends: `Zoom 18 already searches every level, so no other zoom finds a result here.` With the address layer on (`layer` omitted, blank, or a comma-separated item equal to `address` in any casing): `A point with no result at zoom 18 is open water or unmapped territory; verify the coordinates.` With it off: `layer=<layer> leaves out the address layer, which supplies the boundary and country containing the point; add address to layer or omit layer.` No hint names a zoom below the one sent, because Nominatim's reverse search at a lower zoom considers a subset of what a higher zoom considers with the same layers.

**Annotations:** `readOnlyHint: true`, `idempotentHint: true`, `openWorldHint: true`

---

### `openstreetmap_lookup_objects`

**Input:**

```ts
z.object({
  osm_ids: z.array(z.string().meta({ pattern: OSM_REF_PATTERN.source })).min(1).max(500)
    .describe('OSM IDs to look up: N (node), W (way), or R (relation) plus the id ("N240109189"), the object path ("node/240109189"), or its openstreetmap.org URL. Always an array, including for a single ID: ["N240109189"], ["W50637691", "R146656"]. Up to 500 entries; duplicates are dropped and the first 50 unique IDs are looked up per call, the rest returned under deferred_ids to pass on the next call.'),
  extratags: z.boolean().default(false)
    .describe("Include each looked-up object's extra OSM tags — contact and metadata (phone, website, opening_hours, wikidata) and physical attributes (surface, tracktype, sac_scale, ele, access). An absent tag describes that object, not OpenStreetMap."),
  language: nominatimLanguageInput,   // as under openstreetmap_reverse_geocode
})
```

**Ref forms.** `osm_ids` and the `within` field of `openstreetmap_query_bbox` take one grammar, which `parseOsmRef` in `openstreetmap-osm-ids.ts` reduces to a canonical ref: prefix uppercased, leading zeros dropped, the id kept as a digit string. Accepted, with surrounding whitespace allowed:

| Form | Examples |
|:-----|:---------|
| Prefix letter in either case plus the id | `N240109189`, `r0237385` |
| Type word in any casing plus the id, optionally after a leading `/` | `node/240109189`, `/Relation/237385` |
| That path on `https://`, `http://`, or no scheme at `www.openstreetmap.org`, `openstreetmap.org`, or `osm.org`, with any `/…`, `?…`, or `#…` tail | `https://www.openstreetmap.org/node/240109189/history` |

Rejected: `node:1`, `n/1`, `node 1`, bare digits, `/go/…` short links, `/?node=1`, `/browse/…`, API URLs, other hosts, and an uppercase scheme or host. The host is pinned because other sites running the OSM website software keep their own id spaces. An id above 9223372036854775807 (2^63 − 1) is refused before any request, as `invalid_id_format` here and `invalid_scope` on `within`; the id is compared as a digit string, never as a `Number`. Id 0, in any form, names no OSM object either: `within` refuses it before any request as `invalid_scope` (`within (R0) names id 0, but OSM ids start at 1.`), since Overpass answers `rel(0)` with an HTTP 400, while `osm_ids` sends it to Nominatim and lists it under `not_found`, the right answer there. The check sits in `resolveScope`, not `parseOsmRef`, which both fields share. On `osm_ids` the pattern is advertised on each item as a JSON-Schema `pattern` and enforced in the handler, so one malformed entry fails the whole call as `invalid_id_format` with a message naming the accepted forms, which a schema rejection that can only echo the pattern would not. `within` enforces its pattern in Zod and takes way and relation forms only, so a node in any form is a schema rejection naming the accepted forms. The casing is spelled as per-letter character classes because a JSON-Schema `pattern` carries no flags and Zod drops a RegExp's.

**Output:** Same shape as `openstreetmap_search_places` (array of place results, `addresstype` included), plus a `not_found` array of the requested IDs with no Nominatim record — each once, in canonical form (trimmed, prefix uppercased, leading zeros stripped; duplicates dropped before the lookup). A non-empty `not_found` writes a `notice` saying the object may exist unindexed and carrying the `openstreetmap_query_raw` existence check: `[out:json];(node(id:…);way(id:…);rel(id:…););out tags;`, one group per type present in that order, IDs in `not_found` order, with `limit` set to the `not_found` length. `format()` renders the list as `**Not found in Nominatim:**`.

Past 50 unique IDs (Nominatim's `/lookup` batch), the first 50 are looked up and the rest return in an optional `deferred_ids` array, rendered as `**Deferred IDs:**`. The `notice` then opens with `Looked up the first 50 of <N> unique IDs; pass deferred_ids as osm_ids on the next call for the other <N - 50>.`, followed by the `not_found` sentence when that list is non-empty — one `notice`, since this tool has no other writer of it.

**Errors:**

```ts
errors: [
  {
    reason: 'invalid_id_format',
    code: JsonRpcErrorCode.ValidationError,
    severity: 'notice',
    when: 'An array element is not a single OSM ID in an accepted form, or names an id above 9223372036854775807.',
    recovery: 'Each array element must be one OSM ID string: N (node), W (way), or R (relation) plus the id ("N12345", not "12345"), the object path ("node/12345"), or its openstreetmap.org URL — not a nested list of IDs in one element. No OSM id exceeds 9223372036854775807.',
  },
  {
    reason: 'invalid_parameters',
    code: JsonRpcErrorCode.InvalidParams,
    severity: 'notice',
    when: 'Nominatim returned HTTP 400, refusing one of the forwarded parameters; its own message names which one',
    retryable: false,
    recovery: 'Read the parameter Nominatim named in the message and correct that value before calling again — the identical request is refused identically, so retrying unchanged cannot succeed.',
  },
  {
    reason: 'request_too_long',
    code: JsonRpcErrorCode.InvalidParams,
    severity: 'notice',
    when: 'Nominatim returned HTTP 414 because the request URL was too long.',
    retryable: false,
    recovery: 'Shorten the language list or use a Nominatim instance that accepts longer URLs.',
  },
  {
    reason: 'rate_limited',
    code: JsonRpcErrorCode.ServiceUnavailable,
    when: 'Nominatim returned HTTP 429, or HTTP 200 with a throttle document in place of JSON — the one request per second policy was exceeded',
    retryable: true,
    recovery: 'Wait several seconds before retrying and keep the call rate at or below one request per second, or point OSM_NOMINATIM_BASE_URL at a private Nominatim instance.',
  },
  {
    reason: 'upstream_error',
    code: JsonRpcErrorCode.ServiceUnavailable,
    when: 'Nominatim returned a non-2xx status other than 400, 414, or 429, or HTTP 200 with a non-JSON body carrying no throttle signature, or never answered: connection refused, host not found, or timed out',
    retryable: true,
    recovery: 'Retry after a short delay. If it persists, verify OSM_NOMINATIM_BASE_URL points at a working Nominatim endpoint — a 404 usually means the base URL is wrong — and check whether the instance is up.',
  },
]
```

**Annotations:** `readOnlyHint: true`, `idempotentHint: true`, `openWorldHint: true`

---

### `openstreetmap_query_nearby`

The primary Overpass convenience tool. Generates an Overpass QL `around` filter internally.

**Tag selection.** Choose `amenity` or `tag_key` as the primary mode. A supplied `tag_value` is exact equality; omission is key existence (`tag_key: "shop"` emits `["shop"]`). After trimming, `"*"` on `amenity` or on `tag_value` / `filters[].value` under an exact lowercase key in `PRIMARY_FEATURE_KEYS` resolves to key existence (`tagValue` omitted, dropping `list_item` on that entry; `tag_value_match: "list_item"` beside `amenity` stays rejected before value inspection), while non-primary keys (`name`, `ref`, `operator`) keep `"*"` literal. Up to five additional `filters: [{ key, value? }]` are ANDed in input order. `amenity: "restaurant", filters: [{ key: "cuisine", value: "italian" }, { key: "name" }]` emits `["amenity"="restaurant"]["cuisine"="italian"]["name"]`. Omitted `filters` and `[]` add no conditions.

OSM stores multi-valued tags as semicolon lists (`cuisine=pizza;italian`), which exact equality misses. `tag_value_match: "list_item"` on the primary tag, or `match: "list_item"` on a filter entry, matches the value as one item of such a list: `filters: [{ key: "cuisine", value: "pizza", match: "list_item" }]` emits `["cuisine"~"(^|;) *pizza *(;|$)"]`. The server builds the regex and escapes the value; callers never write QL or regex. Each POSIX ERE special the per-context metacharacter check lets through (`. ^ $ * + ? { | ( ) [ ]`) is emitted as `\\` plus the character (`qlRegexLiteral`), because Overpass QL strips one backslash from a quoted string before the regex compiles; `}` stays literal once every `{` is escaped, and `-` is special only inside `[...]`, which cannot open once `[` is escaped. An omitted or `"exact"` mode resolves to the same filter as a call that names no mode, so the two emit identical QL and share one cache key.

`amenity` is the generic category field, but many categories live under a sibling primary key, and the `amenity=<v>` spelling of them is a stray: `tourism=museum` carries 111,484 features on taginfo, `amenity=museum` 119. The `amenity` description names those keys (`tourism`, `leisure`, `shop`, `historic`, `natural`), and a static value → key map shared by both tools (`openstreetmap-amenity-strays.ts`) lists the values whose `amenity=<v>` holds under 0.15% of `<key>=<v>`, each `<key>=<v>` carrying at least 9,000 features. When the resolved primary tag is `amenity=<v>` with `<v>` in the map — the shortcut, or `tag_key: "amenity"` with that value, in either match mode — the response's `notice` names the real key: `In OpenStreetMap this category is tagged tourism=museum, not amenity=museum; retry with tag_key "tourism" and tag_value "museum".` The hint is advisory; the emitted query and its results never change.

A primary feature key or value sent in the wrong spelling fails the same way. OpenStreetMap writes those keys and their values in lowercase with underscores (across the 999 most-used `amenity` and `shop` values on taginfo, under 0.01% of uses carry an uppercase letter or a space), and Overpass matches tags exactly, so `amenity=Hospital` matches nothing in a city full of `amenity=hospital`. `PRIMARY_FEATURE_KEYS` lives in `openstreetmap-tag-input.ts` (and is re-exported by `openstreetmap-tag-hint.ts` so both tag resolution and retry hints share one allowlist without a circular import) and lists the 28 primary keys of the OSM wiki's Map features page. When a listed key or its value, as sent and after trimming, carries an uppercase letter or whitespace — in the primary tag, the `amenity` shortcut, or any filter — `notice` names the whole respelled chain in `effectiveTag` form: `OpenStreetMap writes primary feature keys and their values in lowercase with underscores, and tags match exactly; retry with amenity=fast_food.` Respelling lowercases and turns each whitespace run into `_`; hyphens stay, and entries under other keys stay as sent. A primary-key value carrying `,`, `|`, or `;` leaves its value untouched in `conventionalEntry` so a joined value such as `amenity: "cafe, restaurant"` does not draw a contradictory `amenity=cafe,_restaurant` spelling hint (a capitalized key like `Amenity` still draws the key spelling hint). On a confirmed-empty page, `joinedValueHint` flags primary-key values containing `,`, `|`, or `;`: it explains that each was matched as one literal string, recommends one call per value or `openstreetmap_query_raw` with an inline single-line regex example (falling back to `["amenity"~"^(cafe|restaurant)$"]` if the value spans lines or yields fewer than two non-empty items), and when `;` appears adds `list_item` guidance (`tag_key "amenity"` with `tag_value_match "list_item"` when the `amenity` shortcut was used, `tag_value_match "list_item"` on `tag_key`, or `match "list_item"` on `filters[]`). The stray-amenity lookup runs on the respelled primary, so `amenity: "Museum"` draws one hint, naming `tourism=museum`. The allowlist covers the keys known to follow the convention and nothing else: free-text keys (`name`, `brand`, `operator`, `ref`, `addr:*`) are case-sensitive, and lowercasing `brand=Starbucks` turns its matches into none. The hints are advisory in the same way: the query, `elements`, `totalFound`, and `effectiveTag` stay exactly as sent.

**Tag projection.** `tag_keys` (up to 50 strings; `[]` or all-blank reads as omitted and returns the full tag set) cuts each returned feature's `tags` to the listed keys. Keys are trimmed, matched exactly and case-sensitively with no wildcards (list `name:en` to get it), deduplicated, and returned in the listed order; a listed key a feature lacks is absent from its `tags`. The `name` field is unaffected, and `tags.name` appears only when `name` is listed. Projection is the last step on the page, so the query text, the cache key, `distance_meters`, 0 m containing areas, `totalFound`, `truncated`, `nextOffset`, `effectiveTag`, `effectiveArea`, and `notice` are what they would be without it. `projectTags` builds new tag objects: the service hands each feature's tags out by reference and identical in-flight calls share one result, so a cut made in place would reach a caller that asked for every tag. A downtown Seattle containment call (`boundary=administrative`, `radius_meters` 50) returned 38,315 bytes of JSON-RPC result without `tag_keys` and 1,940 with `["admin_level", "wikidata"]` (2026-11-11).

All keys and values are trimmed before `*` normalization and validation. Supplied blank values, blank keys, duplicate trimmed keys anywhere in the chain, a `list_item` mode with no value to match (key existence, or `tag_value_match` beside `amenity`), and disallowed Overpass metacharacters are rejected as `invalid_tag`. Metacharacter checks are per-context: keys disallow `" \ [ ] ; ( )`, exact values disallow only `"` and `\` (allowing `( ) [ ] ;` that appear in real OSM values such as `name="HEYTEA (South Lake Union)"`, `cuisine="pizza;italian"`, and multi-part `opening_hours`), and `list_item` values disallow `"`, `\`, and `;` (accepting `( ) [ ]`, which `qlRegexLiteral` escapes before Overpass's POSIX ERE engine). Blank unused `tag_key`/`tag_value` fields remain valid in amenity mode; nonblank mixed primary modes fail. The flat fields remain, with typed `anyOf` branches requiring either `amenity` or `tag_key`, attached using `.strict().meta(TAG_MODE_SCHEMA_META)`; runtime mutual exclusion remains in the shared resolver.

**Input:**

```ts
z.object({
  lat: z.number().min(-90).max(90).describe('Center latitude in WGS84 decimal degrees.'),
  lon: z.number().min(-180).max(180).describe('Center longitude in WGS84 decimal degrees.'),
  radius_meters: z.number().positive().max(50000).default(1000)
    .describe('Search radius in meters. Max 50,000m (50km). Larger radii increase query time and result counts — keep under 5,000m for dense urban POI queries.'),
  amenity: z.string().optional()
    .describe('OSM amenity tag value (e.g. "hospital", "pharmacy", "restaurant", "atm"), or "*" for any amenity; shortcut for tag_key="amenity". Exactly one primary mode is required: this or tag_key, never both. Many categories live under other keys — tourism (museums, hotels, viewpoints), leisure (parks, pitches, playgrounds), shop (supermarkets), historic (castles, memorials), natural (beaches, peaks); query those with tag_key and tag_value.'),
  tag_key: z.string().optional()
    .describe('Primary OSM tag key; omit tag_value to match any feature carrying the key, or supply it for exact equality. The alternative to amenity, never both. Additional filters are ANDed with this tag.'),
  tag_value: z.string().optional()
    .describe('Literal value paired with tag_key for exact equality (e.g., "park", "supermarket"); omit (or pass "*" on primary feature keys like amenity or shop) for key existence. Exact equality misses semicolon-list values (cuisine=pizza;italian); tag_value_match "list_item" catches them. Explicit empty or whitespace-only values are invalid. Keys and values are trimmed; blank unused fields are ignored in amenity mode.'),
  tag_value_match: z.enum(['exact', 'list_item']).optional()
    .describe('How tag_value matches: "exact" (default) or "list_item", one item of a semicolon list. Needs tag_value; not available with amenity.'),
  filters: z.array(z.object({
    key: z.string().describe('Literal nonblank OSM tag key, unique across the primary tag and all filters after trimming.'),
    value: z.string().optional().describe('Literal value to match. Omit (or pass "*" on primary feature keys) for key existence; an explicitly blank value is invalid. Trimmed before matching.'),
    match: z.enum(['exact', 'list_item']).optional().describe('How value matches: "exact" (default) or "list_item". Needs value.'),
  }).strict()).max(5).optional().describe('Up to five additional filters, ANDed with the required primary amenity or tag_key filter in input order. Omitted or [] adds no conditions. Exact values miss semicolon-list values; set match "list_item" on the entry. Keys must be unique after trimming and disallow Overpass QL metacharacters (" \\ [ ] ; ( )); exact values disallow " and \\; list_item values also disallow ;.'),
  element_types: z.array(z.enum(['node', 'way', 'relation'])).min(1).default(['node', 'way', 'relation'])
    .describe('OSM element types to search, at least one. Nodes cover most standalone POIs, ways most buildings and areas, relations large parks, lakes, campuses, and boundaries. Omit the field to search all three; pass ["node", "way"] to leave relations out. An empty array is rejected because it can only match nothing.'),
  tag_keys: z.array(z.string()).max(50).optional()
    .describe("Return only these tag keys in each feature's tags, matched exactly; list name:en to get it, no wildcards. Shrinks responses on heavily tagged features such as boundary relations. Matching, ranking, and paging still read every tag. Omitted or [] returns the full tag set."),
  limit: z.number().int().min(1).default(20)
    .describe('Maximum results to return, up to 500 per call; a larger value is served as 500 and limitNotice says so. Applied after the Overpass query — if the area has more features, they are truncated.'),
  offset: z.number().int().min(0).default(0)
    .describe('Features to skip after distance sorting; pass nextOffset from a truncated page.'),
  timeout_seconds: z.number().int().min(5).max(60).default(25)
    .describe('Overpass query timeout in seconds. Increase for large radius or dense areas.'),
}).strict().meta(TAG_MODE_SCHEMA_META)
```

**Output:**

```ts
z.object({
  elements: z.array(z.object({
    osm_type: z.enum(['node', 'way', 'relation']).describe('OSM element type.'),
    osm_id: z.number().describe('OSM element ID. Use with osm_type for Nominatim lookup.'),
    lat: z.number().optional().describe("Latitude: a node's own, or the center of a way's or relation's bounding box."),
    lon: z.number().optional().describe('Longitude (same).'),
    distance_meters: z.number().optional().describe("Great-circle distance from the query center to the feature's nearest point, rounded to one decimal: 0 inside an area, never 0 for a route; to a way's or relation's bounding-box center when notice says so. Absent for a way or relation that arrived without geometry."),
    name: z.string().optional().describe('Feature name from OSM tags.'),
    tags: z.record(z.string(), z.string()).describe('All OSM tags for this feature, or only the keys tag_keys lists. Values are always strings.'),
  })).describe('Matching OSM features, up to the limit.'),
  data_timestamp: z.string().optional().describe('OSM data freshness timestamp from the Overpass response. Absent when the endpoint reported no freshness metadata.'),
  attribution: z.string(),
})
```

**Enrichment:** `effectiveTag` reports the complete ordered chain (`amenity=restaurant, cuisine=italian, name`) under the `Tag Filter` trailer label, writing a list-item match as `key∋value` (`amenity=restaurant, cuisine∋pizza`) so the echo and every notice built from it describe the emitted filter. `effectiveTagKeys` (trailer label `Tags Returned`) lists the `tag_keys` the page was cut to, comma-separated, and is present only when `tag_keys` was set, so a tag missing from a projected feature is not read as missing from OpenStreetMap. `totalFound`, `truncated`, and optional `nextOffset` describe the full result set and current page; `servingEndpoint` attributes the response. `areasTimestamp` (trailer label `Areas Data As Of`) is the response's `timestamp_areas_base`, present when the query ran the containment arm — ways or relations searched, the area lookup not refused — and the endpoint reported it; Overpass rebuilds its area database on its own schedule, so it lags `data_timestamp`. An empty result or exhausted offset gets `notice` with the full chain and the appropriate recovery. A retry hint — the conventional spelling of a primary feature key or value, or the key a stray `amenity` value is tagged under — is added to `notice` on every page, composed once per call because `ctx.enrich.notice()` keeps only its last write:

| Page | `notice` |
|:--|:--|
| Nothing matched | `No <effectiveTag> features found <scope>.`, then `[tagHint, joinedHint, nameHint]` in order, in place of the generic "Try …" advice |
| Matches returned | the tag hint alone |
| Offset past the end | the paging notice, then the tag hint |
| `within` ref did not resolve (`openstreetmap_query_bbox`) | the unresolved-boundary notice, with no hint |

On any `openstreetmap_query_nearby` page, the relation-area caveat (on a confirmed-empty page when relations were searched and containment ran, explaining that unnamed multipolygon relations match only when their outline lies within `radius_meters`), the center-distance sentence (**Past the read ceiling**), then the containing-areas sentence (**An endpoint that refuses the area lookup**), and any antimeridian unchecked-candidates sentence follow what the table puts in `notice` (on a new line after a name-search hint), or make up the whole `notice` when the table puts nothing there.

**Name-search hint.** An exact match on `name` or a `name:*` key — a value present, `match` absent or `"exact"` — that matched nothing writes a hint, because OSM names carry branch suffixes and their own casing (`name=Dick's Drive-In` misses `Dick's Drive-In - Queen Anne`). It fires only on a page with `totalFound` 0 (not one past the end, not one with matches), for the first such entry in the chain, primary tag then `filters` in input order, when neither its key nor its value carries a line break; key existence, a `list_item` match, `brand`, and `Name` or `alt_name` draw none. Under `within` it needs the boundary to have resolved. It is a sentence, then each route on a line of its own, and `renderNoticeMarkdown` prints each route line as one code span, so it copies out with no backslash. Routes: the `openstreetmap_search_places` arguments (`{"query":"<value>","viewbox":{"west":…,"south":…,"east":…,"north":…},"bounded":true}`, the value as sent) and an `openstreetmap_query_raw` query (`[out:json][timeout:25];nwr["<key>"~"<value>",i](<s>,<w>,<n>,<e>);out center tags;`) matching the value anywhere in the key, in any case. `foldNameRegex` NFC-normalizes the validated tag value and builds the printed ERE in one linear pass: literal runs escape ERE specials via `qlRegexLiteral` (`St. Mark's` → `St\\. Mark…`), apostrophe variants (`'`, `‘`, `’`, `ʼ`, `` ` ``, `´`) expand to `APOSTROPHE_GROUP`, dash/space variants (` `, `\u00A0`, `\u202F`, `-`, `U+2010–U+2015`, `U+2212`) expand to `DASH_SPACE_GROUP`, and NFC `\p{L}[\u0300-\u036f]*` accented-letter clusters whose NFD strips `U+0300–U+036F` marks to a non-empty base differing from NFD expand to `(<cluster>|<stripped-NFC>)` without escaping the added groups (leaving non-letters like `≠`, Hangul, Japanese dakuten, and standalone combining marks untouched). A box crossing the antimeridian and a zero-width or zero-height box get the raw query alone, since Nominatim's viewbox needs west < east and south < north. A `within` boundary whose bounds cover at most 12 Overpass index blocks gets **both** the `openstreetmap_search_places` arguments (over its bounds rounded outward to 4 decimals, noting the viewbox can include matches just outside the boundary) and the area-scoped raw query when non-crossing bounds exist and round to a valid viewbox (`west < east && south < north`), else the raw query alone (including when its query printed no bounds); the boundary form is `rel(<id>);map_to_area->.a;nwr[…](area.a);` (`way(<id>)` for a `W` ref). Overpass reads an area before the tag filter only while the area covers at most 12 of its index blocks (`Area_Constraint::delivers_data`); past that it runs the name regex over every `name` value in the database first. Each block is 0.1048576° on a side, and the count is the block rows `⌊(lat + 91) × 10⁷ / 2²⁰⌋` from `minlat` to `maxlat` times the block columns `⌊lon × 10⁷ / 2²⁰⌋` from `minlon` to `maxlon`, inclusive, after rounding each coordinate to Overpass's 1e-7° grid, each side of the antimeridian counted separately when `minlon` is greater than `maxlon`. A boundary over the limit gets the search arguments alone, with its bounds rounded outward to 4 decimals as the viewbox (when valid), and none when those bounds cross the antimeridian. That viewbox is the boundary's bounding box, not its outline, so the search can return matches just outside it (Oregon, Idaho, or British Columbia for Washington). The bounds come from the `within` query itself (see **Generated QL under `within`**). A crossing box is searched as one box per side of the antimeridian in one union, `(nwr[…](<s>,<w>,<n>,180);nwr[…](<s>,-180,<n>,<e>););`, because Overpass measures a box whose west is greater than its east by the distance between the two, nearly 360°, and the single-box form ran out its timeout. `openstreetmap_query_bbox` draws the box from its corners as given; `openstreetmap_query_nearby` from the radius, latitude ± r / 111,195 m and longitude ± r / (111,195 m × cos lat), rounded outward to 4 decimals, a band that reaches a pole spanning every longitude (`west -180`, `east 180`) and an edge past ±180° wrapping into a crossing box. A box whose height times width is one square degree or more gets the search arguments alone: Overpass reads a box before the tag filter only under that size (`Bbox_Constraint::delivers_data` in its source tests `(north - south) * abs(east - west) < 1.0`), and at or over it the name regex runs over the whole database first. The raw query ran out its timeout for a 2 km radius at the South Pole (0.036° × 360°) and for a strip 0.01° tall and 135° wide, and answered in 1.6 s for the same strip 90° wide. A 50 km radius draws a box that large above latitude 36°. A crossing box with a side that large draws no hint, since neither route would run.

**Notice rendering.** `openstreetmap_query_nearby`, `openstreetmap_query_bbox`, and `openstreetmap_search_places` declare `enrichmentTrailer.notice: { render: renderNoticeMarkdown }`, because a notice quotes the caller's tag text or query, which the framework's default quote leaves live (`*x*` as emphasis, `<b>` as HTML, a line break then `#` or `-` as a heading or list). Each line is quoted on its own and escaped with the framework's `escapeMarkdownInline`; a line that starts with `[out:json]` or `{"` renders as one code span holding it byte for byte; lines join with hard breaks, a final line break is `&#10;`, and CR or CRLF read back as LF. A CommonMark parse of the quote reads back `structuredContent.notice` exactly, which is unchanged, and a notice with no Markdown-active character renders as `> <notice>`. `openstreetmap_lookup_objects` and `openstreetmap_query_raw` keep the default rendering, since their notices quote only canonical refs and numbers. A NUL in a tag value is admitted by the validator and does not read back, as `escapeMarkdownInline` documents.

A `limit` above 500 is served as 500 and writes `limitNotice` (`Requested limit <R> exceeds this tool's maximum of 500, so 500 was applied.`, trailer label `Limit Clamped`) on its own key, never into `notice`; the page slice, `truncated`, `nextOffset`, and the past-the-end retry offsets all read the applied 500. `openstreetmap_query_raw` clamps the same way, and `openstreetmap_search_places` at 40. The `limit` schemas enforce `.int()` and a minimum of 1 and set no `.max()`, so the only upper bound they advertise is the safe-integer `maximum` Zod emits for `.int()`: a schema ceiling above the clamp would refuse a call the clamp answers.

Every field reaches both `structuredContent` and `content[]`.

Results are distance-sorted before paging, with unmeasured elements last. `distance_meters` is measured to each feature's nearest point, not to its `lat`/`lon`: a node's own coordinate; for a way or relation, the nearest vertex or segment of its geometry clipped to a box holding the circle, or 0 when the point lies inside an area — a closed way not tagged `area=no`, or a `multipolygon`/`boundary` relation, tested by ray parity over the segments the strip print returns, so a point in a hole is outside. Route and other relations are never areas. The containment arm matches an area holding the point whatever `radius_meters` is (**Containing areas**), so such an area reads 0 even when its whole outline lies outside the radius. When the geometry response passes the read ceiling, ways and relations are measured to their `lat`/`lon` (a way's center, the midpoint of a relation's bounds) instead and `notice` ends with a sentence saying so (see **Past the read ceiling**). The service ranks the response before caching it, so the cache holds records only and a re-page repeats the first page's distances and order. The complete generated QL, including the entire filter chain, keys the existing 10-minute cache; changing a filter changes the key, while changing only the page reuses the full result set within the cache ceiling: 100,000 elements, the only ceiling a ranked result meets, since ranking drops the geometry prints before the write.

**Errors:**

```ts
errors: [
  {
    reason: 'invalid_tag',
    code: JsonRpcErrorCode.ValidationError,
    severity: 'notice',
    when: 'Tag modes conflict or are missing, a key or supplied value is blank, keys repeat after trimming, a list_item match has no value, or a key or value carries disallowed Overpass QL metacharacters (" \\ [ ] ; ( ) in keys; " \\ in exact values; " \\ ; in list_item values).',
    recovery: 'Provide either amenity (e.g., "hospital") or tag_key (e.g., "shop"); omit tag_value for key existence or supply a nonblank literal value for equality. Use at most five additional filters with unique trimmed keys; omit an entry value for existence, never send a blank value. A list_item match needs a value and never applies to amenity; use tag_key "amenity" instead. Keys disallow Overpass QL metacharacters (" \\ [ ] ; ( )); exact values disallow " and \\; list_item values disallow ", \\, and ;; use openstreetmap_query_raw for arbitrary Overpass QL.',
  },
  {
    reason: 'query_timeout',
    code: JsonRpcErrorCode.Timeout,
    when: 'The query exceeded timeout_seconds',
    retryable: false,
    recovery: 'Reduce radius_meters, add more specific tag filters, or increase timeout_seconds and retry.',
  },
  {
    reason: 'result_too_large',
    code: JsonRpcErrorCode.ServiceUnavailable,
    severity: 'notice',
    when: "Overpass ran out of memory on this query, or its response passed the server's 64 MiB read ceiling",
    recovery: 'Narrow the query: reduce radius_meters, add more specific tag filters, or limit element_types.',
  },
  {
    reason: 'rate_limited',
    code: JsonRpcErrorCode.ServiceUnavailable,
    when: 'Every configured endpoint refused the query as throttled — HTTP 429, or a throttle document in place of JSON.',
    retryable: true,
    recovery: 'Every configured Overpass endpoint refused this query as throttled. Wait at least 30 seconds before retrying, longer when the error carries a retryAfter asking for more, and make fewer Overpass calls at once. For sustained load, pin a private Overpass instance via OSM_OVERPASS_BASE_URL.',
  },
  {
    reason: 'upstream_error',
    code: JsonRpcErrorCode.ServiceUnavailable,
    when: 'Overpass reported a runtime error that is neither a timeout nor memory exhaustion',
    recovery: 'Read the Overpass remark carried verbatim in the message: it names the fault. Retry in a minute when it points at the dispatcher or database being unavailable; otherwise adjust the query it describes.',
  },
  {
    reason: 'overpass_gateway_timeout',
    code: JsonRpcErrorCode.Timeout,
    when: 'Overpass answered HTTP 504 or 408 with no busy-dispatcher remark — the query exceeded the endpoint's own time budget, not timeout_seconds',
    retryable: true,
    recovery: 'Shrink the work per query: reduce radius_meters, add more specific tag filters, or narrow element_types, then retry. The endpoint budget is fixed, so raising timeout_seconds alone will not clear a 504 or 408.',
  },
  {
    reason: 'overpass_unavailable',
    code: JsonRpcErrorCode.ServiceUnavailable,
    when: 'Overpass answered an HTTP 5xx other than 501 and 504, a 425, or a 504 or 408 whose remark says its dispatcher is too busy or turned off — the endpoint is down, restarting, shedding load, or not taking the query yet',
    retryable: true,
    recovery: 'The query is fine; the endpoint is not. Wait about 30 seconds and retry unchanged. If it keeps failing, pin a mirror or private instance via OSM_OVERPASS_BASE_URL.',
  },
  {
    reason: 'endpoints_exhausted',
    code: JsonRpcErrorCode.Timeout,
    when: 'No endpoint completed within its attempt window, or the total budget ran out first',
    retryable: true,
    recovery: 'Shrink the work per query, then retry; every endpoint tried was too slow to answer a query this size. Listing a healthy mirror in OSM_OVERPASS_ENDPOINTS gives the retry a second server to reach.',
  },
  {
    reason: 'endpoints_unavailable',
    code: JsonRpcErrorCode.ServiceUnavailable,
    when: 'No configured endpoint would serve the call — connections refused, DNS failures, HTTP refusals such as 401/403/404, throttling, or instance faults, in some mix',
    retryable: true,
    recovery: 'The query is fine; no endpoint would serve it. Read the per-endpoint outcomes in the message: a refused or unresolvable host, or one answering 401/403/404, belongs out of OSM_OVERPASS_ENDPOINTS, while a throttle or instance fault usually clears within a minute. An outcome marked (cooling down) is one an earlier call met; that host is skipped until its cooldown of 30 seconds to 10 minutes lapses.',
  },
  {
    reason: 'endpoints_rejected',
    code: JsonRpcErrorCode.ServiceUnavailable,
    when: 'Every configured endpoint refused the call by HTTP status: a 401, 403, 404, or 501, a redirect, or another non-retried status below 500 other than 400 and 429',
    retryable: false,
    recovery: 'The query is fine, but every configured endpoint refused this server, so a retry gets the same answer. A 404 usually means a wrong path in OSM_OVERPASS_BASE_URL or OSM_OVERPASS_ENDPOINTS; a 401, a 403, or a redirect means a missing or invalid API key, or a block. Fix or replace those endpoints, or add a working mirror.',
  },
  {
    reason: 'pacer_shed',
    code: JsonRpcErrorCode.RateLimited,
    when: 'The query waited 30 seconds in total for an Overpass slot while other calls held every slot it could take',
    retryable: true,
    recovery: 'Other calls held every Overpass slot this query could take for its whole 30-second wait. Wait the retryAfter seconds the error names, then call again unchanged.',
  },
]
```

One helper, `overpassStatusReason`, maps the status for all three tools, reading the `Error:` line `extractOverpassError` takes off the body — never the raw body. OSM3S XML-escapes that line, so the extractor decodes it before anything reads it or cuts it to 300 characters: the five XML entities and decimal and hex character references, in one pass, so `&amp;quot;` reads `&quot;`; a reference naming no XML character stays as written. A remark that quotes reaches the message as `the element "id-query"`, never `&quot;id-query&quot;`, and no classifier's verdict depends on entity text. A 504 or 408 whose line carries the OSM3S instance signature (`dispatcher`, `too busy`, `open64:` — the one pattern `overpass-error.ts` shares with the service's remark check) is `overpass_unavailable`: OSM3S sends a 504 only when its dispatcher could not admit the query or is turned off, so the query never ran. Any other 504 or 408 — a proxy's gateway page carries no such line — is `overpass_gateway_timeout`. Each reason's declared code is the code its statuses carry, so the tools restate the error through `ctx.fail`, passing the status fields and putting the cause in the message (`Overpass reported: …`): a gateway 504 or 408 stays `Timeout` (-32004); every other 5xx that reaches a tool (500, 502, 503), a 425, and a refused 504 or 408 leave as `ServiceUnavailable` (-32000), `data.status` still the status Overpass sent. A 501 never reaches a tool bare: the service files it as a refusal, so it ends on `endpoints_rejected`. The framework files 425 under `Timeout`; the service maps it to `ServiceUnavailable` with `httpErrorFromResponse`'s `codeOverride`, so it carries the 503 path's code from the request onward. In the walk and the retry, 408 and 425 move as 504 and 503 do — transient, so a pinned endpoint is asked four times and a listed mirror is asked next at once — unless the 504 or 408 is one an instance refused, which is an instance fault: one submission per host, never asked again in that call.

**Annotations:** `readOnlyHint: true`, `openWorldHint: true`

---

### `openstreetmap_query_bbox`

Same shape as `openstreetmap_query_nearby`, but the spatial filter is an area rather than a radius — and there are two ways to name one. Either all four corner fields, or `within` carrying a single OSM boundary ref (`R237385`, `W13800188`), which is exactly the `osm_type` + `osm_id` pair the three Nominatim tools already return. `within` takes the way and relation forms of the grammar under `openstreetmap_lookup_objects` (**Ref forms**): `relation/237385` and its openstreetmap.org URL read as `R237385`.

**Input:**

```ts
z.object({
  within: z.union([
    z.literal(''),
    z.string().regex(AREA_REF_PATTERN, { error: AREA_REF_FORMS }).describe('One way or relation ref, path, or openstreetmap.org URL.'),
  ]).optional()
    .describe('OSM boundary to search inside, as one ref: R plus a relation id ("R237385", Seattle) or W plus a closed-way id ("W13800188", a park), case-insensitive, or the object path ("relation/237385") or its openstreetmap.org URL. Take it from osm_type plus osm_id on openstreetmap_search_places, openstreetmap_reverse_geocode, or openstreetmap_lookup_objects. The alternative to the four corner fields, never both. A node ref is rejected: a node is never an area. A ref that maps to no Overpass area returns an empty page whose notice names the cause.'),
  south: z.number().min(-90).max(90).optional().describe('Southern boundary latitude (minimum latitude). One of four corner fields: supply all four, or use within instead.'),
  west: z.number().min(-180).max(180).optional().describe('Western boundary longitude (minimum longitude). A west greater than east is valid, not an error: Overpass reads it as an antimeridian-crossing box and returns the union of west..180 and -180..east.'),
  north: z.number().min(-90).max(90).optional().describe('Northern boundary latitude (maximum latitude).'),
  east: z.number().min(-180).max(180).optional().describe('Eastern boundary longitude (maximum longitude). A value below west describes an antimeridian crossing rather than an inverted box.'),
  amenity: z.string().optional().describe('OSM amenity tag value shortcut (e.g. "cafe", "bench", "hospital"), or "*" for any amenity. Exactly one primary mode is required: this or tag_key, never both. Many categories live under other keys — tourism (museums, hotels, viewpoints), leisure (parks, pitches, playgrounds), shop (supermarkets), historic (castles, memorials), natural (beaches, peaks); query those with tag_key and tag_value.'),
  tag_key: z.string().optional().describe('Primary OSM tag key; omit tag_value to match any feature carrying the key, or supply it for exact equality. The alternative to amenity, never both. Additional filters are ANDed with this tag.'),
  tag_value: z.string().optional().describe('Literal value paired with tag_key for exact equality (e.g., "park", "supermarket"); omit (or pass "*" on primary feature keys like amenity or shop) for key existence. Exact equality misses semicolon-list values (cuisine=pizza;italian); tag_value_match "list_item" catches them. Explicit empty or whitespace-only values are invalid. Keys and values are trimmed; blank unused fields are ignored in amenity mode.'),
  tag_value_match: z.enum(['exact', 'list_item']).optional().describe('How tag_value matches: "exact" (default) or "list_item", one item of a semicolon list. Needs tag_value; not available with amenity.'),
  filters: z.array(z.object({
    key: z.string().describe('Literal nonblank OSM tag key, unique across the primary tag and all filters after trimming.'),
    value: z.string().optional().describe('Literal value to match. Omit (or pass "*" on primary feature keys) for key existence; an explicitly blank value is invalid. Trimmed before matching.'),
    match: z.enum(['exact', 'list_item']).optional().describe('How value matches: "exact" (default) or "list_item". Needs value.'),
  }).strict()).max(5).optional().describe('Up to five additional filters, ANDed with the required primary amenity or tag_key filter in input order. Omitted or [] adds no conditions. Exact values miss semicolon-list values; set match "list_item" on the entry. Keys must be unique after trimming and disallow Overpass QL metacharacters (" \\ [ ] ; ( )); exact values disallow " and \\; list_item values also disallow ;.'),
  element_types: z.array(z.enum(['node', 'way', 'relation'])).min(1).default(['node', 'way', 'relation'])
    .describe('OSM element types to search, at least one. Nodes cover most standalone POIs, ways most buildings and areas, relations large parks, lakes, campuses, and boundaries. Omit the field to search all three; pass ["node", "way"] to leave relations out. An empty array is rejected because it can only match nothing.'),
  tag_keys: z.array(z.string()).max(50).optional()
    .describe("Return only these tag keys in each feature's tags, matched exactly; list name:en to get it, no wildcards. Shrinks responses on heavily tagged features such as boundary relations. Matching, ranking, and paging still read every tag. Omitted or [] returns the full tag set."),
  sort_by: z.object({
    key: z.string().describe('Tag whose numeric value ranks the features, e.g. "ele", "population".'),
    order: z.enum(['desc', 'asc']).default('desc').describe('"desc" puts the largest value first.'),
  }).strict().optional()
    .describe("Rank the whole match set by a tag's numeric value before offset and limit apply. A value ranks when it is a plain decimal such as 4392 or -12.5; one with a unit, comma, range, or list (8280ft, 2,5, 100-200, 849;871) is not converted. Those and features lacking the tag follow the ranked ones in default order, counted in unrankedCount. A blank key means no sort."),
  limit: z.number().int().min(1).default(20)
    .describe('Maximum results to return, up to 500 per call; a larger value is served as 500 and limitNotice says so. Applied after the Overpass query — if the area has more features, they are truncated.'),
  offset: z.number().int().min(0).default(0).describe('Features to skip before applying limit; pass nextOffset from a truncated page.'),
  timeout_seconds: z.number().int().min(5).max(60).default(25)
    .describe('Overpass query timeout in seconds. Increase for large bounding boxes or dense areas.'),
}).strict().meta(crossTagModes([['south', 'west', 'north', 'east'], ['within']]))
```

`crossTagModes` crosses the two spatial modes with the two tag modes, so the advertised `anyOf` is four typed required-sets — `[south, west, north, east, amenity]`, `[south, west, north, east, tag_key]`, `[within, amenity]`, `[within, tag_key]` — and every field stays in root `properties`. Nothing in it is enforced by Zod: `resolveScope` and `resolveTagInput` in the handler are the only enforcement points, the same division the tag modes have always had.

**Generated QL under `within`:** `map_to_area` on the ref, a count sentinel, a `scope` print of the boundary's own `name`, `boundary`, and `admin_level` tags, then the same tag chain and record print the bbox path emits. With an exact name in the chain (`name` or `name:*`, an exact match rather than `list_item`, and no line break in key or value), `out bb ids;` follows `rel(N);map_to_area->.a;` (`way(N)` for a `W` ref) ahead of the count sentinel, printing the boundary element with its `bounds` for the name hint's route choice. `readAreaScope` treats everything before the sentinel as that bounds print, so it never reaches `elements`, `totalFound`, or paging, while a feature carrying the boundary's own id after the sentinel still counts. Every other chain sends the query as the example shows it.

```
[out:json][timeout:25][maxsize:268435456];
rel(237385);map_to_area->.a;
.a out count;
.a convert scope ::id=id(),name=t["name"],boundary=t["boundary"],admin_level=t["admin_level"];out;
(
  node["amenity"="school"](area.a);
  way["amenity"="school"](area.a);
  relation["amenity"="school"](area.a);
)->.matched;
(node.matched;way.matched;);
out center tags;
rel.matched;
out bb tags;
```

**Output and enrichment:** Same shape as `openstreetmap_query_nearby`, except no `distance_meters`. Without `sort_by`, results arrive nodes, then ways, then relations, each by ascending OSM id, under both scopes: Overpass prints a set by type, then id, and `elements` says that order is not a ranking. `tag_keys` and `effectiveTagKeys` work as under `openstreetmap_query_nearby` (**Tag projection**). A `within` call adds `effectiveArea` and, when the endpoint reports it, `areasTimestamp`. `effectiveArea` is the ref, the boundary it reached — its `name`, then its `boundary` and `admin_level` tags in parentheses, those it carries — and the Overpass area it mapped to: `R237385 Seattle (boundary=administrative, admin_level=8) → Overpass area 3600237385 (relation 237385)`, `W13800188 Volunteer Park → Overpass area of closed way 13800188`. `convert` writes a tag the boundary lacks as `""` and empty values are left out, so a boundary carrying none of the three reads as the ref and the Overpass area alone, with no name or tags between them: `R237385 → Overpass area 3600237385 (relation 237385)`. A ref that reached no area prints no `scope` element, so no name or tags appear, and no area id is named: `effectiveArea` reads `<ref> → no Overpass area` (`R999999999999 → no Overpass area`), the same string on `structuredContent` and in the `**Scope:**` trailer line. `readAreaScope` removes the `scope` element with the sentinel, so neither reaches `elements`, `totalFound`, or paging. The name is upstream text: the enrichment trailer renders `effectiveArea` as a code literal on `content[]`, and `structuredContent` carries it raw.

**Ranking with `sort_by`.** `sort_by: { key, order }` ranks the full cached match set by the numeric value of one tag before `offset` and `limit` cut the page, since Overpass can sort by nothing but type and id. `order` is `desc` (the default) or `asc`, and the object is closed, so a misspelled field is rejected rather than dropped. A value ranks when its trimmed text is a plain decimal (`^-?\d+(\.\d+)?$`). Units, commas, ranges, lists, and approximations are not converted, because OSM's default unit differs by key and a comma or dot can be a decimal or a thousands separator; they follow the ranked ones under both orders, in default order, as do features lacking the tag, and ties keep default order. A blank key means no sort. Ranking reads the full tags, so the sort key need not be in `tag_keys`. `unrankedCount` (trailer label `Unranked by sort_by`) counts the features that did not rank and is present whenever a sort applies, 0 included, so its presence also says the page is ranked. The sort is stable and builds a new array, so every page served from one cached set sees one ranking. Live (2026-11-11), Mount Rainier (`within: "R1399219"`, `natural=peak`, an `ele` filter, `sort_by: { key: "ele" }`, `limit: 5`) returned Columbia Crest 4392, Point Success 4302, Liberty Cap 4297, Gibraltar Rock 3863, and Tahoma Cleaver 3533, of 158.

**Errors:** Same as `openstreetmap_query_nearby` (invalid_tag, query_timeout, result_too_large, rate_limited, upstream_error, overpass_gateway_timeout, overpass_unavailable, endpoints_exhausted, endpoints_unavailable, endpoints_rejected, pacer_shed — the same primary-mode, blank-value, duplicate-key, list-item, and metacharacter validation applies; the two 5xx recovery hints name the bounding box instead of the radius, and `result_too_large`'s names the bounding box or a smaller `within` boundary), plus:

```ts
{
  reason: 'invalid_scope',
  code: JsonRpcErrorCode.ValidationError,
  severity: 'notice',
  when: 'No usable spatial scope: within sent alongside a corner field, neither scope sent, only part of the four-corner set sent, or a within id of 0 or above 9223372036854775807.',
  recovery: 'Choose one scope and give it whole: either all four corner fields (south, west, north, east), or within carrying a single OSM boundary ref — R for a relation, W for a closed way. Never both, and never a partial corner set. OSM ids run from 1 to 9223372036854775807.',
}
{
  reason: 'invalid_bbox',
  code: JsonRpcErrorCode.ValidationError,
  severity: 'notice',
  when: 'south exceeds north — the latitude bounds are inverted',
  recovery: 'Order the bounds so south is at most north (south is the minimum latitude, north the maximum); a west greater than east is valid and describes an antimeridian-crossing box.',
}
```

A ref that maps to no Overpass area is **not** an error. It returns the empty page with a notice naming the cause — a nonexistent id, an unclosed way, a relation Overpass does not index as an area (it builds relation areas only for `multipolygon`, `boundary`, or `admin_level` relations with `name`, or relations with `postal_code`/`addr:postcode`), or the serving endpoint's area data predating the boundary or not covering it (a regional extract), dated `(as of <areasTimestamp>)` when the page carries it — which is a different problem from a boundary that resolved and held nothing. The notice carries the `openstreetmap_query_raw` check for the ref (`[out:json];(rel(id:<id>););out tags;`, `way(id:<id>)` for a `W` ref, with `limit` 1), since Nominatim indexes neither unclosed ways nor relations without an Overpass area. It is three lines: the causes and `To check the ref, call openstreetmap_query_raw with limit 1 and this query:`, the query alone on line two, so the renderer prints it as one copyable code span, then `An empty result means the id is not in the endpoint's OpenStreetMap data; otherwise its tags show what it is. Or scope with the four corner fields instead.`

**Annotations:** `readOnlyHint: true`, `openWorldHint: true`

---

### `openstreetmap_query_raw`

Escape hatch for full Overpass QL expressiveness. Use for multi-type queries, union queries, relation membership, historical queries, or any spatial operation the convenience tools don't cover.

**Input:**

```ts
z.object({
  query: z.string()
    .describe('Overpass QL query string. Must include [out:json]. The server sets the endpoint and User-Agent; do not include those. With no [maxsize:N] it adds [maxsize:268435456] (256 MiB), which a busy endpoint admits sooner than its 512 MiB default; write your own to change it. Example: "[out:json][timeout:15];node[\\"natural\\"=\\"peak\\"](47.5,-122.5,47.7,-122.2);out body;"'),
  limit: z.number().int().min(1).default(20)
    .describe('Maximum elements to return, up to 500 per call; a larger value is served as 500 and limitNotice says so. Applied after the Overpass query — if the query matched more, they are truncated.'),
  offset: z.number().int().min(0).default(0)
    .describe('Elements to skip before applying limit, for paging a large result set. ...'),
  max_element_bytes: z.number().int().min(1_000).optional()
    .describe('Serialized-byte budget for one element, in UTF-8 bytes, applied per element after limit and offset — the dimension limit cannot bound, a single relation or geometry-heavy way. Omitted, every element arrives whole. An over-budget element keeps every scalar and its tags but has its members, nodes and geometry withheld whole ... That disclosure is not counted against the budget, so a bounded element runs ~60 bytes per withheld key above it.'),
  timeout_seconds: z.number().int().min(5).max(180).default(30)
    .describe('How long Overpass may spend on the query. A [timeout:N] directive in the query string wins over this. The client waits the full value rather than cutting a long query off early ...'),
})
```

**Output:**

```ts
z.object({
  elements: z.array(z.record(z.unknown())).describe('Raw Overpass elements for this page, up to the limit. Shape varies by type: nodes carry lat/lon, ways nodes[], relations members[]. An element over max_element_bytes swaps its members, nodes, or geometry for withheld_keys, each naming the key, its item count, and its byte size.'),
  total_elements: z.number().describe('Number of elements returned on this page. See totalFound for the full match count.'),
  snapshot_date: z.string().optional().describe('Historical snapshot timestamp requested by a [date:...] settings directive. Absent for current-data queries and empty [date:""].'),
  data_timestamp: z.string().optional().describe('OSM data freshness timestamp from the Overpass response; on a [date:...] snapshot query this still reports the endpoint’s current database time rather than snapshot_date.'),
  attribution: z.string(),
})
```

**Snapshot and area freshness.** `extractOverpassSnapshotDate` (`overpass-ql.ts`) scans the query's leading settings block before the first top-level `;` in one linear pass (honoring `/* ... */` and `// ...` comments and quoted strings, lowercase `date`, single or double quotes; the last `[date:...]` wins and an empty `[date:""]` or `[date:'']` clears any earlier date). When non-empty, `snapshot_date` reaches `structuredContent` and `format()` prints `**Snapshot as of:** <escaped>` and relabels `data_timestamp` as `**Database as of:**` instead of `**Data as of:**`. Separately, whenever Overpass returns `osm3s.timestamp_areas_base` (area-scoped queries using `map_to_area`, `is_in`, or `area`), `openstreetmap_query_raw` emits `areasTimestamp` in enrichment (trailer label `Areas Data As Of`).

**Enrichment (per-element bound, present only when `max_element_bytes` is set and an element went over it):**

```ts
{
  withheldElements: z.array(z.object({
    type: z.string(),            // OSM element type of the bounded element
    id: z.number(),              // OSM id of the bounded element
    keys: z.array(z.string()),   // members / nodes / geometry withheld whole
    offset: z.number(),          // absolute offset in the full match set
    maxElementBytes: z.number(), // true UTF-8 byte size — the smallest budget that returns it whole
  })).optional(),
  withheldNotice: z.string().optional(),
}
```

With no `max_element_bytes`, no per-element bound applies and every element arrives whole; `limit` and the query's own `out` verbosity size the response. With it set, an element over it loses its heavy keys — `members`, `nodes`, and `geometry`, whether an array or the one GeoJSON object a derived element (`convert`, `make` with `geom()`) carries — largest-first, and only as many as it takes to fit: a way whose `geometry` alone put it over budget keeps its `nodes`. A withheld object `geometry` reports its coordinate positions as `item_count` (1 for a `Point`, the vertices of a `LineString`, the sum over a `Polygon`'s rings and a `GeometryCollection`'s members). Nothing is truncated to a prefix, no other key is touched, and an over-budget element carrying no heavy key is returned untouched. Every size here is a UTF-8 byte count, so a CJK or Cyrillic value costs what it costs on the wire. The withheld state, its item counts and byte sizes, and the retrieval recipe are represented identically on `structuredContent` and `content[]`, so the parity contract from #20 holds one level deeper. `withheldNotice` is executable verbatim. It opens with `Re-call with max_element_bytes <largest withheldElements[].maxElementBytes on the page> to return this page whole.` (the same query, `limit`, and `offset`, with only `max_element_bytes` raised to a value at least as large as every element on the page, so the call withholds nothing), then names, for up to three elements (the rest counted and left to `withheldElements`), the same `query`, `limit: 1`, the element's absolute `offset`, and `maxElementBytes` as the raised budget.

`max_element_bytes` has a floor of 1,000 and no ceiling: it is an output byte budget, where a larger value only means "return more of this element whole", so every withheld element gets a recipe, whatever its size.

A query that matched nothing is an answer, not a fault: the query parsed (a syntax fault fails as `query_error`), and it may carry no bbox or around filter at all. The `notice` reads `No elements returned: nothing in the endpoint's data matches the query, which is the full answer for an id lookup. If matches were expected, check the tag filters and any bbox or around bounds, or test the query at overpass-turbo.eu.`

**Errors:**

```ts
errors: [
  {
    reason: 'query_error',
    code: JsonRpcErrorCode.ValidationError,
    severity: 'notice',
    when: 'Overpass returned a 400 error with an HTML body indicating malformed query syntax',
    recovery: 'Fix the fault the message names — a missing [out:json], or the parse error Overpass reported with its line and character — and resend; the identical query is refused identically.',
  },
  // The message carries the upstream parse error ("line 1: parse error: ...") because
  // the service captures the whole error document — see the request-path decision below.
  {
    reason: 'query_timeout',
    code: JsonRpcErrorCode.Timeout,
    when: 'The query exceeded its timeout',
    retryable: false,
    recovery: 'Add [timeout:N] to the query string with a higher value, or simplify the query (smaller bbox, fewer element types, more specific tags).',
  },
  {
    reason: 'result_too_large',
    code: JsonRpcErrorCode.ServiceUnavailable,
    severity: 'notice',
    when: "Overpass ran out of memory on this query, or its response passed the server's 64 MiB read ceiling",
    recovery: "Narrow the query scope: reduce the bbox or around radius, add more tag filters, or limit element types. Past the read ceiling, also print less per element (out tags or out center rather than out geom or out body). Only when Overpass ran out of memory, raise [maxsize:N] in the query instead, up to 536870912 (Overpass's own default); a busy endpoint is slower to admit a larger value and may refuse it as busy.",
  },
  {
    reason: 'rate_limited',
    code: JsonRpcErrorCode.ServiceUnavailable,
    when: 'Every configured endpoint refused the query as throttled — HTTP 429, or a throttle document in place of JSON.',
    retryable: true,
    recovery: 'Every configured Overpass endpoint refused this query as throttled. Wait at least 30 seconds before retrying, longer when the error carries a retryAfter asking for more, and make fewer Overpass calls at once. For sustained load, pin a private Overpass instance via OSM_OVERPASS_BASE_URL.',
  },
  {
    reason: 'upstream_error',
    code: JsonRpcErrorCode.ServiceUnavailable,
    when: 'Overpass reported a runtime error that is neither a timeout nor memory exhaustion',
    recovery: 'Read the Overpass remark carried verbatim in the message: it names the fault. Retry in a minute when it points at the dispatcher or database being unavailable; otherwise adjust the query it describes.',
  },
  {
    reason: 'overpass_gateway_timeout',
    code: JsonRpcErrorCode.Timeout,
    when: 'Overpass answered HTTP 504 or 408 with no busy-dispatcher remark — the query exceeded the endpoint's own time budget, not the [timeout:N] directive',
    retryable: true,
    recovery: 'Shrink the work per query: narrow the bbox or around radius, add more tag filters, or split the query into parts, then retry. The endpoint budget is fixed, so raising [timeout:N] alone will not clear a 504 or 408.',
  },
  {
    reason: 'overpass_unavailable',
    code: JsonRpcErrorCode.ServiceUnavailable,
    when: 'Overpass answered an HTTP 5xx other than 501 and 504, a 425, or a 504 or 408 whose remark says its dispatcher is too busy or turned off — the endpoint is down, restarting, shedding load, or not taking the query yet',
    retryable: true,
    recovery: 'The query is fine; the endpoint is not. Wait about 30 seconds and retry unchanged. If it keeps failing, pin a mirror or private instance via OSM_OVERPASS_BASE_URL.',
  },
  {
    reason: 'endpoints_exhausted',
    code: JsonRpcErrorCode.Timeout,
    when: 'No endpoint completed within its attempt window, or the total budget ran out first',
    retryable: true,
    recovery: 'Shrink the work per query, then retry; every endpoint tried was too slow to answer a query this size. Listing a healthy mirror in OSM_OVERPASS_ENDPOINTS gives the retry a second server to reach.',
  },
  {
    reason: 'endpoints_unavailable',
    code: JsonRpcErrorCode.ServiceUnavailable,
    when: 'No configured endpoint would serve the call — connections refused, DNS failures, HTTP refusals such as 401/403/404, throttling, or instance faults, in some mix',
    retryable: true,
    recovery: 'The query is fine; no endpoint would serve it. Read the per-endpoint outcomes in the message: a refused or unresolvable host, or one answering 401/403/404, belongs out of OSM_OVERPASS_ENDPOINTS, while a throttle or instance fault usually clears within a minute. An outcome marked (cooling down) is one an earlier call met; that host is skipped until its cooldown of 30 seconds to 10 minutes lapses.',
  },
  {
    reason: 'endpoints_rejected',
    code: JsonRpcErrorCode.ServiceUnavailable,
    when: 'Every configured endpoint refused the call by HTTP status: a 401, 403, 404, or 501, a redirect, or another non-retried status below 500 other than 400 and 429',
    retryable: false,
    recovery: 'The query is fine, but every configured endpoint refused this server, so a retry gets the same answer. A 404 usually means a wrong path in OSM_OVERPASS_BASE_URL or OSM_OVERPASS_ENDPOINTS; a 401, a 403, or a redirect means a missing or invalid API key, or a block. Fix or replace those endpoints, or add a working mirror.',
  },
  {
    reason: 'pacer_shed',
    code: JsonRpcErrorCode.RateLimited,
    when: 'The query waited 30 seconds in total for an Overpass slot while other calls held every slot it could take',
    retryable: true,
    recovery: 'Other calls held every Overpass slot this query could take for its whole 30-second wait. Wait the retryAfter seconds the error names, then call again unchanged.',
  },
  {
    reason: 'query_unsupported',
    code: JsonRpcErrorCode.ServiceUnavailable,
    severity: 'notice',
    when: 'Every configured endpoint lacks the data the query reads: attic data for [date:], [diff:], or [adiff:], or metadata for out meta',
    retryable: false,
    recovery: 'The query is valid, but no configured Overpass endpoint holds the data it reads, so a retry gets the same answer. The message names what each endpoint lacks: for no attic data, drop the [date:], [diff:], or [adiff:] setting to query current data; for no meta data, drop meta from each out statement. Or point OSM_OVERPASS_BASE_URL or OSM_OVERPASS_ENDPOINTS at an instance that holds that data, such as overpass-api.de.',
  },
]
```

Both 5xx reasons go through `ctx.fail` with the status fields as data, as on `openstreetmap_query_nearby`: each reason's declared code is the code its statuses carry, so the status-mapped code survives and `data.status` keeps the status Overpass sent. Both append the `Error:` cause Overpass states in the 5xx body — the same extraction the 400 path uses, shared with `openstreetmap_query_nearby` and `openstreetmap_query_bbox` via `services/overpass/overpass-error.ts`. The captured body is then dropped from `error.data` either way — extracted or not, it is a server-side working buffer — rather than forwarded under `body` and the legacy `responseBody` alias.

**Annotations:** `readOnlyHint: true`, `openWorldHint: true`

---

## Workflow Analysis

### Common agent workflow: place name → NWS weather

| # | Tool | Purpose |
|:--|:-----|:--------|
| 1 | `openstreetmap_search_places` | "Seattle" → `{lat: 47.6062, lon: -122.3321}` |
| 2 | `nws_get_forecast` (NWS server) | coordinates → weather forecast |

### Common agent workflow: reverse geocode + POI search

| # | Tool | Purpose |
|:--|:-----|:--------|
| 1 | `openstreetmap_reverse_geocode` | coordinates → "Belltown, Seattle, WA" |
| 2 | `openstreetmap_query_nearby` | same coordinates, `amenity="pharmacy"`, `radius_meters=500` → nearby pharmacies |

### Common agent workflow: known OSM ID → details

| # | Tool | Purpose |
|:--|:-----|:--------|
| 1 | `openstreetmap_lookup_objects` | `osm_ids=["W169511257"]` → Harborview Medical Center details |

---

## Design Decisions

**Two services, one server.** Nominatim and Overpass are conceptually separate APIs, but they complement each other to form a complete location-resolution story. Splitting into two servers would force every agent to configure two MCP servers for what is essentially one domain. The cohesive 6-tool surface is easy to understand and the unified `openstreetmap_*` prefix makes the domain clear.

**`openstreetmap_search_places` handles both free-form and structured in one tool.** The two modes are mutually exclusive at the Nominatim API level, but they serve the same user goal (forward geocoding). One tool with clear input validation beats two tools that users have to choose between. Handler validates: `query` XOR structured fields.

**No separate special-phrases tool.** The Nominatim search endpoint has a "special phrases" feature (e.g., "restaurants in Berlin") that can return place-type results. This is not distinct enough to warrant a second tool alongside `openstreetmap_search_places` — a free-form query there handles it. For exhaustive POI queries by area, Overpass is the right tool per Nominatim's own documentation.

**`openstreetmap_query_nearby` and `openstreetmap_query_bbox` as separate tools** (not a single tool with a `mode` param). The two spatial filter types have meaningfully different inputs: around requires a center + radius, bbox requires four coordinates. Combining them into one tool would require either awkward mutually-exclusive groups or an opaque `mode` enum. The cognitive cost of two clearly named tools is lower than one opaque tool.

**`amenity` shortcut in Overpass convenience tools.** The `amenity` tag covers common POI queries (hospital, pharmacy, restaurant, cafe, etc.). The flat shortcut stays mutually exclusive with the primary `tag_key` mode. Omitting a value now means key existence; a bounded list of extra literal filters adds AND conditions without exposing raw QL. Blank values and duplicate keys are rejected so an accidental form value or repeated constraint cannot silently change the intended query. The shortcut invites `amenity` as the generic category field, which it is not: a value tagged under a sibling key (`tourism=museum`) returns nothing or a few strays through it, so a mapped stray value draws a `notice` naming the real key rather than a silent rewrite, which would return features carrying a tag the caller did not ask for and put `effectiveTag` at odds with the input.

**The record print by type in generated Overpass queries.** Ways and relations don't have a single lat/lon — they have a set of node references. Nodes and ways print `out center tags`, the midpoint of the element's bounding box (not a centroid), which is a usable POI location and gives every element type one. Relations print `out bb tags` and the service takes the midpoint of their `bounds`: `out center` came back 180° of longitude away for a relation whose bounds wrap across the antimeridian, because Overpass takes the plain mean of the wrapped longitudes, where the midpoint of the box needs the half-turn correction its own `Bbox_Double::center_lon` applies. A way's box never wraps, and a box costs about 60 B a record more than a center, so only relations pay for one. The alternative (`out geom`) would put full node arrays in the output and is appropriate for route/area rendering but not for POI queries. The midpoint is no measure of distance, though: a park that contains the point can have its midpoint a kilometre away, so `openstreetmap_query_nearby` adds clipped geometry prints to the same request and measures `distance_meters` from them, leaving the records print as it is.

**Session-level caching in `ctx.state`.** Nominatim's usage policy requires caching. Geocoding the same query twice in one session is wasteful and potentially policy-violating. Cache keys should include all query parameters. TTL: 60 minutes (geocoding results change rarely within a session).

**Rate limiting in NominatimService.** The 1 req/sec hard limit must be enforced server-side. The framework's `createPacer` holds consecutive request starts 1050ms apart in one FIFO line — retries included — so concurrent callers start one interval apart, and a caller that cancels while waiting leaves the line. Each call also has one 50 s budget, counted from before it joins the line and covering the slot wait, every attempt, and every backoff; the 30 s attempt window and the transient-retry rules are unchanged. When it runs out the call ends as `upstream_error` (`Nominatim did not answer within the 50000ms budget for this call.`), and a caller's cancellation outranks it. Per the usage policy, MCP tools shouldn't generate bursts of automated requests that could resemble bulk geocoding.

**No autocomplete.** The Nominatim usage policy explicitly forbids autocomplete use. The tools do not accept partial inputs in a way that would enable autocomplete patterns — all queries are submitted as complete search strings.

**No geometry output in Nominatim tools.** The `polygon_geojson`, `polygon_svg`, etc. parameters add boundary geometry. This is useful for rendering but would bloat the tool output significantly. Deferred — add as an optional parameter if agents consistently need polygon boundaries.

**`openstreetmap_lookup_objects` included despite lower frequency.** When an agent workflow has an OSM ID from a prior step (e.g., from an Overpass result), lookup is the efficient path to get full Nominatim address details — a single batch request instead of a geocoding round trip. Looks up 50 unique IDs per call (Nominatim's own batch size) and accepts up to 500 entries, so a full 500-row Overpass page passes in one call and the remainder comes back as `deferred_ids`.

---

## Known Limitations

**Nominatim reverse geocoding is "closest object," not "containing polygon."** The API finds the nearest indexed OSM object, which may not be the building or parcel the coordinate is inside. In dense urban areas, the result can be a neighboring feature. This is inherent to the API — not something the server can fix. Documented in the `openstreetmap_reverse_geocode` tool description.

**Overpass returns element order, not proximity order.** `openstreetmap_query_nearby` computes `distance_meters` to each feature's nearest point and sorts nearest-first before applying `offset` and `limit`, with unmeasured elements last. `openstreetmap_query_bbox` retains upstream order (nodes, then ways, then relations, each by ascending OSM id) unless `sort_by` ranks the match set by a tag's numeric value first.

**`distance_meters` edge cases.** Overpass's `around` measures on a 40,000 km circumference while `distance_meters` uses the 6,371 km mean-radius sphere, so a feature Overpass matched at the edge of `radius_meters` can report up to 0.075% past it (37 m at 50 km). Overpass also measures `around` to the great-circle arc of each segment, while `distance_meters`, the clip boxes, and ray parity use the straight lat/lon segment; the two part only on segments tens of kilometres long (a maritime boundary), where the distance can exceed `radius_meters` by the gap between arc and chord (122 m for a point 1.8 m from the arc of a 74 km east–west segment at 48.3°N), or be omitted when the chord misses the circle's box. A closed ring that is not an area by convention but carries no `area=no` (a roundabout tagged only `highway`) reads 0 for a point it encloses. For a search across the antimeridian, the service checks the additional box candidates against the unrounded distance before caching or paging. It keeps the matches from `around` and containment even when their displayed distance exceeds the radius. Longitudes are folded to the side nearest the point, and the clip box is written west > east as Overpass reads it; a point exactly on ±180° counts no segment beyond it, since OSM splits everything there. A circle reaching a pole spans every longitude; containment of a polygon enclosing a pole follows its lat/lon outline, as it does for every OSM consumer.

**Nominatim does not return exhaustive POI lists.** The search endpoint returns the best matches for a query, not all matching objects. For exhaustive lists ("all pharmacies in Seattle"), use Overpass. Nominatim's own documentation states this explicitly.

**Nominatim cannot select by OSM attribute tag.** All three Nominatim-backed tools pick their objects by something other than an attribute tag — name and address relevance, coordinate proximity, or an explicit ID list — and `extratags` only decorates whatever objects that pick produced. (`layer` and `featureType` narrow by tag-derived class on two of the three; the constraint is about attribute tags such as `surface` or `sac_scale`, not the whole tag space.) Two consequences: an absent tag describes the returned object rather than OpenStreetMap, and a named feature can resolve to a different OSM object than the one carrying the tags a caller wants (`Fimmvörðuháls` resolves to a `highway=track` way with no `sac_scale`, while the way carrying `sac_scale=hiking` shares the name). Selecting or enumerating by tag is Overpass-only. Post-filtering Nominatim results by a requested tag was rejected — the endpoint returns top-N by relevance, so filtering afterward turns a silent wrong answer into a silent empty one. The constraint reaches the response as a `tagSelectionCaveat` enrichment field: on every successful `openstreetmap_search_places` response, and on `openstreetmap_reverse_geocode` and `openstreetmap_lookup_objects` when the call requested `extratags`.

**Overpass data has a lag of a few minutes** relative to the OSM main database. The `data_timestamp` in tool output surfaces this. The field is omitted when the response carries no `osm3s.timestamp_osm_base` — a non-standard or proxied endpoint reached through `OSM_OVERPASS_BASE_URL` or `OSM_OVERPASS_ENDPOINTS` — so absence means no freshness metadata was reported, never that the data is current.

**Antimeridian bounding boxes depend on the endpoint.** A `west > east` box is Overpass QL for a box crossing 180°, and the default endpoint evaluates it as the union of `west..180` and `-180..east` — verified against `overpass-api.de`, where a crossing box returns exactly the elements its two non-crossing halves return. `openstreetmap_query_bbox` passes such bounds through unchanged rather than splitting them, so a mirror or private instance that does not implement the wrap will answer differently; the deterministic workaround there is two calls, one per half.

**Rate limits are per-instance.** The default Nominatim instance (nominatim.openstreetmap.org) has a 1 req/sec hard limit. The public Overpass instances allow one query in flight per user, with no parallel runs and no spreading load across servers, and ask a throttled client to wait at least 30 seconds. `OSM_OVERPASS_MAX_CONCURRENCY` defaults to 1 and caps submissions client-side so they queue locally rather than piling onto the endpoint; an unsuffixed later entry in `OSM_OVERPASS_ENDPOINTS` is failover only, so the default server keeps one query in flight across every endpoint. A higher cap, or an entry sized with `|N`, is for an instance whose operator allows parallel queries — a private or paid one, never a public instance such as the FOSSGIS servers, maps.mail.ru, or overpass.private.coffee. The cap bounds what this server sends at once; it does not eliminate HTTP 429, because Overpass keeps a slot reserved for the full `[timeout:N]` after answering — a run of short queries can free the client's slot while the endpoint's is still held. A 429 then surfaces as `rate_limited` on the first attempt instead of being re-submitted, carrying `status` and any `Retry-After` as `retryAfter`; its hint says to wait at least 30 seconds, longer when `retryAfter` asks for more. Both endpoints can be overridden via config to use private instances when higher throughput is needed.

**A mirror can differ from the primary in coverage and freshness, and neither shows up as an error.** A region-scoped Overpass instance answers a query outside its extract with HTTP 200 and an empty element list, which is indistinguishable from "nothing matched" — so listing one in `OSM_OVERPASS_ENDPOINTS` converts a loud endpoint failure into a silent wrong answer. Mirrors also lag the main instance, sometimes by weeks. Neither is detectable at the protocol level, which is why failover is opt-in and every response reports `servingEndpoint` alongside `data_timestamp`.

**One tool call stops submitting after its time budget**, counting the per-attempt deadline, the slot queue wait, and retry backoff; the call settles at the budget, since the attempt in flight is aborted when it runs out and a backoff that would outlast it is not slept. The budget is at least 120 seconds and grows with the `[timeout:N]` the query carries, so `openstreetmap_query_raw` at `timeout_seconds: 180` gets 210 seconds per attempt inside a 240-second call. The endpoint enforces its own budget independently and may answer HTTP 504 before any of this binds.

**No Overpass history/attic queries in convenience tools.** The raw query tool supports Overpass's `[date:"..."]` and `retro` syntax if users need historical snapshots, but the convenience tools don't expose this.

---

## API Reference

### Nominatim

| Parameter | Notes |
|:----------|:------|
| Base URL | `https://nominatim.openstreetmap.org` |
| Format | Always use `format=jsonv2` (default for `/search` is the web UI, not JSON) |
| Rate limit | 1 req/sec; valid User-Agent required |
| Search limit | Max 40 results per `/search` request |
| Lookup batch | Max 50 OSM IDs per `/lookup` request |
| Address keys | Vary by country/feature type; not normalized across results |
| Importance | 0–1 float; higher = more globally prominent |
| Coordinates | `lat`, `lon` and every `boundingbox` entry are decimal **strings**, zero-padded to seven places (`"0.0000000"`, `"-180.0000000"`) |
| `place_id` | Internal to the Nominatim instance — not portable across deployments. Use `osm_type` + `osm_id` for stable references |

### Overpass QL essentials

```
[out:json][timeout:25][maxsize:268435456];
(
  node["key"="value"](filter);
  way["key"="value"](filter);
  relation["key"="value"](filter);
)->.matched;
(node.matched;way.matched;);
out center tags;
rel.matched;
out bb tags;
```

**Filters:**
- Tag equality: `["key"="value"]`; key existence: `["key"]`. Adjacent filters are ANDed, e.g. `["amenity"="restaurant"]["cuisine"="italian"]["name"]`
- Tag regex: `["key"~"regex"]`, a POSIX ERE. The string is unescaped once before the regex compiles, so a literal `.` is written `\\.`. List-item match on a semicolon-valued tag: `["cuisine"~"(^|;) *pizza *(;|$)"]` matches `pizza`, `pizza;italian`, and `italian; pizza`, never `pizzeria`
- Around: `(around:radius_meters,lat,lon)` — all three elements in one `around` statement
- Bbox: `(south,west,north,east)` — Overpass bbox order is S,W,N,E (latitude-first)
- Area: `rel(<id>);map_to_area->.a;` or `way(<id>);map_to_area->.a;`, then `(area.a)` on each statement. Overpass builds relation areas only for `type=multipolygon`, `type=boundary`, or `admin_level` relations with `name`, or relations with `postal_code`/`addr:postcode`, so `rel(<id>);map_to_area` selects nothing for relations outside those rules (such as unnamed multipolygons). A relation's area id is `3600000000 + id`; ways have no such formula any more — `2400000000 + id` was removed in Overpass 0.7.57 and resolves to nothing, so a closed way is reached through `map_to_area` alone
- Union: wrap multiple statements in `( ... );`

**Output modes:**
- `out body` — element type, id, position, tags
- `out center tags` — adds a center point for ways/relations (use for POI queries); for a relation whose bounds wrap across the antimeridian that center lands 180° of longitude off, so print relations with `out bb tags`, which adds `bounds`, and take the midpoint from them
- `out geom` — full geometry (ways include all node coordinates); `out geom(s,w,n,e)` clips it, keeping both ends of every segment that touches the box and printing `null` for every other vertex
- `out ids geom(…)` prints a way's geometry without its node ids; a relation needs `skel` or more, since `ids` omits members

**Rate limits:** one query in flight per user, no parallel runs and no spreading load across servers; a throttled client waits at least 30 s; ≤10,000 queries/day; ≤1 GB/day. Each `[timeout:N]` slot held for N seconds even if query finishes early.

**Status endpoint:** `GET /api/status` — returns connected client ID, current time, available slots.

### Common OSM tag taxonomy for POI queries

| Category | Tag key | Example values |
|:---------|:--------|:---------------|
| Medical | `amenity` | `hospital`, `clinic`, `pharmacy`, `dentist`, `doctors` |
| Food/drink | `amenity` | `restaurant`, `cafe`, `fast_food`, `bar`, `pub` |
| Transport | `amenity` | `parking`, `bus_station`, `ferry_terminal`; `public_transport`=`stop_position` |
| Education | `amenity` | `school`, `university`, `college`, `library` |
| Finance | `amenity` | `bank`, `atm` |
| Recreation | `leisure` | `park`, `playground`, `sports_centre`, `swimming_pool` |
| Shops | `shop` | `supermarket`, `pharmacy`, `bakery`, `convenience` |
| Tourism | `tourism` | `museum`, `hotel`, `viewpoint`, `attraction`, `gallery` |
| Heritage | `historic` | `castle`, `monument`, `memorial`, `ruins` |
| Nature | `natural` | `peak`, `water`, `forest`, `beach` |
| Infrastructure | `highway` | `primary`, `residential`; `building`=`yes` |

`amenity=<v>` for a value listed under another key here is almost always a stray (`amenity=museum`: 119 worldwide against 111,484 `tourism=museum`); the convenience tools name the real key in `notice` for the values in `openstreetmap-amenity-strays.ts`.

---

## Decisions Log

| Date | Decision | Rationale |
|:-----|:---------|:----------|
| 2026-12-23 | `toNominatimLanguage` maps bare two-letter Chinese regional tags (`zh-TW`, `zh-HK`, `zh-MO` → `zh-Hant`; `zh-CN`, `zh-SG`, `zh-MY` → `zh-Hans`) via a static 6-region `CHINESE_REGION_SCRIPTS` map to inject the implied script fallback before `zh` while preserving the tag's own region casing (#155) | OSM keys `name:zh-Hant` / `name:zh-Hans` in the hundreds of thousands against a handful of regional keys, so Nominatim skipped straight to `name:zh`. Kept static rather than `Intl.Locale.maximize()`, which diverges between Bun and Node (e.g. `zh-US`), throws on validator-accepted tails, synthesizes `Hans` for unknown regions, and exceeds the linear CPU ceiling on long lists. |
| 2026-12-23 | The name-search hint folds apostrophe, dash/space, and NFC/NFD combining-diacritic (`U+0300`–`U+036F`) variants in `foldNameRegex`, and a small `within` boundary (≤12 Overpass index blocks) prints both `openstreetmap_search_places` (over rounded bounds, noting possible outside matches) and the area-scoped `openstreetmap_query_raw` query when valid non-crossing rounded bounds exist, else the raw query alone. Amends the 2026-11-23 `within` name-hint row (#154) | Exact-substring ERE missed curly apostrophes, en/em dashes, NBSP, and accented vs base-letter spellings; NFC + `\p{L}[\u0300-\u036f]*` folding covers combining diacritics (`U+0300`–`U+036F`) across accented letters without touching non-letters (`≠`), Hangul, Japanese dakuten, or standalone combining marks. Small boundaries previously omitted the Nominatim search route even when their rounded bounds formed a valid viewbox. |
| 2026-12-23 | Tag metacharacter validation is split per context: keys disallow `" \ [ ] ; ( )`, exact values disallow only `"` and `\`, and `list_item` values disallow `"`, `\`, and `;`, while `qlRegexLiteral` now also escapes `( ) [ ]` for POSIX ERE (#153) | Inside a quoted QL equality string only `"` and `\` can break out or alter escapes; `( ) [ ] ;` are inert and occur in real OSM values (`name="HEYTEA (South Lake Union)"`, `cuisine="pizza;italian"`, multi-part `opening_hours`). In `list_item`, `;` stays rejected because it is the list separator while `( ) [ ]` escape cleanly. |
| 2026-12-23 | `"*"` on `amenity` or on `tag_value` / `filters[].value` under an exact lowercase key in `PRIMARY_FEATURE_KEYS` (moved to `openstreetmap-tag-input.ts`, re-exported by `openstreetmap-tag-hint.ts`) resolves to key existence (dropping `list_item` on that entry; `tag_value_match: "list_item"` beside `amenity` stays rejected), while non-primary keys keep `"*"` literal. Primary-key values carrying `,`, `|`, or `;` suppress `#124` value respelling and draw `joinedValueHint` on confirmed-empty pages in `[tagHint, joinedHint, nameHint]` order (#152) | Callers routinely pass `amenity: "*"` or `shop: "*"` for key existence and `amenity: "cafe, restaurant"` for alternation. Suppressing `#124` on joined values prevents contradictory `amenity=cafe,_restaurant` advice, and `joinedValueHint` distinguishes multi-value alternation from `list_item` matching for `;`. |
| 2026-12-23 | `openstreetmap_query_raw` reports `areasTimestamp` (`Areas Data As Of`) whenever Overpass returns `osm3s.timestamp_areas_base` (#151), and extracts a leading non-empty `[date:...]` directive via `extractOverpassSnapshotDate` into `snapshot_date` (`**Snapshot as of:**`), relabeling `data_timestamp` as `**Database as of:**` (#149). Extends the 2026-09-16 `areasTimestamp` row beyond `within` and nearby | Area-scoped raw queries (`map_to_area`, `is_in`, `area`) read Overpass's lagging area index just like `within` and `nearby`. On `[date:...]` queries Overpass's `timestamp_osm_base` still reports current database time, which read as the snapshot's date without an explicit `snapshot_date` and label split. |
| 2026-12-23 | Area-index eligibility (`type=multipolygon`, `type=boundary`, or `admin_level` relations with `name`, or `postal_code`/`addr:postcode`) is surfaced on Nominatim `osm_id`, `openstreetmap_query_raw`, `openstreetmap_query_bbox`'s unresolved-boundary notice, and `openstreetmap_query_nearby` (description plus a confirmed-empty relation-area caveat when relations were searched and containment ran) (#150) | Overpass builds relation areas only under `src/rules/areas.osm3s`, so unnamed multipolygon relations neither resolve via `rel(<id>);map_to_area` nor match via `is_in` at 0 m (unlike unnamed closed ways), matching only when their outline enters `radius_meters`. |
| 2026-11-23 | A `within` query with an exact `name` or `name:*` match in its chain prints the boundary's bounds ahead of the count sentinel (`out bb ids;`), and the name hint picks its route by the index blocks those bounds cover: the raw query alone at 12 or fewer, the `openstreetmap_search_places` arguments alone over the bounds rounded outward to 4 decimals above that, and no hint above it when the bounds cross the antimeridian. A resolved boundary with no bounds keeps the raw route. Amends the 2026-11-22 name-hint row, whose `within` boundaries all got the raw query | Past 12 blocks Overpass runs the name regex over every `name` value in the database before reading the area, so the raw route for Washington (R165479, 2,618 blocks) ran out its timeout while Seattle's (R237385, 12 blocks) answered (#143). The print is one extra boundary read in the same request: +0.03 s for Washington and +0.75 s for the United States relation (single samples), and +168 response bytes for Washington. Rejected: a follow-up `rel(id);out bb;` request, a Nominatim lookup, printing bounds on every `within` call, and sizing by `admin_level`. The viewbox is the boundary's bounding box, so the search can return matches just outside the boundary. |
| 2026-11-23 | `escapeMarkdownValue` walks an object or array down to its scalars and escapes each string value and key through `escapeMarkdownInline` alone, writing array brackets as `\[` and `\]` and braces, colons, commas, numbers, booleans, and null as they stand. A CommonMark parse reads the result back as the JSON, and the text is the escaping of the whole JSON except that a `<` only a later string could close as an email autolink stays as written. Beside the 100,000-element ceiling, the service serves but does not cache an unranked result whose Overpass response body is over 25 MiB (`CACHE_MAX_BYTES`), so each page re-queries, and the `offset` description of `openstreetmap_query_raw` names both; a ranked `openstreetmap_query_nearby` result stays on the element count alone. Supersedes the element-count-only ceiling of the 2026-08-02 row and the item-by-item escaping of the 2026-11-22 `escapeMarkdownValue` row | Every escaper call now takes one string, whatever the element's shape (#141). The element ceiling counts records and a record has no size bound of its own, so the cache admits by bytes as well. 25 MiB is the size the element ceiling was chosen to cap (a cached node or way is about 250 B and a relation with `bounds` about 300 B, so a result at the ceiling is about 25–30 MB). The body is Overpass's pretty-printed JSON, so it overstates the compact JSON stored, and it is the size the read already counted, so the check costs no extra pass. A ranked result is written after ranking drops the geometry prints its body held, so a byte test would stop caching large surveys. Not done: a server-side limit on concurrent page builds, since they run after the handler returns and a slot taken in the handler cannot hold them, and a default `max_element_bytes` (#131 stands). |
| 2026-11-23 | `max_element_bytes` on `openstreetmap_query_raw` withholds an object-valued `geometry` as it does an array-valued one: the GeoJSON object a derived element (`convert`, `make` with `geom()`) carries, a `Point`, `LineString`, `Polygon`, or `GeometryCollection`, is listed under `withheld_keys` and `withheldElements` with the bytes that return it whole, and its `item_count` is the number of coordinate positions (1 for a `Point`, a `LineString`'s vertices, the sum over a `Polygon`'s rings and a `GeometryCollection`'s members). The notice and the descriptions name `members`, `nodes`, and `geometry` without calling them arrays. Supersedes the whole-array withholding of the 2026-09-09 and 2026-11-22 `max_element_bytes` rows | A derived element returned whole at any size with no `withheld_keys`, so a caller that set a bound got neither the bound nor a signal (#142). Counting positions makes `convert item ::id=id(),::geom=geom();` over way 25926124 report the same 678 as that way's `geometry` array under `out geom`; its 17,522 B object re-calls whole at `max_element_bytes` 17563. |
| 2026-11-23 | An `errors[]` entry whose outcome the request alone decides declares `severity: 'notice'`, so its `Error in tool:<name>` record, and the opt-in failure-payload record under `LOG_TOOL_FAILURE_PAYLOADS`, log at level 30 and stay out of `error.log`; an entry decided by upstream availability, throttling, load, or endpoint configuration keeps the default, `error`. Twenty of the 53 entries are `notice`: `no_results`, `conflicting_query_mode`, `missing_query_mode`, `bounded_without_viewbox`, `invalid_viewbox`, `invalid_parameters`, and `request_too_long` on `openstreetmap_search_places`; `no_coverage` and `invalid_parameters` on `openstreetmap_reverse_geocode`; `invalid_id_format` and `invalid_parameters` on `openstreetmap_lookup_objects`; `invalid_tag` and `result_too_large` on `openstreetmap_query_nearby`; `invalid_scope`, `invalid_bbox`, `invalid_tag`, and `result_too_large` on `openstreetmap_query_bbox`; `query_error`, `result_too_large`, and `query_unsupported` on `openstreetmap_query_raw`. Responses are unchanged, and `mcp.errors.classified` gains `mcp.error.severity: "notice"` | An operator alerting on error-level records could not tell a mistyped bounding box or an open-water `no_coverage` answer from Overpass being down (#138). `result_too_large` is Overpass's per-query `[maxsize:]` or the server's 64 MiB read ceiling, fixed for a given query; `query_timeout` is wall-clock, which load moves, and `upstream_error` on the Overpass tools also carries dispatcher outages, so both stay `error`. The framework resolves the entry by `data.reason`, so a reason the service throws takes the level as one a handler raises with `ctx.fail` does. |
| 2026-11-23 | `language` accepts the POSIX and ICU spelling of a script and a region: right after the primary subtag, an optional `_` script of four letters in title case, then an optional `_` region of two uppercase letters or three digits, and `toNominatimLanguage` sends each with `-` in place of `_` (`en_US` → `en-US`, `zh_Hant_TW` → `zh-Hant-TW`, `es_419` → `es`). A lowercase `_` suffix goes as written, and an encoding or modifier suffix (`en_US.UTF-8`, `sr_RS@latin`) stays rejected, the message naming it. Amends the 2026-11-22 `language` row, whose rejection of `en_US` and `ja_RM` no longer holds (`ja_RM` now reads as `ja-RM`) | Nominatim falls back to the primary subtag only at a `-`, and OSM keys these names with one (`name:zh-Hant` on 637,835 objects, `name:zh_Hant` on 3, per taginfo), so `en_US` forwarded as written answered `東京タワー` where `en-US` answers `Tokyo Tower`. The value has one reading, so it is rewritten as `EN` and `es-419` are (#144). Live, `en_US` gives `Tokyo Tower` for `東京タワー` and `sr_Latn` gives `Beograd` for R2728438. Checking the subtags against the registry was rejected because the catalog had no headroom; the pattern grows 88 B per tool. `z.preprocess` was rejected because Zod advertises the stricter inner pattern. |
| 2026-11-23 | The convenience tools' generated queries print relations with `out bb tags;` and nodes and ways with `out center tags;` as before. A query searching relations names its union `.matched` and prints `(node.matched;way.matched;);out center tags;rel.matched;out bb tags;`, which gives the order and the node and way records one print gave; a query searching none sends its previous text byte for byte. The service reports a relation's `lat`/`lon` as the midpoint of its `bounds`: the mean of `minlat` and `maxlat`, and the mean of `minlon` and `maxlon`, which gains 180° when `minlon` is greater than `maxlon` and the mean is at or below 0 and loses 180° above, to 7 decimals; a way keeps the `center` Overpass prints. The center-only fallback measures `distance_meters` to those points. A relation printed without `bounds`, or a way without `center`, has no `lat`/`lon`. The name-hint raw routes keep `out center tags;`. Supersedes the 2026-05-23 `out center tags` row | Overpass wraps a relation's bounds across the antimeridian whenever its members span 180° of longitude or more, crossing or not, and `out center` takes the plain mean of the wrapped longitudes, 180° off: Taveuni (R3237101) came back at longitude 0.0305418 for -179.9694582, the United States (R148838) at 40.0287143 for -139.9712857, and a caller feeding the point to a map or `openstreetmap_reverse_geocode` landed in the South Atlantic (#139). The fallback measured Taveuni from (-16.85, 179.97) at 16,268 km, where the midpoint gives 6.4 km. The formula is Overpass's own `Bbox_Double::center_lon`, and rounding to 7 decimals reproduced its printed centers exactly on 12 real elements; an unwrapped relation point equals the old `out center` value, or differs by 1e-7° on a rounding tie. A way's bounds never wrap (`make_way_geom` takes a plain minimum and maximum), so its `out center` is already the midpoint. A box costs about 60 B a record more than a center: printing every way's box grew a 19,204-way, 114-relation building survey 19% (6,039,645 → 7,198,725 B on overpass-api.de), enough to push surveys near the 64 MiB read ceiling to `result_too_large`. The split costs 60 B per relation: 6,045,079 → 6,051,919 B (+0.11%) on the same survey (NextGIS), with every node and way record byte-identical and the order unchanged. |
| 2026-11-22 | A notice that quotes caller text renders on `content[]` through a tool-declared `enrichmentTrailer.notice.render`, `renderNoticeMarkdown`, on `openstreetmap_query_nearby`, `openstreetmap_query_bbox`, and `openstreetmap_search_places`: each line is quoted on its own and escaped with `escapeMarkdownInline`, and a line that starts with `[out:json]` or `{"` renders as one code span. `openstreetmap_lookup_objects` and `openstreetmap_query_raw` keep the default rendering. Upstream text everywhere is escaped by the framework's `escapeMarkdownInline`, which replaces the hand-rolled escape set and the `(`/`)` serialized-string swap that the two 2026-09-09 escaping rows described | The framework leaves a notice's Markdown to its author, and the tag validator admits everything but `" \ [ ] ; ( )`, so a query such as `*a*`, `<b>`, or a line break then `#` rendered as emphasis, HTML, or a heading inside the quote (#128). Escaping at the render keeps `structuredContent.notice` as composed, and the code span keeps a hand-back call copyable with no backslash. The two other tools' notices quote only canonical refs and numbers. Accepted residual: a NUL in a tag value does not read back, since CommonMark replaces it with U+FFFD. |
| 2026-11-22 | `max_element_bytes` on `openstreetmap_query_raw` has no default: omitted, every element arrives whole; set, it withholds whole arrays as before (an object-valued `geometry` too since 2026-11-23), and `withheldNotice` opens with the `max_element_bytes` that returns the whole page. Supersedes the default of 20000 in the 2026-09-09 `max_element_bytes` row; that row's whole-array withholding stands | `limit` and the query's own `out` verbosity already size the response, and a default below them withheld the geometry and members the query printed on purpose, at one extra call per withheld element (#131). Live, `rel(6818762)` with `out geom` is 59,674 B whole and lost its 11 `members` under 20000. The whole-page value in `withheldNotice` replaces one recipe per element with one call. |
| 2026-11-22 | `addresstype` is passed through exactly as Nominatim sends it on `openstreetmap_search_places`, `openstreetmap_reverse_geocode`, and `openstreetmap_lookup_objects`, absent when the record carries none, and rendered as `**Address type:** <value>` after the category line; it is never copied from `type` | It is the only field that tells a state, its counties, and a same-name city apart: a search for `Washington` in `us` returns R165479 as `state`, R1837751 as `county`, and R5396194 as `city` (#132). `extratags` `admin_level` was rejected because its meaning varies by country. |
| 2026-11-22 | The `countrycodes`, `layer`, and `exclude_place_ids` patterns carry a Zod `error` message that names the accepted form; the advertised `inputSchema` is unchanged | Zod's default message printed the pattern source, 326 characters of per-letter classes for `layer`, which names no layer (#133). The message reaches the caller as the `invalid_arguments` hint and stays out of the schema, where the pattern alone is what a generator reads, so the catalog grows by 0 B. |
| 2026-11-22 | `language` is one shared validator on the three Nominatim tools: `*` or a tag per comma-separated part, with an optional `;q=` weight; a list holding one unreadable part is rejected even beside a readable one. An uppercase primary subtag, a lowercase script (`sr-latn`), or a digit-bearing subtag (`es-419`) is accepted and rewritten before sending, by `toNominatimLanguage`; a `-` subtag that is empty or holds a `_` (`en-`, `en-US_x`) is accepted and sent as given | Nominatim drops a part it cannot read and answers HTTP 200 in the local language, so `English` or `!!` lost the preference with no signal (#134). The dropped part changes the answer whenever the object lacks a name in the part before it (`fr,zh` gives 牛汤馆, `fr,Chinese` gives Woo Tang on N14134948202). Rewriting rather than rejecting `EN` and `es-419` follows Nominatim's own grammar: a part carrying a digit is dropped whole, and its `name:<tag>` lookup is case-sensitive (live, `EN` now gives `Tokyo Tower` and `es-419` gives `Torre de Tokio` for `東京タワー`). OSM keys spell a script in title case (`name:sr-Latn`), so `sr-latn` fell back to `sr` and returned `Београд` where `sr-Latn` returns `Beograd`. Only the ISO 15924 codes of the IANA language subtag registry are title-cased, since OSM also keys names by four letters that are no script: `name:roa-tara` is lowercase, and `roa-Tara` returns `Paris` for R7444 where `roa-tara` returns `Parigge`. `en-` stays accepted because Nominatim answers it from the part before the first `-`: it returned `Tokyo Tower` before this validator existed. The same fallback answers `en-US_x` and `zh-Hant_`, so a `-` subtag takes `_` as well, while a `_` suffix before the first `-` has no fallback and stays lowercase letters (`en_US` and `ja_RM` select nothing; both accepted since 2026-11-23). |
| 2026-11-22 | `effectiveArea` for a `within` ref that resolved to no Overpass area reads `<ref> → no Overpass area`, and the unresolved-boundary notice names the endpoint's area data as a cause and puts its existence query alone on a line. Supersedes the 2026-11-05 row's clause that an unresolved ref reads as before | The field is the boundary scope as resolved, and an area id computed from the relation offset, or "closed way" for a possibly open way, read as a completed mapping and contradicted the notice on the same page (#135). A regional extract or an area database older than the boundary fails the same way, so the notice says so, dated by `areasTimestamp` when present. The query on its own line lets `content[]` print it as one copyable code span. |
| 2026-11-22 | An exact `name` or `name:*` match that matched nothing adds a name-search hint to the `notice` of `openstreetmap_query_nearby` and `openstreetmap_query_bbox`: an `openstreetmap_search_places` argument object and an `openstreetmap_query_raw` query over the same scope, each on its own line. A `within` boundary (the raw query alone until 2026-11-23, by index-block count since), a zero-width or zero-height box, and a box crossing the antimeridian get the raw query alone, a crossing box as one box per side of the antimeridian in a union; a box of one square degree or more gets the search arguments alone, and a crossing box with a side that large gets no hint. The first exact name entry wins, and a key or value carrying a line break draws no hint | OSM names carry branch suffixes and their own casing, so `name=Dick's Drive-In` misses `Dick's Drive-In - Queen Anne` and an empty page read as a place that is not mapped (#136). Nominatim's viewbox needs west < east and south < north. Overpass reads a box before the tag filter only when its height times its width is under one square degree (`Bbox_Constraint::delivers_data` in its source); at or over that the name regex runs over the whole database first and the query runs out its timeout. A box whose west is greater than its east measures nearly 360° wide by that test, so the single-box form timed out, and the two-box union for `(-17.2,179.5,-16.5,-179.5)` returned 25 matches on both sides. A box of one square degree or more is still a valid viewbox, so it gets the search arguments alone: the raw query timed out for a 2 km radius at the South Pole (0.036° × 360°) and for a strip 0.01° × 135°, and ran in 1.6 s for the same strip 90° wide. |
| 2026-11-22 | The `openstreetmap_reverse_geocode` `no_coverage` hint is built from the zoom and layer the call sent and names only zoom 18, plus the omitted `address` layer when the call left it out | Nominatim's reverse search at a lower zoom considers a subset of what a higher zoom considers with the same layers, so the old advice to try a lower zoom could not recover a miss (#137). Without the address layer there is no containing-area or country fallback, so a miss says nothing about open water. |
| 2026-11-22 | The exhausted-walk `notice` on `openstreetmap_search_places` states that no matches remain once the excluded IDs are dropped, and gives the stop-paging advice conditionally on the IDs having come from this query's earlier pages | `exclude_place_ids` is a general drop list, so the server cannot tell a finished walk from a query that matched nothing but the excluded IDs, and the earlier wording called such a query correct. A finished walk still gets the word that the query needs no rewrite. |
| 2026-11-22 | A `no_results` miss on a structured `openstreetmap_search_places` call with no narrowing filter carries a throw-site hint naming the most specific structured field sent, and the declared `recovery` serves free-form misses only | The declared hint tells a caller to retry as "name, city" or switch to the structured fields, which a structured call has already done. Fields are read off the request, so a blank field is never named; a lone field has nothing to drop, since dropping it leaves no search mode. |
| 2026-11-22 | `effectiveQuery` and the `No places found for "<…>"` message on `openstreetmap_search_places` name only what the request carried: a blank `query` beside structured fields and a whitespace-only structured field are not echoed | They are never sent to Nominatim, so `{ "query": "  ", "city": "Springfield" }` echoed `"  "` as though it were the search. A non-blank free-form query is still echoed exactly as sent. |
| 2026-11-22 | `escapeMarkdownValue` escapes an array one item at a time and reassembles it (`\[`, the items joined by `,`, `\]`), a number, boolean, or null item as its JSON token. A CommonMark parse reads the result back as the array's JSON; it is the text escaping the serialized array whole yields, except that a `<` the framework would escape for an `@…>` in a later item stays as written. Superseded by the 2026-11-23 `escapeMarkdownValue` row, which escapes each string and key on its own | The framework's `escapeMarkdownInline` holds working memory in proportion to the text one call is given, so escaping a large element's JSON whole is the cost to bound. Item by item the reply is byte-identical. The framework's email-autolink rule looks ahead through the rest of the text it is given, which item-by-item escaping cuts at the item; an autolink cannot span two items, since an address holds neither the quote nor the comma between them. |
| 2026-11-22 | The `openstreetmap_query_raw` empty-page `notice` reads as an answer, not a syntax fault: nothing in the endpoint's data matches, which is the full answer for an id lookup | The query parsed, since a syntax fault fails as `query_error`, and it may carry no bbox or around filter, so the old advice to verify syntax and bounds was wrong for the existence check the `openstreetmap_query_bbox` and `openstreetmap_lookup_objects` notices hand out. |
| 2026-11-11 | A query that reads data an Overpass instance was built without — attic data for `[date:]`, `[diff:]`, or `[adiff:]`, metadata for `out meta` — is recognized from the OSM3S remark (`no museum files available on this instance`, `no meta files available on this instance`; `missingDataOf()`), ahead of the instance signature, as an `unsupported` endpoint fault: it fails over, stays in the call's own map, and starts no cross-call cooldown, and the success path adds no note. When every endpoint lacks the data the call ends on `query_unsupported` on `openstreetmap_query_raw` only (`ServiceUnavailable`, `retryable: false`), its message `No configured Overpass endpoint holds the data this query reads — <origin>: no attic data.` Any other failed call keeps its reason and its message gains `Endpoints without the data this query reads — <origin>: no attic data.`; an `endpoints_unavailable` summary names the missing data where it said `instance fault` | An instance without attic data answers `[date:]` with a remark naming museum files, which carries the instance signature in its `open64:` line, so it read as an instance fault: a caller was told to retry in a minute a query that fails the same way until the endpoint changes, and the remark named no endpoint (#123). The host serves current-data queries, so it earns no cooldown. A failed call with another reason keeps it because a host that shed load or throttled may hold the data, so a retry can reach it. |
| 2026-11-11 | Every Nominatim call has one 50 s budget, counted from before it joins the request line and covering the slot wait, every attempt, and every backoff; the 30 s attempt window and the transient-retry rules are unchanged. Expiry ends the call as `upstream_error` (`Nominatim did not answer within the 50000ms budget for this call.`); a caller's cancellation outranks it, and a Retry-After that outlasts what is left fails at once with its status. Supersedes the 2026-11-05 row's "a timeout still costs four 30 s attempts before the tool sees it" | Four 30 s attempts plus backoff ran about 128 s against a hung instance, past the 60 s request timeout MCP SDK clients default to, so the caller never saw this server's error (#121). 50 s leaves one full attempt window and a shortened second, and a fast transient ladder of four 503s fits whole. The framework's own `retry_deadline_exceeded` carries a reason no Nominatim tool declares, so it is restated as `upstream_error`, the reason every Nominatim tool declares for a request Nominatim never answered. |
| 2026-11-11 | `osm_ids` and `within` take one OSM ref grammar, parsed by `parseOsmRef` into a canonical ref: N/W/R plus digits in either case; `node/`, `way/`, or `relation/` plus digits (type word in any casing, optional leading `/`); and that path on `https://`, `http://`, or no scheme at `www.openstreetmap.org`, `openstreetmap.org`, or `osm.org`, with any `/`, `?`, or `#` tail. The `osm_ids` item pattern is advertised through `.meta` and enforced in the handler, so a malformed entry still fails the whole call as `invalid_id_format` with a message naming the forms; `within` is enforced in Zod, way and relation forms only, and `within: ""` beside the four corners reads as absent. Ids above 9223372036854775807 are refused before any request (`invalid_id_format` on lookup, `invalid_scope` on `within`). `not_found`, `deferred_ids`, and `effectiveArea` report the canonical ref | Callers hold refs as website URLs and paths (`node/240109189`), not only as the letter-plus-id the tools return, and each such ref failed the call; an id past 2^63 − 1 reached Nominatim, which answers HTTP 500 (#126). The host is pinned to the three openstreetmap.org names because other sites running the OSM website software keep their own id spaces; short links (`/go/…`), `/?node=` and `/browse/` URLs, and API URLs stay rejected. Letter casing is spelled as character classes because a JSON-Schema `pattern` carries no flags and Zod drops a RegExp's, so an `i` would validate here and vanish from the advertised schema. The pattern is advertised on `osm_ids` items rather than enforced by Zod so a malformed entry keeps `invalid_id_format` and its reason, which a schema rejection can only echo as the pattern. `within: ""` is a form client's untouched field. |
| 2026-11-11 | The `limit` schemas on `openstreetmap_search_places`, `openstreetmap_query_nearby`, `openstreetmap_query_bbox`, and `openstreetmap_query_raw` set no `.max()`, and `LIMIT_SCHEMA_MAX` is gone; a value above a tool's per-call cap is served at the cap with `limitNotice`, `.int()` and `.min(1)` stay. Supersedes the `limit` `.max(10_000)` guard in the 2026-10-14 row on over-cap output sizes; that row's clamp, `limitNotice`, `osm_ids` `.max(500)`, and `max_element_bytes` rulings stand | The guard refused the call the clamp exists to answer: `limit: 20000` failed validation though the cap had a reading and every continuation was in place, and the schema advertised a ceiling far above the one served. |
| 2026-11-11 | `openstreetmap_query_nearby` and `openstreetmap_query_bbox` add a spelling hint to `notice` when a primary feature key or its value, as sent and after trimming, carries an uppercase letter or whitespace — in the primary tag, the `amenity` shortcut, or a filter. It names the respelled chain in `effectiveTag` form (`OpenStreetMap writes primary feature keys and their values in lowercase with underscores, and tags match exactly; retry with amenity=fast_food.`); respelling lowercases and turns whitespace runs into `_`, hyphens stay. Only the 28 keys of the OSM wiki's Map features page qualify (`PRIMARY_FEATURE_KEYS`). The stray-amenity lookup runs on the respelled primary, so `amenity: "Museum"` gets one hint naming `tourism=museum`. Notice composition is unchanged from the 2026-10-14 stray-amenity row, which this extends; the query, `elements`, `totalFound`, and `effectiveTag` stay as sent | `amenity=Hospital` and `amenity=Fast Food` match nothing and said nothing, so an empty page read as an area without hospitals (#124). An allowlist, not a denylist, because free-text keys are case-sensitive: `brand=starbucks` matched 0 features and `brand=Starbucks` 8 within 800 m of downtown Seattle (2026-11-11), so a hint that lowercased every key would send a correct query to zero. A silent rewrite was rejected, as it was for strays (#84): `effectiveTag` would disagree with the input. |
| 2026-11-11 | `openstreetmap_query_nearby` and `openstreetmap_query_bbox` take `tag_keys` (up to 50 strings, no minimum; `[]` or all-blank reads as omitted), which cuts each returned feature's `tags` to the listed keys: trimmed, exact and case-sensitive, no wildcards, deduplicated, in the listed order, a key a feature lacks left out. Projection is the last step on the page, so the query, cache key, ranking, paging, `distance_meters`, and every enrichment field read the full tag set; `effectiveTagKeys` is present only when projecting | A boundary relation can carry hundreds of tags and a survey that needed two paid for all: a downtown Seattle containment call (`boundary=administrative`, 50 m) returned 38,315 bytes of result against 1,940 with `["admin_level", "wikidata"]` (2026-11-11) (#125). Cutting after the cache keeps one cached match set serving every projection. `effectiveTagKeys` keeps a missing tag from being read as missing from OpenStreetMap. |
| 2026-11-11 | `openstreetmap_query_bbox` takes `sort_by: { key, order }` (`order` `desc` by default, closed object), which ranks the full cached match set by one tag's numeric value before `offset` and `limit`. A value ranks when its trimmed text is a plain decimal (`^-?\d+(\.\d+)?$`); units, commas, ranges, lists, and approximations, and features lacking the tag, follow the ranked ones in default order under both orders, counted in `unrankedCount`, present whenever a sort applies. A blank key means no sort. Without `sort_by` the order is unchanged and now stated on `elements`: nodes, then ways, then relations, each by ascending OSM id. Amends the Design Decisions paragraph "Overpass returns element order, not proximity order": the default order stands, ranking is opt-in | A first page is the lowest ids, so "the highest peaks in this park" returned whichever peaks were mapped first (#127). Overpass can sort by nothing but type and id, so the ranking happens here. Units are not converted because OSM's default unit differs by key and a comma or dot can be a decimal or a thousands separator. Live (2026-11-11), Mount Rainier (`within: "R1399219"`, `natural=peak`, an `ele` filter, `sort_by: { key: "ele" }`, `limit: 5`): Columbia Crest 4392, Point Success 4302, Liberty Cap 4297, Gibraltar Rock 3863, Tahoma Cleaver 3533, of 158. |
| 2026-11-11 | `extractOverpassError` decodes the five XML entities and numeric character references in each Overpass `Error:` line, in one pass before the length cut. A `within` id of 0, in any accepted form, fails as `invalid_scope` before any request, and a `within` id travels as its decimal digits from the ref to the QL and `effectiveArea`, with the relation area offset added as a bigint. `parseOsmRef` still accepts id 0, so `openstreetmap_lookup_objects` sends it to Nominatim | Overpass escapes quotes in its XHTML error page, so a remark reached the caller as `the attribute &quot;ref&quot;` (#129). Overpass refuses `rel(0)` with HTTP 400, which surfaced as a -32602 with no reason. Nominatim's `not_found` for id 0 is a correct answer, so lookup keeps it. A JavaScript number rounds ids past 2^53, so `R9223372036854775807`, the largest id the range check admits, queried `rel(9223372036854776000)`. |
| 2026-11-05 | A Nominatim request that got no answer — the runtime's fetch rejected (connection refused, host not found) or the 30 s exchange deadline fired before the headers or mid-body — fails `openstreetmap_search_places`, `openstreetmap_reverse_geocode`, and `openstreetmap_lookup_objects` as the declared `upstream_error` (`retryable: true`, the contract's recovery hint), keyed on the framework's `errorSource` (`FetchNetworkErrorWrapper`, `FetchTimeout`) in one `isNetworkOrTimeoutFailure` predicate beside `extractNominatimError`. Caller cancellations keep their own shape. The three `upstream_error` entries drop `thrownBy: 'service'`, since each handler now throws the reason itself | The catches remapped only errors carrying an HTTP `status`, so with `OSM_NOMINATIM_BASE_URL` on a closed port a call failed as the framework's bare `ServiceUnavailable` after four attempts, with no reason and no recovery, outside every declared entry, though `upstream_error` and its "check whether the instance is up" hint describe it (#120). The key is `errorSource`, not the code, because a caller's own deadline arrives with the same `Timeout` code under `FetchSignalTimeout`, and that is the caller's to report. The retry ladder is unchanged: a timeout still costs four 30 s attempts before the tool sees it. |
| 2026-11-05 | `element_types` defaults to `["node", "way", "relation"]` on `openstreetmap_query_nearby` and `openstreetmap_query_bbox`, and both descriptions say to pass `["node", "way"]` to leave relations out, which builds the 0.7.0 bbox query unchanged; the nearby query keeps the containment arm, since ways are still searched | Large parks, lakes, and reserves are often multipolygon relations, so a call that left `element_types` out never matched them and nothing said so: a `leisure=park` survey 500 m around a point inside Discovery Park (R4874562) listed the park ways around it and not the park itself (#114). Probing for relation matches with a count sentinel and naming them in a notice was rejected: both pay the relation selection, and the sentinel turns every relevant match into a second request against a one-query-in-flight endpoint. |
| 2026-11-05 | `openstreetmap_query_nearby`'s around query opens with `is_in(lat,lon)->.inside;` before its union, and the union gains `way(pivot.inside)` and `relation(pivot.inside)` lines carrying the tag chain, one per searched way or relation type; a nodes-only query sends no arm. An endpoint that refuses the area lookup gets the same query without the arm once, in the same line slot and budget, with only the refusing hosts released from the fault record; the result carries `containmentUnchecked` and a `notice` sentence. `areasTimestamp` reports the area data when the arm ran | `around` matches an outline inside the radius, so an area containing the point with its edges farther out never matched, though `distance_meters` puts it 0 m away: a point inside Discovery Park at 100 m and Seattle's administrative boundaries at 10 m both returned nothing (#113). Inside the union, `is_in` would add every area and closed way covering the point whatever its tags, since a union collects redirected sub-statement results too, so it runs first. The lookup needs an area dispatcher an endpoint may lack or find busy, and 0.7.0 never asked one, so a refusal from it — a turned-off 504, or a busy 504 or a 429 naming its `_areas` file — re-runs without the arm rather than failing a call 0.7.0 answered, even with one endpoint configured. A fresh fault record would send the re-run back to hosts that throttled or refused the call itself; the whole inherited record would leave a single endpoint nothing to submit to. |
| 2026-11-05 | `nextExcludeIds` on `openstreetmap_search_places` rides every page that returned results, full or short. `truncated`, `shown`, `cap`, and the cap notice keep the `limit + 1` probe meaning, and the exhausted page and the empty first page are unchanged. Supersedes the full-page gate in the 2026-09-09 truncation entry | Nominatim stops at its own relevance cutoff, which can fall well short of `limit`, and its docs say excluding a page's results returns "other, less accurate, matches (if possible)". Live, `q=pharmacy` at `limit: 40` answers 10 rows, and excluding them answers 40 more, so a short page with no token read as the complete result (#115). The walk already ends on an empty page with its exhaustion notice, so offering the token on what turns out to be the last page costs one call that answers zero rows. |
| 2026-11-05 | A `no_results` miss on `openstreetmap_search_places` with a narrowing filter sent keeps the reason, appends the filters to the message (`countrycodes`, `layer`, `featureType`, bounded `viewbox`, in that order, values raw), and carries a throw-site hint to relax or drop them before changing the query. An unfiltered miss keeps the contract's message and hint | The miss blamed the query text and its hint said to rewrite it, so a caller rewrote a correct query and kept the filter that emptied it: `countrycodes: "uk"` (the code is `gb`) read as London not existing (#116). The list is read off the request the handler built, so a filter appears exactly when it was forwarded: a viewbox without `bounded` only re-ranks, and a blank `countrycodes` or `layer` is never sent. The reason stays `no_results` because the outcome is the same miss; only its likely cause and next step differ. Re-querying without the filters to prove which one emptied the result was rejected: it spends a second request against Nominatim's one-per-second policy. |
| 2026-11-05 | An HTTP 414 from Nominatim fails `openstreetmap_search_places` with a declared `request_too_long` (`InvalidParams`, `retryable: false`) whose message names the `exclude_place_ids` count and whose hint says to narrow the query and start it over without `exclude_place_ids`, since a narrower query resending the accumulated list is refused the same way. No fixed pre-request cap | The request URL grows by one ref per excluded result, and the public instance answers a 700-ref walk with HTTP 414 (`Error: URI Too Long`). The bare status remap filed it under `upstream_error`, retryable, with a hint to check `OSM_NOMINATIM_BASE_URL`, though the identical request fails identically and the base URL is fine (#119). The service already sends it once (a 414 maps to `InvalidRequest`, which `isTransientNominatimError` does not retry), so only the tool remap changes. A pre-request cap was rejected because the ceiling belongs to the configured instance, and a private one may accept more. #115's token on short pages lets a walk run longer, so it reaches this ceiling more often. |
| 2026-11-05 | A `within` query prints the boundary's `name`, `boundary`, and `admin_level` tags with `.a convert scope …;out;` after its sentinel, and `effectiveArea` names the boundary from them: `R1453306 Yellowstone National Park (boundary=protected_area) → Overpass area 3601453306 (relation 1453306)`. Empty values are dropped, so an untagged boundary reads exactly as before, `(relation N)` suffix included; a ref that resolved to no area reads `<ref> → no Overpass area` (2026-11-22 row) | A mistyped id or the wrong geocoding row resolves as readily as the intended boundary, and an id-only echo hid which one a survey covered (#117). One print in the request already made: verified live on Overpass 0.7.62.11, a relation-derived area carries its relation's tags, a way-derived one the way's own, and an empty area set prints nothing. A preliminary `openstreetmap_lookup_objects` call was rejected: it spends a Nominatim request, and Nominatim indexes neither every boundary relation nor every closed way `within` accepts. `type: "scope"` collides with neither a feature nor the `count` sentinel; `readAreaScope` removes it, and `normalizeElements` drops it beside `area` and `count`. |
| 2026-11-05 | `attempts()` logs one warning for each failed submission that another follows, in its own round of attempts or a follow-on's, naming the entry and why it failed; the failure a call ends on is left to the call's error | A keyed provider listed first whose credential lapsed failed every call over to the public instances, visible only as `servingEndpoint` (#118). The walk logged nothing about the failure, and `withRetry` logs a backoff at debug, below the default `MCP_LOG_LEVEL=info`, with no endpoint; the request-duration histogram records no status for a connection failure and 200 for a throttle page, and only when telemetry is on. The record is held on the call's `CallRecord`, which every round of attempts shares, until the next submission goes out, so one emission point covers the walk, the backoff, and the first submission of `dispatch`'s follow-ons (the center-only fallback and the re-run without the containment arm, each a new round), and a failure no submission follows (a spent budget, a cancel in the backoff, no entry left, a re-run refused in turn) is never logged as one moved past. It reaches the client as the retry line already does, so it carries the label and server-authored fields only. |
| 2026-10-14 | When `openstreetmap_query_nearby`'s geometry response passes the 64 MiB read ceiling (`OverpassResponseTooLarge`), the service re-runs the same match with its records print alone (`out center tags;`; relations `out bb tags;` since 2026-11-23), once, in the same line slot and budget, ranks it by center, and appends a `notice` sentence saying so. The out-of-memory remark gets no fallback. The result is cached under the center-only query's key; the around query's key holds a `{ centerOnly: true }` pointer | #103's geometry prints and #107's ceiling together rejected surveys 0.6.0 served: `highway` ways within 7.5 km of downtown Seattle read 68,957,679 B (5 km: 37,373,604 B, served), crossing near 7 km, `building` near 6 km. Live after the fix, the 7.5 km survey reads 64 MiB of geometry in 10.7 s, then the center-only query in 4.2 s: 14.9 s, 304 MB peak RSS, 108,741 features. That is past the 100,000-element cache ceiling, so caching the result under the around query's key would leave every repeat re-reading the oversized geometry; the pointer sends a repeat straight to the center-only query (4.1 s live). Center distances, disclosed, beat failing a call 0.6.0 answered; the memory remark is the match itself, which the fallback repeats. |
| 2026-10-14 | An over-cap output size is served up to the cap instead of rejected: `limit` above 500 on the three Overpass tools and above 40 on `openstreetmap_search_places` is clamped, with a `limitNotice` enrichment field; `osm_ids` past 50 unique IDs looks up the first 50 and returns the rest as `deferred_ids`. Schema ceilings become absurd-input guards — `limit` `.max(10_000)`, `osm_ids` `.max(500)` entries — and `max_element_bytes` loses its `.max()`, keeping `.min(1_000)`. Supersedes the 2026-09-09 10000000 ceiling and the recipe-less over-ceiling branch of `withheldNotice`. `radius_meters`, `timeout_seconds`, `filters`, coordinates, and `zoom` stay rejected | A caller one ID or one row past a cap lost the whole call, though the part up to the cap has one reading; `limit: "600"` fared worse, refused as the wrong type because the framework's numeric-string repair was itself refused by `.max(500)`. Each continuation already existed: the Overpass tools fetch the whole match set and page it with `nextOffset`, search pages with `nextExcludeIds`, and every limit-derived value (slice, `truncated`, `nextOffset`, past-the-end retry offsets, the `limit + 1` probe, `cap`) reads the applied limit. `limitNotice` has its own key because `notice` is already written, last write wins, by the empty-page, past-the-end, truncation, and stray-amenity paths. Lookup composes into its one `notice`, deferral sentence first, because it has no competing writer; dedupe precedes the cap so duplicates spend no slot. 500 `osm_ids` lets a full Overpass page through in one call. The `max_element_bytes` ceiling bounded neither memory (the element is already parsed) nor the page; it only stranded elements over 10 MB with no recipe. Bounds on upstream work (`radius_meters`, `timeout_seconds`) and the `filters` AND chain stay rejected: a clamp would answer a different query with no continuation to the rest. |
| 2026-10-14 | `openstreetmap_lookup_objects` keeps `not_found` under its name and redefines it as IDs with no Nominatim record; a non-empty list writes a `notice` carrying an executable `openstreetmap_query_raw` existence check (`[out:json];(node(id:…);way(id:…);rel(id:…););out tags;`, `limit` = the list length). IDs are canonicalized (trimmed, prefix uppercased, leading zeros stripped) and deduplicated in first-seen order before the lookup. `openstreetmap_query_bbox`'s unresolved-boundary notice sends its existence check to the same query shape | Nominatim indexes places and addresses, not every object, so live street lamps and unnamed building parts sat in `not_found` beside IDs that do not exist, and the old description ("returned no result") read as deletion. A rename would break the output contract for a fault the description, label, and a next step fix. Running the Overpass check from the lookup was rejected: it would spend an Overpass slot on every miss whether or not the caller needs the answer. `out tags;` returns untagged objects too, as type and id, and shows why Nominatim skipped a tagged one; `limit` must be stated because `openstreetmap_query_raw` defaults to 20. The bbox notice pointed at the lookup for exactly the objects Nominatim skips (unclosed ways, relations without boundary tags). Before canonicalization a repeated ID was listed twice and a leading-zero ID was listed though its record came back, since the found set keys on Nominatim's zero-free `osm_id`. |
| 2026-10-14 | `OverpassService` reads a successful body through its stream up to 64 MiB (`OVERPASS_RESPONSE_MAX_BYTES`): a larger `Content-Length` is refused unread, and a streamed body is cancelled at the chunk that passes it. Either is `result_too_large`, not retried and not failed over; the three tools' `when` names the ceiling beside the memory remark. No env var | `response.text()` buffered whatever Overpass sent, and parsing holds about ten times the body: a 54 MB `openstreetmap_query_nearby` response with #103's geometry prints peaked at 510 MB RSS, and a raw extract can run to hundreds of MB, enough for one call to exhaust a shared process. 64 MiB covers the 54 MB case. `[maxsize:N]` (#106) bounds Overpass's query memory, not its output. Bounds the parse peak the 2026-08-02 cache ceiling left open. Decoding once from a doubling buffer, rather than chunk by chunk, keeps split characters whole; on a 50 MB loopback body in Bun (medians of five) it reads in 86 ms against `response.text()`'s 60 ms and peaks, with `JSON.parse`, at 257 MB RSS against 243 MB, while per-chunk decoding peaked about 110 MB above `response.text()`. A real Overpass body that size spends seconds in transfer. A ceiling hit is the query's, not the endpoint's: another endpoint returns the same body. |
| 2026-10-14 | `OSM_OVERPASS_MAX_CONCURRENCY` defaults to 1, so an unconfigured server keeps one Overpass query in flight across every endpoint, failover included; a higher cap and `\|N` stay, documented for instances whose operator allows parallel queries. The three Overpass tools' `rate_limited` hint says to wait at least 30 seconds and carries a 429's `status` and `retryAfter`; this supersedes the 2-slot figure in the 2026-07-29 entries | The FOSSGIS usage rules allow one query per user — no parallel runs, no spreading load across servers — on pain of an IP ban, and ask a throttled client to wait at least 30 s; the `/api/status` slot count the default was matched to is the dispatcher's per-IP ceiling, not that rule. The old hint pointed at that slot count and at a mirror for concurrency. A 429 whose `Retry-After` outlasts `withRetry`'s 30 s ceiling fails the call at once, and the tools dropped its window, so the hint could not defer to it |
| 2026-10-14 | Every convenience query declares `[maxsize:268435456]` (256 MiB) after `[timeout:N]`, and `openstreetmap_query_raw` prepends it to the query when the query has none. The presence check matches the `[maxsize:` key alone, never the value. No env var | The OSM3S dispatcher reserves each query's declared maxsize and timeout and admits a query only while each fits in half the unclaimed budget, rejecting it as a busy 504 after 15 s; omitted, maxsize is 536870912. In six alternating pairs against overpass-api.de a 400 m cafe query was refused four times at the default and admitted six of six at 32 or 256 MiB, in about 1 s (#106). Overpass charges the sets a query holds, not its prints: a 50 km `highway` survey (861k elements) needs 170–192 MiB and the Seattle `building` boundary query 52–64 MiB, while #103's geometry prints fit in 1 MiB. 32 MiB fails the boundary query; 384 MiB needs ≥768 MiB unclaimed, the state in which the default is refused. Overpass reads the value as free tokens (base-0 `strtoll`, a `ki`/`Mi`/`Gi`/`k`/`M`/`G` suffix with or without a space) and applies the last maxsize it parses, so a check on the value's shape could miss a spelling and override the caller's. The check still misses a comment inside the brackets, which Overpass reads as whitespace, so the raw default goes at the head of the query, where any caller directive comes later and wins. The value describes these tools' query shapes, not a deployment; `query_raw` with an explicit `[maxsize:N]` serves larger needs. An out-of-memory remark still ends on `result_too_large`; the raw recovery stops telling a caller to add a maxsize below the old default. |
| 2026-10-14 | An Overpass HTTP 504 or 408 whose extracted `Error:` line carries the OSM3S instance signature (`dispatcher`, `too busy`, `open64:`) is `overpass_unavailable` with `ServiceUnavailable` on all three tools, keeping `data.status`, and a call-scoped `instance` endpoint fault (`HTTP 504 (busy)`) in the service: one submission per host, the next untried entry at once, no cross-call cooldown. The signature moved to `overpass-error.ts`, one copy for the service and the tools. The status remap now goes through `ctx.fail` with the status fields as data, reversing the 2026-07-29 manual construction | OSM3S sends a 504 only when its dispatcher could not admit the query (after about 15 s of queueing) or is turned off; a query outrunning its own `[timeout:N]` answers HTTP 200. Every 504 was told to shrink the query and re-asked four times, so a busy host absorbed four admissions and the caller a wrong hint (#104). The same text on a 200 was already an instance fault, so one signature had been treated two ways by status line. Matching the extracted line rather than the body keeps a proxy's gateway page (no `Error:` line) on `overpass_gateway_timeout`, still retried, and a bare `timeout` match was rejected because it would catch a query-runtime timeout. With the busy 504 on `overpass_unavailable`, each reason's declared code equals the code its statuses carry, so `ctx.fail` no longer collapses anything; data keeps `status`. |
| 2026-10-14 | `openstreetmap_query_nearby` measures `distance_meters` to each feature's nearest point — 0 inside an area, never 0 for a route — from geometry its own request prints after the records print (`out center tags`; relations `out bb tags` since 2026-11-23): matched ways, and each matched relation's member ways, clipped to a box holding the circle, and area elements clipped to the strip north of the point for ray parity. Relations print through their member ways (`foreach`, `way(r.r)(box)`), since Overpass clips a relation's own `out geom(box)` by vertex and drops a member segment crossing the box with both ends outside — on overpass-api.de that left Discovery Park's strip print all `null`. The service ranks the response before caching it, so no vertex reaches the output or the cache; `lat`/`lon` stay the bounding-box center | The center is the bounding-box midpoint, so a park containing the point ranked last at 1,112.8 m past an 800 m radius and the I 5 route relation 179 m away read 38.3 km (#103). Full `out geom` prints a relation whole whatever the radius (4.0 MB against 7.7 KB for 22 road routes within 5 km of Seattle); clipped to the circle's box it is 1.2 MB with identical nearest distances on all 62 features compared, and the shipped prints (`out ids geom`, relations through member ways) come to 0.40 MB. Way-heavy calls grow most: `landuse` within 50 km of Seattle reads 54 MB against 7.2 MB for the records alone. `out bb` is only a lower bound and misorders features; a second request doubles slot use against a one-query-in-flight endpoint; `is_in` reaches only the relations the area rules index (named multipolygons and boundaries, `admin_level` plus `name`, postal codes). Clipping keeps every segment that touches the box, so the nearest point and every ray crossing survive it. Nodes-only queries are unchanged, and a way or relation printed without geometry keeps no distance rather than falling back to its center. |
| 2026-10-14 | When the resolved primary tag is `amenity=<v>` and `<v>` is in a static map of same-value strays (`tourism`, `leisure`, `shop`, `historic`, `natural`), `openstreetmap_query_nearby` and `openstreetmap_query_bbox` add a retry hint naming `<key>=<v>` to `notice` on every page; the query and results never change | Over Barcelona, `amenity: "museum"` returned 0 features while `tag_key: "tourism", tag_value: "museum"` returned 92 (#84), and the empty page read as "no museums here". A silent rewrite returns features carrying a tag the caller did not ask for and leaves `effectiveTag` disagreeing with the input; a description sentence alone is skimmed past, and a hint on empty pages alone misses a partial page of strays that reads as complete. The map holds same-value strays only, each checked on taginfo; renamed values (`amenity=gym` → `leisure=fitness_centre`) stay out. `notice` is composed once per call because `ctx.enrich.notice()` keeps only its last write, and an unresolved `within` ref keeps its own notice, which points at the ref rather than the tag. |
| 2026-10-14 | `openstreetmap_query_nearby` and `openstreetmap_query_bbox` take an opt-in list-item match (`tag_value_match` on the primary tag, `match` on a filter entry) that the server compiles to `["key"~"(^\|;) *value *(;\|$)"]` with the value escaped; `amenity` takes no mode, and `effectiveTag` writes the match as `key∋value` | Exact equality misses semicolon-list values: over Seattle, `cuisine=pizza` on restaurants matched 96 features and the list-item form 115 (#83). Making list-item the default would change every existing call's results and run every value through the slower regex path, and pointing at `openstreetmap_query_raw` leaves the undercount silent on the tools built for these questions. The server owns the pattern, so this is not the caller-supplied regex or alternation #65 kept out of scope. `amenity` gets no switch because semicolon values are under 3,900 of its more than 35 million uses, and `tag_key: "amenity"` covers them. The metacharacter rejection runs unchanged before escaping, so no value can close the quoted string or the regex group. |
| 2026-10-03 | The server config is parsed in `setup()`, so an invalid server variable fails startup with the framework's configuration banner and exit code 1, on stdio and HTTP alike | Parsed on first use, an invalid Overpass variable left the server reporting ready, and every tool call — the Nominatim ones included, since one schema covers every variable — then failed with the config error (#97). An HTTP deployment with a typo looked healthy. |
| 2026-10-03 | An Overpass HTTP 501 is a `rejected` host fault, filed beside 401, 403, and 404: the call walks on to the next entry, never asks that host again, and a list every entry answers 501 ends on `endpoints_rejected` | The framework marks a 501 `retryable: false`, but the service filed only statuses below 500 as refusals, so a 501 ended the call on the first host with a listed mirror never asked, and the tools restated it as `overpass_unavailable`, `retryable: true`. A 501 is the host not implementing the request, on its own account: re-asking it gets the same answer, and another host may serve the query. |
| 2026-10-03 | An Overpass call the submission cap ends reports the last failure it retried — one no endpoint fault explains — rather than the last submission's | With four or more entries the walk spends the whole cap in the first attempt, so the cap could land on one entry's own refusal while the entries that shed load stayed eligible. That refusal speaks for one host and carries no reason the tools declare: a 404 reached callers as a bare `NotFound` with the captured body, a 429 as `rate_limited`, whose contract says every endpoint throttled. |
| 2026-10-03 | A failed Overpass cache write is logged as a warning through the writing caller, and the shared result still reaches every attached caller; it fails only when every caller left during the write | The write ran inside the shared submission's settle, so one storage rejection failed every caller already holding the result. A lone caller that left mid-write keeps failing, so a cancellation is never returned as a success. |
| 2026-10-03 | Upstream text the Overpass service quotes — a non-2xx body, the status line, `Retry-After`, a non-JSON 200's error lines or excerpt, a remark — has every configured endpoint's path, query, and userinfo replaced verbatim with `…` by one exported `endpointScrubber`, where the text is first read; a fragment stub cut off at the capture limit goes too | `endpointLabel` (#91) kept the key out of every name the server writes, but a keyed endpoint quoting its own request path still put it in the message, the error data, `content[]`, and every log record built from them (#94). Scrubbing where the text is read, rather than where the error leaves, covers `withRetry`'s retry line and the cause chain the `Error in tool:` record logs, which see the error long before the tool does. Verbatim matching is the settled scope: matching single path segments would rewrite ordinary words such as `api` and `interpreter` in every quoted remark, and guessing which segment holds a key is the path allowlist the #91 entry rejected. Failure paths only, so a successful response pays nothing; on a 20 MB non-JSON body the pass costs about what parsing and extraction already do. The framework's `fetchWithTimeout` keeping a path key (mcp-ts-core#626) is separate; the service owns its request. |
| 2026-10-03 | Overpass HTTP 408 takes the 504 path (`overpass_gateway_timeout`, `Timeout`) and 425 the 503 path (`overpass_unavailable`, `ServiceUnavailable` through `codeOverride`) on all three tools, through one shared `overpassStatusReason` | Both statuses sat below the tools' `status >= 500` remap, so a pinned endpoint answering either was asked four times and the call ended on a bare code with no reason, no hint, and the captured body on the wire (#95). A 408 is the endpoint's own clock running out on the request, as a 504 is; a 425 is the endpoint not taking the query yet, as a 503 is. The walk and retry already treated them as their counterparts — transient, never an endpoint fault — so only the code of 425 and the tool mapping change. |
| 2026-10-03 | A caller that cancels an Overpass call during the `withRetry` backoff ends as `RequestCancelled` (`OverpassAborted`), restated by the service from the signal's own reason | `withRetry` rejects a cancel mid-backoff with `signal.reason` itself — a bare `AbortError` naming neither the service nor the query — while a cancel in a slot wait or mid-request was already the service's `RequestCancelled`, so one cause surfaced under two shapes depending on when it landed (#96). Matched by identity against the call's signal reason, so a caller aborting with a `TimeoutError` of its own stays a cancellation rather than reading as the budget. |
| 2026-10-03 | Identical in-flight Overpass queries from one tenant share one submission, keyed by tenant plus the cache key and checked after the cache miss, before the line; it runs on its own `AbortController` under the budget its query text derives, each caller detaches alone, the last one out aborts it, and the result is cached once through a caller still attached | An identical query arriving while the first copy ran took its own slot, and a copy queued behind it never re-checked the cache — five copies at the default cap cost five submissions in three rounds (#89). A waiter's `ctx.signal` cannot drive the shared request, since one caller leaving would end it for the rest, and `ctx.state` rejects once its caller has aborted, so the initiator cannot be the one that caches. The last caller aborts with its own reason, so a lone caller's cancellation keeps the shape it always had. Errors reach every caller attached when they land and are never cached; tenant keying matches the cache it fronts. |
| 2026-10-03 | A connection-level Overpass fault, or silence through a full attempt window the budget did not clamp, is remembered per configured entry across calls: 30 s cooldown doubling per consecutive remembered fault up to 10 min, cleared by any HTTP response, one probe at a time after a lapse; a cooling entry counts as faulted inside a call, and a call that finds every entry cooling submits once to the one cooling longest. Throttles, 5xx, status refusals, and instance faults stay call-scoped, so the 2026-08-02 per-call set still holds for them | A dead mirror cost every call that reached it a full connect timeout or attempt window, since faults were forgotten between calls (#81). Reachability is host state; a throttle, a status refusal, or OSM3S's `duplicate_query` (three unexpired copies of the query text, from any client) describes the call. Full-window silence is included because on Linux the OS connect timeout (131 s) outlasts the 90 s window, so a blackhole never surfaces as a network error there. A clamped window is weak evidence and is not remembered. A fault arriving while the host already cools is the same outage and does not double the cooldown. Labels read the system code along the `cause` chain, so Node (code one level deeper) matches Bun, and a `ConnectionRefused` after 10 s or more, or Node's `UND_ERR_CONNECT_TIMEOUT`, reads `no connection within <elapsed>ms`. |
| 2026-10-03 | Each Overpass endpoint gets its own slots, capped at its `\|N` suffix or `OSM_OVERPASS_MAX_CONCURRENCY`, and the server-wide line admits the first entry's slots plus every later `\|N` entry's; this supersedes the slot-budget half of the 2026-07-30 "one slot budget rather than one per endpoint" entry, which still holds for unsuffixed lists | With one shared budget a listed mirror added failover but never capacity, and raising the cap raised it for every endpoint at once (#92). Making the suffix the opt-in keeps every existing list's load and data provenance: an unsuffixed later entry adds no admission, so it serves only as failover, as the README promised and the coverage and freshness caveats on mirrors require. `\|N` splits at the last `\|` and a URL's own `\|` is `%7C`, so a typo'd suffix fails startup instead of being POSTed as part of a path. A URL listed twice keeps its first entry rather than failing startup, which would break a list that parsed before; as two entries it was asked twice per call with no backoff between. |
| 2026-10-03 | An Overpass call joins the line once and keeps its place through every attempt, backoff, and failover; a move to an untried entry submits at once inside the attempt; every slot wait shares one 30 s allowance that sheds as the framework's `pacer_shed` | Each retry rejoined the back of the line after a backoff, even to an endpoint the call had never asked, so first arrivals finished last, and a caller that never reached a slot got no busy signal (#90). `withRetry` has no per-attempt delay override, so the walk to untried entries runs inside one attempt and the submission cap (`max(4, entries)`) moves into the predicate, with the exhaustion shape counted in submissions. A 5xx walks as a refusal does: one host shedding load says nothing about the next, a call still asks each host at most once before any backoff, and the rejected alternative, backing off before an untried host after a 5xx, delays a healthy later mirror by every backoff ahead of it (14 s for the fourth entry) and leaves every host past the fourth unasked. 30 s fits the shed and a short query inside the MCP TypeScript SDK's 60 s default request timeout; queue depth was rejected as the bound because Overpass runtimes vary too widely for it to predict a wait. |
| 2026-10-03 | The Overpass POST is sent with `redirect: 'manual'`, so a 3xx is a `rejected` host fault | Followed, a keyed provider's redirect to its docs page turned the POST into a GET whose HTML page was read as a throttle, and a 307 or 308 would re-post the query to whatever host `Location` names (#93). Bun 1.4 and Node's undici both hand back the 3xx itself under `manual`, which `httpErrorFromResponse` maps to the non-retried `InvalidRequest`, so the existing `rejected` fault and the `endpoints_rejected` composition apply unchanged. |
| 2026-10-03 | A call every configured endpoint refused by HTTP status ends on a declared `endpoints_rejected` (`ServiceUnavailable`, `retryable: false`), composed like `endpoints_unavailable`; this supersedes the 2026-09-21 clause that kept the status error | The kept status carried no reason or hint, named only the last refusal, and its code (`NotFound`, `Forbidden`, `Unauthorized`, `InvalidRequest`) filed an endpoint misconfiguration under the framework's `client` error category; one contract entry cannot declare four codes either (#87). Reusing `upstream_error` would collide with the JSON-remark reason, and `endpoints_unavailable` is retryable with throttle advice. #86's one submission per host and the mixed-fault composition are unchanged. The walk to untried entries (#90) is what asks every entry of a long all-refusing list once. |
| 2026-10-03 | Every Overpass endpoint name that leaves the process goes through one exported `endpointLabel`: the origin alone, plus `(entry N)` when two configured entries share an origin. This supersedes the origin + path redaction of the 2026-07-29 entry | Every keyed public provider on the OSM wiki instance list takes its API key in the URL path, at different depths and prefixes, so origin plus path published the key in `servingEndpoint`, the cache, composed messages, `error.data.url`, and the retry log line that also reaches the client (#91). A path allowlist guesses at the next provider's layout, and a header-only key setting leaves out NextGIS, which takes its key only in the path. Cost: a wrong-path 404 no longer shows the path, which the operator has in their own config. `server.address` on the duration histogram stays the bare host. |
| 2026-09-21 | Both retry predicates compose off the framework's `defaultIsTransient`, and an Overpass status below 500 other than 400 that it does not retry (401, 403, 404, …) faults the endpoint under a new `rejected` kind; an all-rejected call keeps the status error | Each predicate returned `true` for every `McpError` outside its own exclusions, so a deterministic 4xx cost four submissions against a shared public service (#86). Composing off the default makes only the retryable codes retry and drops the mirrored code set. On Overpass the status names the host, not the query — the QL travels in the body — so the endpoint is rotated past and never re-asked; ending the call on the first mirror's 404 instead would regress a failover list that reached the next mirror before. Keeping the status on an all-rejected call leaves the code the tools already pass through (`NotFound`, `Forbidden`, `Unauthorized`) unchanged; mixed with other faults it composes into `endpoints_unavailable` like any mix. |
| 2026-09-21 | The Overpass slot gate and the Nominatim start-time throttle both run on the framework's `createPacer` — `maxConcurrent` for Overpass, `minStartGapMs` for Nominatim — replacing the service-local queue and slot reservation | The 2026-07-29 gate was local because `@cyanheads/mcp-ts-core` then had no concurrency primitive; `createPacer` (0.13.4) is a FIFO with an in-flight cap, a start gap, and abort-while-queued, which covers both hand-rolled mechanisms. The constraints themselves are unchanged — Overpass is still capped on in-flight count, Nominatim on start spacing — and a caller aborted in line still surfaces as `RequestCancelled` with the service's own message. The pacers hold a dispatch timer, so both are disposed through `createApp({ teardown })`. |
| 2026-09-21 | The Overpass call budget is `withRetry`'s `deadlineMs`, and the framework's `retry_deadline_exceeded` expiry is mapped back to `endpoints_exhausted` with `retryable: false` and `errorSource: 'OverpassTotalTimeout'` | The tools declare `endpoints_exhausted`, so passing the framework's `Timeout` through would change the reason every caller keys on. An attempt the deadline cuts short went unanswered for a window clamped to the budget, so it is recorded as that fault; when it completes the fault set, the call composes exactly as if the attempt's own timer had fired first. |
| 2026-09-10 | A per-attempt client deadline faults the endpoint exactly as a connection-level failure does, and `endpoints_exhausted` is re-decided from "the total budget ran out" to "every endpoint tried was still unanswered" | Bun's `fetch` exposes no connect-phase timeout and its socket `timeout` is an idle timer, so a refused connection and a socket held open are indistinguishable at the API — which of the two a blackhole surfaces as depends on whether the host OS connect timeout is shorter than the attempt window. A discriminator keyed on either one alone is a no-op on the platform that produces the other. The decision does not need the distinction: a host re-asked after a full window gets only the budget's remainder, which cannot succeed where the whole window did not. Reusing `endpoints_exhausted` for the fault-driven case keeps its shrink-the-query hint attached to exactly the calls it is true for. |
| 2026-09-10 | The terminal error of an all-faulted call is composed from the recorded faults, under a new `endpoints_unavailable` reason for the mixed and unreachable cases | `withRetry` rethrows the raw last error once the predicate turns it down, so the surfaced error was whichever attempt happened to fail last — and for a refusal or a deadline that error carried no `reason` at all, falling through each tool's catch chain to a bare `ServiceUnavailable`/`Timeout` outside its declared contract. Overloading `rate_limited` or `endpoints_exhausted` was rejected: the first would break the contract that a throttle means every host refused, the second would blame the size of a query no endpoint ever ran. All-throttled and all-dispatcher-fault calls are left untouched rather than composed, because each already ends on a true declared reason whose message carries signal a summary would drop. |
| 2026-09-10 | The `[out:json]` and `[timeout:N]` directives are matched with whitespace-tolerant, case-sensitive patterns in one shared module | Confirmed against the public endpoint: `[out: json]`, `[ out:json ]`, and `[out :json]` all answer HTTP 200, `[OUT:JSON]` answers HTTP 400 `Unknown attribute "OUT"`. Three literal-string checks in the raw tool and a fourth pattern in `deriveQueryBudget` each recognized a different subset, so a valid spaced query was refused by the preflight while a spaced caller-supplied timeout got a second directive injected alongside it and was waited out for the flat budget. The patterns live in a dependency-free leaf module so the tool and the service can share them without either importing the other. |
| 2026-09-10 | Convenience queries accept omitted values as key existence and up to five ordered additional literal filters | This supports broad categories and attribute conjunctions without requiring raw QL. Explicit blanks remain invalid, all trimmed keys must be unique, and legacy primary fields and single-pair query strings remain compatible. |
| 2026-05-23 | Unified `openstreetmap_*` prefix rather than separate `nominatim_*`/`overpass_*` prefixes | Presents a coherent domain-facing API surface under the OpenStreetMap brand. Both underlying APIs (Nominatim, Overpass) are implementation details; the tool names reflect the user's intent (geocoding, spatial queries) rather than the backend service. |
| 2026-05-23 | Include all three Nominatim endpoints as separate tools | Search, reverse, and lookup are genuinely distinct operations with different inputs and use cases. Consolidating them under a mode enum would obscure the required-vs-optional parameter differences (e.g., `lat`/`lon` only for reverse). |
| 2026-05-23 | Overpass convenience tools separate from raw query | Convenience tools for `around` and `bbox` cover 90% of use cases without requiring Overpass QL knowledge. The raw tool is an explicit escape hatch, not the default path. This matches the skill's "shortcut + escape hatch" pattern. |
| 2026-05-23 | No `openstreetmap_details` tool (debug endpoint excluded) | Nominatim's `/details` endpoint is documented as "for debugging only" and its usage is explicitly called out as forbidden in the usage policy ("Scraping of details... may not be downloaded automatically"). Excluded. |
| 2026-05-23 | No polygon output in initial release | GeoJSON/KML polygon output for Nominatim results would add significant output size with unclear benefit in most agent workflows. Deferred until there's a demonstrated need. |
| 2026-05-23 | `out center tags` (relations `out bb tags` since 2026-11-23) rather than `out body` for convenience tools | `out center` normalizes the position representation across nodes, ways, and relations. `out body` for ways would return node ID arrays instead of coordinates, requiring a second `out;` step or the caller to discard position. |
| 2026-05-23 | Session-level caching mandatory in NominatimService | The Nominatim usage policy explicitly requires caching. Given MCP servers can receive many tool calls in quick succession (agent loops), caching the same geocode query within a session is both a policy requirement and a performance benefit. |
| 2026-05-23 | `OSM_NOMINATIM_BASE_URL` and `OSM_OVERPASS_BASE_URL` as configurable env vars | Users operating private or mirror instances (needed for high-throughput use) must be able to redirect the server without code changes. Also enables pointing at local test instances. |
| 2026-07-29 | Overpass HTTP 429 and the HTML throttle page fail fast instead of being retried, and concurrent submissions are capped client-side | The public endpoint advertises 2 slots and sends no `Retry-After` on 429, so blind exponential backoff turned one throttled call into four submissions. Polling `/api/status` for slot availability was rejected — it is a human-readable text report, not a machine contract, and adds a second flaky round trip per retry decision. |
| 2026-07-29 | Slot budget enforced with a concurrency gate, not a Nominatim-style start-time throttle | The Overpass constraint is how many queries are in flight, and one query can hold its slot for the full `[timeout:N]` (up to 180s on the raw tool). Spacing request start times does not bound in-flight count. `@cyanheads/mcp-ts-core`'s `RateLimiter` is a per-key sliding-window abuse limiter, not a concurrency primitive, so the gate is local to the service. |
| 2026-07-29 | Timeout remark pattern narrowed to `query timed out\|timed out`, with any other remark surfaced as `upstream_error` | Every Overpass runtime remark opens with `runtime error:`, so matching that prefix claimed the out-of-memory remark and left `result_too_large` unreachable — and served OOM failures the raise-the-timeout hint. Narrowing rather than reordering the two checks also stops area, date-filter, and dispatcher remarks from being read as timeouts; the catch-all keeps them from returning as an empty success. |
| 2026-07-29 | `OverpassService` owns its POST (raw `fetch` + `httpErrorFromResponse` at a 4000-byte body limit) instead of calling `fetchWithTimeout` | `fetchWithTimeout` truncates a non-2xx body at a hard-coded 500 bytes, and the endpoint's error document puts its first `Error:` line at byte 502 — so every malformed query surfaced with the parse error cut off. `httpErrorFromResponse` applies the same status → code table and produces the same `error.data` shape with a caller-set limit, so the retry classifier and the tools' catch blocks read it unchanged. The per-attempt client deadline and the `http.client.request.duration` histogram are replicated locally; the endpoint URL is redacted to origin + path before it enters `error.data`. |
| 2026-07-29 | Overpass 5xx gets two new declared reasons, thrown by manual `McpError` construction rather than `ctx.fail` | A 5xx arrived with no reason and no recovery hint. `upstream_error` could not be reused — it is already declared on all three tools for the JSON-remark case, and a duplicate reason is a hard lint error. Splitting 504 (`overpass_gateway_timeout`) from the rest (`overpass_unavailable`) lets each carry the advice its case needs: a 504 means the query outgrew the endpoint's fixed time budget, a 502/503 means the endpoint is down. `ctx.fail` rewrites the code to the contract's declared one, so it would collapse the 504 `Timeout` and the 5xx `ServiceUnavailable` onto one value; constructing the error preserves the status-mapped code and adds only `reason` and `recovery`. |
| 2026-07-30 | `extractOverpassError` moved to `services/overpass/overpass-error.ts` and the captured non-2xx body is dropped from the error data all three Overpass tools construct | Only `openstreetmap_query_raw` read the `Error:` cause out of an Overpass error document, so `query_nearby` and `query_bbox` callers got the cause as unparsed XHTML in `error.data.body`. Sharing the extractor puts the same sentence in the message on every path; a tool file importing another tool file would invert the leaf-module layering, so the helper sits beside the service that captures the body. With the cause in the message the 4000-character capture is a server-side working buffer only — forwarding it put the same document on the wire twice, under `body` and the legacy `responseBody` alias. |
| 2026-07-30 | Endpoint failover ships as a mechanism that is off by default: `OSM_OVERPASS_ENDPOINTS` defaults to the single FOSSGIS instance rather than seeding a mirror | Vetting the candidate mirrors decided this. `overpass.osm.ch` — the instance the mechanism was first proposed around — carries Switzerland-only data and answers a query outside that extract with HTTP 200 and an empty element list, so defaulting to it would trade a loud 504 for a silent wrong answer; its usage policy is also "ask the operator" rather than a public grant. `overpass.private.coffee`, a global instance whose own terms grant use in any project including commercial use, was serving a `timestamp_osm_base` about seven weeks behind the main instance when checked, which makes availability-versus-freshness an operator's call rather than a library default. The mechanism plus documented vetting criteria fixes the issue for anyone who configures it without volunteering a third party's bandwidth on every operator's behalf. |
| 2026-07-30 | Endpoint rotation keys off the attempt index inside the existing `withRetry` loop instead of a health check or a pre-flight probe | The transient/deterministic split the retry predicate already draws is exactly the rotate/do-not-rotate split, so rotation needs no new classification and a query every mirror would reject identically never costs a second endpoint's slot. Health-checking mirrors before querying would double the request count against endpoints that ask clients to be frugal. |
| 2026-07-30 | One wall-clock budget for the whole call rather than a per-attempt deadline alone, and one slot budget rather than one per endpoint | The per-attempt deadline multiplied by the attempt budget was already a six-minute worst case before failover existed; rotation makes a hanging endpoint likelier by giving each attempt a fresh host. Per-endpoint semaphores would add a queue per endpoint to better utilize a mirror on a path that only runs during an outage. |
| 2026-07-30 | A `west > east` bounding box stays a single pass-through query; the crossing semantics are documented on the longitude bounds instead of being reimplemented as a split | A discriminating experiment against the default endpoint settled what Overpass returns: a crossing box over a latitude band whose complement holds 164,657 `amenity` nodes returned 0, and a crossing box near 180° returned 55 — exactly the 20 + 35 its two non-crossing halves return. So the endpoint implements the wrap rather than silently swapping the bounds, and the reported 504-on-every-crossing-box behavior does not reproduce there. Splitting into two queries would add a merge, a dedupe, a second slot acquisition, and a second cache entry that the deterministic `offset` paging semantics depend on, to guard a failure not reproduced on any endpoint. |
| 2026-08-02 | A throttled or self-diagnosed endpoint is tracked in a per-call faulted set rather than answered by the attempt counter alone | Rotation is a strict round-robin, so "has every endpoint been tried" does reduce to `attempt >= endpoints.length` — but that is a different question from "may this error be re-sent to a host that already refused it". The two answers coincide only when every failure in the call is a throttle; in a mixed sequence (throttle, then a transient 5xx elsewhere) the round-robin wraps back onto the throttled host, which is exactly the re-submission the fail-fast exists to prevent. The set makes rotation skip that host for the rest of the call, and living in the `executeQuery` closure rather than on the service keeps concurrent calls from sharing rotation state. |
| 2026-08-02 | `upstream_error` rotates only on a recognized OSM3S instance signature (`dispatcher`, `too busy`, `open64:`), not on every unmatched remark | The remark bucket mixes instance faults with query-deterministic ones, and rotating the latter spends a second endpoint's slot on a request every mirror rejects identically. The signatures come from the Overpass source: `web_query.cc` renders a `File_Error` as an `open64:` line and adds "The server is probably too busy to handle your request." / "The dispatcher (i.e. the database management system) is turned off.", and every dispatcher fault carries a `Dispatcher_Client::` origin. No query-authored text produces those, so the narrowing is safe in both directions. |
| 2026-08-02 | A non-JSON 2xx body is classified by what it says, replacing the leading-tag regex with a `JSON.parse` guard | The anchored `<!DOCTYPE html\|<html` pattern never matched an OSM3S document, which leads with `<?xml version="1.0"?>` — so such a body reached `JSON.parse` and escaped as a raw `SyntaxError`: no reason, no recovery, no status, and read as transient by `withRetry` because it is not an `McpError`, costing the full attempt budget. Guarding the parse instead of the tag catches every non-JSON shape at once. Overpass emits this document whenever it fails before it can start streaming the payload, which covers throttling and instance faults alike, so the extracted `Error:` line picks between `rate_limited` and `upstream_error` rather than the fact that the body is not JSON. |
| 2026-08-02 | Client deadlines derive from the query's `[timeout:N]`, widening only, instead of capping `timeout_seconds` down to what the flat budget allowed | Capping down would have removed advertised capability to fix a documentation defect. Deriving keeps the 91–180s range usable and reads the directive out of the QL, which is the only surface that also sees a `[timeout:N]` a caller wrote into the query string themselves — the input schema cannot reach that. Both layers keep the flat constant as a floor (`max(90s, N+30s)` per attempt, `max(120s, per-attempt+30s)` total), so no query that succeeds under today's generous flat budget can start failing under a tighter derived one; `query_nearby` and `query_bbox` cap at 60s and are unaffected by construction. The 30s grace is the margin the shipped flat pair already encoded twice, and covers the ~10s transfer measured for a 20 MB / 174k-element response. |
| 2026-08-02 | `query_raw` pages at the tool layer; the service declines to cache a result past 100,000 elements rather than truncating it (an unranked result over 25 MiB of response body too since 2026-11-23) | A tool-layer slice bounds the response but not the 10-minute retention, since `executeQuery` caches below it — and the default storage provider is in-memory. Truncating in the service would bound both but silently drop elements and change what `totalFound` means for `query_nearby`/`query_bbox`, which read the same result. Declining to cache bounds retention with no capability loss and no sibling change; the cost is that paging past the ceiling re-queries, which the `offset` descriptions state. Ceiling sized from measurement: a parsed Overpass node or way retains ~250 bytes and a relation with `bounds` ~300, so 100,000 caps one cached result at 25–30 MB while leaving 200 full pages reachable. Residual, unfixed: the parse peak. `JSON.parse` still materializes the whole response before anything can bound it, which no ceiling placed after parsing can address. |
| 2026-08-02 | The tag-mode requirement is advertised as a sibling `anyOf` over required-sets on the existing flat fields, not as a nested `tag` union | A `z.union` on a nested object encodes the rule directly but restructures the argument shape of two shipped tools, and on this SDK path it does worse than break callers: `normalizeObjectSchema` returns `undefined` for a non-object root, so the advertised schema would collapse to an empty object and carry less than it does today. `anyOf` over required-sets reaches the same argument generators while leaving every currently-valid argument set valid. Zod drops `.refine`/`.superRefine` from the emitted schema entirely, so the fragment is attached with `.meta()`, whose keys pass through conversion verbatim; each branch carries its own `type: 'object'` because Gemini rejects an untyped branch. Residual: `anyOf` states "at least one mode", not mutual exclusivity — `amenity` alongside `tag_key`/`tag_value` still satisfies the first branch and is rejected only by `resolveTagInput`, which remains the sole enforcement point. |
| 2026-08-09 | A non-JSON Nominatim 2xx body is classified by what it says, and `upstream_error` joins the Nominatim fail-fast set | The anchored `<!DOCTYPE html\|<html` guard missed a document leading with an XML declaration and a plain-text refusal carrying no markup at all; both reached `JSON.parse`, escaped as a bare `SyntaxError` with no reason, status, or recovery, were read as transient because a `SyntaxError` is not an `McpError`, and surfaced as `ValidationError` after four submissions. Guarding the parse catches every non-JSON shape at once. Nominatim has no OSM3S-style `Error:` line to read a fault out of, so the split is a throttle-vocabulary test over the body, with everything else `upstream_error` — the reason whose recovery hint already names the base-URL misconfiguration that a 200 markup body usually indicates. The classification only short-circuits the loop once `isTransientNominatimError` fails fast on `upstream_error` as well as `rate_limited`, and the three Nominatim-backed tools re-throw it through `ctx.fail` so the hint reaches the wire. |
| 2026-08-09 | `element_types` requires at least one entry, enforced in the schema rather than the handler | An explicit `[]` built an Overpass union with no members, spent an upstream slot, and came back with zero elements — reported as a geographic miss whose notice named a larger radius, a different tag, and the coordinates, none of them the cause. `.min(1)` lands in the advertised `inputSchema` as `minItems: 1`, so an argument generator sees the constraint rather than learning it from a silent empty result; the field keeps its default, so omitting it behaves exactly as before. |
| 2026-08-09 | `invalid_input` on `openstreetmap_search_places` split into `conflicting_query_mode` and `missing_query_mode` | One reason served two opposite mistakes, so a caller who supplied neither mode was told "not both" directly under a message telling them to supply one. Passing a per-call `recovery.hint` on the omission branch would have fixed the text while making that entry the only one in the server whose hint is not resolved from the contract; separate reasons keep `ctx.recoveryFor` the single source of hint text and give each branch its own identifier for observers switching on `data.reason`. |
| 2026-08-09 | The tag-selection caveat rides its own `tagSelectionCaveat` enrichment field on all three Nominatim tools, not `ctx.enrich.notice` | Description text only reaches a model still choosing a tool; the caller that already chose wrong gets a well-formed result and no signal, so the disclosure has to reach the response. `ctx.enrich.notice()` and `ctx.enrich.truncated({ guidance })` both write the single `notice` key last-wins, and `openstreetmap_search_places` already writes it from two branches — routing the caveat there would silently drop one message on a page that is both truncated and tag-relevant. One field name shared verbatim across the three tools so an agent that learns it on one recognizes it on the others; the text names no selection mechanism, because the three differ (name relevance, proximity, explicit IDs) and what they share is that no tag value steers the pick, and it says *attribute* tag because `layer` and `featureType` narrow by tag-derived class on two of the three. |
| 2026-08-09 | The caveat is unconditional on `openstreetmap_search_places` and gated on `extratags` for the other two | `openstreetmap_search_places` is the only one taking a free-form query, so it is the only one a caller can reach for expecting tag-based *selection* — and that caller has no reason to have set `extratags`, which defaults to `false`, so gating there would deliver the signal to roughly the inverse of the population that needs it. Coordinates and explicit OSM IDs leave no selection mistake available on the other two, whose one live hazard is reading an absent tag as absent from OpenStreetMap — which requires having asked for the tag map. Unconditional emission is what forced the text down to 226 characters from 356: it lands twice per response (`structuredContent` plus the `content[]` trailer), and the three Overpass tool names are an irreducible 77 of those characters. |
| 2026-08-09 | The `tagSelectionCaveat` field is optional on all three tools, including where emission is unconditional | The effective output is parsed as `output.extend(enrichment)`, so a required field a later refactor stops writing fails the parse and returns `isError` for the entire call — a total outage in place of a missing advisory sentence. Presence is held by per-tool tests instead, which also assert absence on the two gated tools. |
| 2026-08-09 | The truncation notice on `openstreetmap_search_places` passes an explicit `guidance` naming the `exclude_place_ids` walk | The framework default ("Raise the cap or narrow with filters") names two remedies that cannot reach the rest of the result set: `limit` stops at 40, Nominatim's own ceiling, so raising it fails outright three pages in, and narrowing returns a different set rather than the remainder of this one. The tool's actual retrieval path — `nextExcludeIds` back as `exclude_place_ids` — went unmentioned in the one field an agent reads for what to do next. |
| 2026-08-09 | The query / structured-address requirement is advertised as an `anyOf` over seven required-sets, same mechanism as the tag-mode fragment | Every field is optional, so the published schema said a call with no arguments was valid and the handler's `missing_query_mode` was the only place to learn otherwise. Measured against mcpo 0.0.20 before shipping, since seven required-set branches is a larger surface than the two already shipping: the generated OpenAPI request model is byte-identical to the flat schema's, because that converter reads only `properties`, `required`, and `$defs` from `inputSchema` and has no code path for a root-level `anyOf`. Branch count was never the variable. The same run established the shape's hard constraint — a variant declaring fields *inside* the branches generates no request body at all and drops arguments in flight — so every field definition stays in root `properties` and the branches carry `required` only. As with the tag-mode fragment, `anyOf` states "at least one mode", not mutual exclusivity, and the handler remains the sole enforcement point. |
| 2026-09-09 | Community-edited OSM text is escaped for literal Markdown display at the render boundary only, through the framework's `escapeMarkdownInline`, which escapes only what can parse as syntax and writes an embedded line break as a hard break | Upstream `name`, `display_name`, address and tag text reached `content[]` unescaped on all six tools, so an OSM value could open a heading, forge a bold system notice, or emit a live `<script>` tag inside the server's own response — and an embedded newline could inject whole lines. Escaping preserves every byte (a deletion-based pass such as `Sanitization.sanitizeString` would violate the informational-completeness contract from #20/#21/#23/#28), and it lives in `format()` only, so `structuredContent` stays byte-identical. `(`, `)` and `!` are left readable because a link destination is only read after an unescaped `]`, which the pass already escapes — so ordinary names like `Foo (formerly Bar)` render clean, as does an intraword `_`. Numeric upstream scalars (`lat`, `lon`, `place_id`, `importance`, `distance_meters`, `boundingbox`) are left alone: escaping them is pure noise. |
| 2026-09-09 | `_` is escaped at a word boundary only — where it is not flanked by an alphanumeric on at least one side | The two halves of `_` pull in opposite directions, and the flanking rule is the line between them. A `_` that is not flanked by an alphanumeric is exactly where CommonMark lets emphasis open, so ` _word_ ` and ` __FAKE SYSTEM NOTICE__ ` are live markup in upstream data and have to render literally. An intraword `_` cannot open emphasis at all and is pervasive in Nominatim and OSM keys and values (`country_code`, `ISO3166-2-lvl4`, `addr_full`, `man_made`), so escaping it unconditionally would put a visible backslash in nearly every address and tag line on non-rendering clients for no gain. Residual, accepted: a bare URL, a bare `www.` host and a bare email address are left readable and may autolink on a GFM renderer — autolinking needs no upstream metacharacter, so the only defense would be mangling the value. `-`, `.`, `+`, `:`, `/` and `=` stay unescaped inside a line; their block meanings need a line start, and the framework's `escapeMarkdownInline` escapes a list marker, thematic break, or setext underline there. |
| 2026-09-09 | `openstreetmap_query_raw`'s generic remaining-key fallback serializes the value to JSON and escapes the finished string as a whole with the framework's `escapeMarkdownInline` (`escapeMarkdownValue`; one array item at a time since 2026-11-22, one string at a time since 2026-11-23) | Deep-escaping the leaves before `JSON.stringify` does not work: the serializer re-escapes any backslash the leaf pass inserted, so `\*` becomes a literal backslash followed by a live emphasis marker. Escaping the finished string is the only ordering where the rendered text matches the JSON text. The escaper's `[`/`]` escapes put a backslash in front of every array delimiter (`nodes: \[1,2,3\]`), which a CommonMark parse reads back as the JSON text. |
| 2026-09-09 | `openstreetmap_query_raw` bounds each element with an opt-in `max_element_bytes` budget (no default since 2026-11-22, minimum 1000, no ceiling since 2026-10-14) that withholds `members` / `nodes` / `geometry` whole (an object-valued `geometry` too since 2026-11-23), rather than an `outlineOnOverflow` call or a section selector | `limit`/`offset` (#50) bound the element count only; one 1,714-member relation still serialized at ~94 KB on each surface, and Overpass QL has no construct that slices a single element's nested array — `out ids;`/`out tags;` drop it entirely and `out skel;` and above return it whole — so the retrieval path has to be server-side. The framework's `outlineOnOverflow` is built for one document-shaped payload behind a single `kind` discriminator and cannot name *which* element of a list a follow-up targets. Withholding whole arrays with a per-element `withheld_keys` disclosure mirrors #50's own `truncated`/`nextOffset` precedent one level deeper, stays additive to the existing `elements` record schema, and keeps both surfaces identical. Members and geometry vertices serialize at roughly 50 bytes each, which sizes a budget. Every figure — the budget test, `withheld_keys[].serialized_bytes`, and `withheldElements[].maxElementBytes` — is a UTF-8 byte count, not a `String.length` code-unit count, which under-reports a CJK or Cyrillic name by a factor of two or three and would let it through the bound. The `withheld_keys` disclosure an element gains is not counted back against the budget, so a bounded element runs a fixed ~60 bytes per withheld key above it — stated in the `max_element_bytes` description so a caller sizing a budget reads it. |
| 2026-09-09 | `withheldElements[].maxElementBytes` reports the element's true size even above the 10000000 `max_element_bytes` ceiling, and `withheldNotice` then drops the retrieval recipe for that element | Clamping the figure to the ceiling produced a recipe the schema itself rejects: the caller reads `max_element_bytes 10000000`, re-calls, and gets an element still over budget with no way to tell that the number was never the real one. Reporting the true size makes the ceiling visible, and the notice switches for those entries to naming the size and the only path Overpass actually offers — `out ids;` or `out tags;` to drop the heavy arrays, or querying that element's members individually. A page mixing under- and over-ceiling elements carries both clauses, each covering only its own entries. |
| 2026-09-09 | The per-element bound is applied at the tool layer; `OverpassService.executeQuery` keeps caching the full unsliced result | Same call as #50 made for the top-level slice, for the same reason. Bounding in the service would change what `totalFound` means for `query_nearby`/`query_bbox`, which read the same cached result, and would make the raised-budget retrieval call unable to recover data the cache no longer holds — the retrieval path depends on the full element still being there. Cache retention stays bounded by `CACHE_MAX_ELEMENTS` and the 10-minute TTL. |
| 2026-09-09 | `isTransientNominatimError` returns false for `data.status === 400`, mirroring the branch `isTransientOverpassError` already carries | A parameter Nominatim refuses is refused identically on every re-submission, so the retry budget bought four guaranteed 400s and ~16s of wall time per call before surfacing. The error carries no `reason` — `httpErrorFromResponse` classifies a 400 as InvalidParams and nothing more — so it fell through the predicate's default rather than matching any of the reason-keyed fail-fast cases. Keying the branch on status rather than adding a reason keeps the classification where the sibling service already puts it. |
| 2026-09-09 | A Nominatim HTTP 400 gets its own `invalid_parameters` reason (`InvalidParams`, non-retryable) on all three Nominatim tools, carrying Nominatim's own `error.message` | The bare non-429 remap folded a client-input error into `upstream_error` — the same bucket an actual outage lands in — so it arrived marked `retryable: true` with a recovery hint telling the caller to verify `OSM_NOMINATIM_BASE_URL`, advice that cannot fix a bad `layer` value. Nominatim states the cause precisely (`Parameter 'layer' must be a comma-separated list of: …`, `Invalid exclude ID: garbage`) and that text was being discarded. Mirrors the shape `openstreetmap_query_raw`'s `query_error` already provides for Overpass, down to a leaf `nominatim-error.ts` extractor beside the service that captures the body — Nominatim answers with JSON rather than an OSM3S `Error:` line, so the extractor reads the `error.message` field (and the bare-string `error` form `/reverse` uses) instead of scanning for a line. The documented `layer` set and the `exclude_place_ids` token format ship as JSON-Schema `pattern`s in the same change, so the two reproduction cases never leave the process. `layer` stays a regex-validated comma-separated list rather than a bare `z.enum`: Nominatim documents the parameter as a list and `openstreetmap_reverse_geocode` matches `address,poi` by default, so an enum would advertise less than the endpoint accepts. Both patterns are scoped to reject only what Nominatim itself rejects, since a validator that outruns the endpoint refuses working calls: the layer names match in any casing (Nominatim accepts `ADDRESS`), spelled as per-letter character classes because a JSON-Schema `pattern` carries no `i` flag and would otherwise validate looser than it advertises; a blank value matches and the handler drops it, since both fields were bare strings that ignored one before; and `exclude_place_ids` entries are trimmed and their ref prefixes uppercased, matching `openstreetmap_lookup_objects`. Each field pairs its pattern with an explicit `z.literal('')` variant — the optional group inside the pattern already accepts a blank, but only the literal puts it in the advertised schema as a `const`, where an argument generator reads it. |
| 2026-09-09 | `openstreetmap_search_places`'s `viewbox` rejects an inverted or degenerate box, diverging from `openstreetmap_query_bbox`'s antimeridian allowance | The two endpoints do genuinely different things with `west > east`. A discriminating experiment settled the Overpass side in favor of pass-through (2026-07-29 above): the endpoint implements the wrap. Nominatim does not — verified live, `viewbox=170,10,-170,-10&bounded=1` returns no dateline-area results, because Nominatim reads the two longitudes as an unordered min/max pair and searches the ~340°-wide box between them, the opposite of the intended sliver, with no error. Silently searching the complement of what was asked for is worse than a rejection, and there is no antimeridian spelling to accept instead, so the guard rejects rather than splitting: a caller who needs the dateline makes two calls. The error message names the divergence explicitly, since `openstreetmap_query_bbox`'s own field descriptions teach the opposite rule. `bounded` without `viewbox` is likewise rejected rather than ignored, following the `conflicting_query_mode`/`missing_query_mode` precedent — Nominatim drops a `bounded` it cannot apply, so ignoring it would silently return a bias-only result the caller believes was restricted. |
| 2026-09-09 | `truncated` on `openstreetmap_search_places` is set from a same-call `limit + 1` probe rather than page size, and it gates `truncated` alone — `nextExcludeIds` is gated on the page being full | Nominatim's `/search` carries no total anywhere — the body is a bare array and the headers hold neither `X-Total-Count` nor `Link` — so `results.length >= limit` proved only that the page filled, and every result set whose true total equalled `limit` reported truncation. An extra-result probe is the only mechanism available; requesting it in the same call costs nothing against the 1 req/sec budget, where the alternative (a follow-up call with `exclude_place_ids`) costs a second request and has to fold into the exclude-accumulation logic. The probe row is dropped before the page is returned, so it reaches neither `results` nor `nextExcludeIds`. What the probe proves is narrower than exhaustion: it reads Nominatim's relevance cutoff, and the docs say excluding ids "would cause the search to return other, less accurate, matches (if possible)" — verified live, `q=pharmacy&limit=11` returns 10 rows, yet excluding those 10 ids returns 10 more. Gating the paging token on the probe therefore ended walks that still had results in them, so `nextExcludeIds` is offered whenever the page fills `limit` and `truncated` keeps the stricter meaning. The open question was whether Nominatim clips output at the tool's own 40-result input ceiling, which would make the probe a silent false negative at `limit: 40`. Measured against the public instance on two queries: `q=pharmacy` and `q=school` both return 41 rows for `limit=41`, so a request one past the ceiling is served in full and the probe is honest at every `limit` this tool accepts. The row count above 41 is query-dependent rather than a fixed clip — `q=school` returns 47 for `limit=50` and 47 again for `limit=100` — so no claim is made about a ceiling beyond the one the probe needs; the documented 40 maximum is not enforced as a hard clip. |
| 2026-09-16 | `lat`, `lon` and `boundingbox` are parsed to numbers once in `NominatimService`, and the three Nominatim tools advertise them as numbers | Nominatim's jsonv2 writes coordinates as strings while `openstreetmap_query_nearby`, `openstreetmap_query_bbox` and `openstreetmap_reverse_geocode` all declare `number` and reject one, so the chain the server instructions describe — geocode a place, then ask what is near it — failed on the type boundary when the caller copied the value it had just been handed. Parsing at the service boundary rather than coercing on the consuming tools keeps the advertised `inputSchema` honest, and rules out a second numeric spelling of every coordinate. A string that is not a number is a malformed body, classified `upstream_error` rather than carried on as a NaN. `format()` prints the number, which is byte-identical to the previous rendering except where Nominatim's seven-decimal padding was significant: `"-180.0000000"` now renders `-180`. |
| 2026-09-16 | Boundary scoping is a `within` mode on `openstreetmap_query_bbox`, not a seventh tool | The tag interface, paging, caching, enrichment, and the whole error contract are identical between a bbox scope and an area scope — only the one filter clause differs — so a separate tool would have duplicated ~300 lines of definition and a second advertised catalog entry to change `(south,west,north,east)` to `(area.a)`. Making the four corners optional and crossing the spatial modes with the existing tag modes in the advertised `anyOf` keeps every field in root `properties`, which is what generators read; the handler's `resolveScope` is the only enforcement point, mirroring `resolveTagInput`. |
| 2026-09-16 | The `within` query reaches its area through `map_to_area`, not `area(<computed id>)` | The relation formula (`3600000000 + id`) is documented and stable, but the way counterpart (`2400000000 + id`) was removed in Overpass 0.7.57 — verified live against 0.7.62.11, where `area(2413800188)` returns an empty set while `area(13800188)` resolves the same closed way, and the Overpass QL documentation recommends `map_to_area` specifically to avoid depending on hard-coded constants. One spelling then covers both ref kinds with no arithmetic in the query. The relation area id is still computed, but only to name it in `effectiveArea`, so a caller moving the same scope to `openstreetmap_query_raw` has it in hand. |
| 2026-09-16 | Boundary resolution is read from an `out count;` sentinel, and an unresolved ref is an empty page with a notice rather than a thrown error | Overpass cannot distinguish the two failures on its own: a ref that maps to no area answers HTTP 200 with an empty element list and no `remark`, byte-identical to a boundary that resolved and matched nothing. Printing the area set costs one element and makes the distinction observable in a single request. `out count;` rather than `out ids;` because the element types are asymmetric — a relation-derived area prints as `type: "area"`, but a way-derived one prints as `type: "way"` carrying the underlying way's own id, which a matching way can carry too, so type-based filtering would leave the sentinel in the results on every `W` ref. `type: "count"` cannot collide with a POI. The result is still a successful query over a scope that holds nothing, so it returns a page rather than throwing; what the notice changes is where it sends the caller — to the ref, not to the tag. |
| 2026-09-16 | A `within` call reports `timestamp_areas_base` as `areasTimestamp`, separately from `data_timestamp` | Overpass rebuilds its area database on its own schedule, so the polygon a boundary scope is evaluated against is older than the feature data returned inside it — measured at ~16 h and ~46 h behind `timestamp_osm_base` in two responses minutes apart from the same load-balanced hostname, whose instances carry different area bases. A boundary edited since is silently scoped against its previous shape, and the existing `data_timestamp` cannot say so because it reports the other database. Emitted only on the `within` path, where it is the one that matters. |
| 2026-05-23 | No prompts | The domain is pure data lookup — there are no recurring agent interaction patterns that benefit from a structured prompt template. Tool descriptions carry sufficient guidance. |
