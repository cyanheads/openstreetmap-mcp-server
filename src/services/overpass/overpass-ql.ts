/**
 * @fileoverview Patterns for the Overpass QL settings directives the server reads
 * and rewrites, spelled the way Overpass itself parses them, and the escape that
 * writes a tag value as a literal inside a quoted QL regex.
 * @module services/overpass/overpass-ql
 */

/**
 * The `[out:json]` settings directive. Overpass permits whitespace anywhere
 * inside the brackets — `[out: json]`, `[ out:json ]`, and `[out :json]` all
 * answer HTTP 200 — but the keywords are case-sensitive: `[OUT:JSON]` is
 * rejected with `Unknown attribute "OUT"`. Matching that exact tolerance keeps a
 * valid query from being refused by the preflight, and keeps a spelling Overpass
 * rejects from being accepted.
 */
export const OVERPASS_QL_OUT_JSON_PATTERN = /\[\s*out\s*:\s*json\s*\]/;

/**
 * The `[timeout:N]` settings directive, capturing the requested seconds. Same
 * spacing rule as the output directive; any digit width, since Overpass accepts
 * one — whether the value is worth waiting for is the budget's call, not the
 * pattern's.
 *
 * One pattern serves both readers of this directive — the tool's presence check,
 * which decides whether to inject a timeout, and the service's budget derivation,
 * which decides how long to wait for the answer. Two patterns that disagreed on
 * spacing put the two decisions out of step: a spelling one recognized and the
 * other did not either injected a second directive alongside the caller's or
 * waited out the flat budget for a query asking for longer.
 *
 * Dependency-free and in its own module so both readers can import it without
 * either pulling in the other.
 */
export const OVERPASS_QL_TIMEOUT_PATTERN = /\[\s*timeout\s*:\s*(\d+)\s*\]/;

/**
 * The memory a query declares with `[maxsize:N]` (#106): 256 MiB. Overpass reserves a
 * query's declared maxsize and timeout, not what it uses, and its dispatcher admits a
 * query only while each fits in half of what no other query has claimed. Omitted, the
 * maxsize is 536870912 bytes, so under load a small query is refused as "probably too
 * busy" for memory it never touches. Output is not charged against it, only the sets a
 * query holds; 256 MiB covers every convenience call measured up to ~860k matched
 * elements (a 50 km `highway` survey needs 170–192 MiB), and a larger one fails fast as
 * out of memory rather than waiting for an admission it may never get.
 */
export const OVERPASS_QL_DEFAULT_MAXSIZE_BYTES = 268_435_456;

/**
 * A `[maxsize:` settings directive, by its key alone. Overpass reads the value as free
 * tokens — `strtoll` in base 0, so decimal, hex, or octal, then an optional `ki`, `Mi`,
 * `Gi`, `k`, `M`, or `G` suffix with or without a space (`[ maxsize : 1Gi ]`,
 * `[maxsize:2 Gi]`) — and applies the last maxsize it parses, so this check never reads
 * the value. Same spacing and case rule as the other directives. It misses a line or
 * block comment inside the brackets, which Overpass reads as whitespace; that is why the
 * default goes at the head of the query, where a directive it missed still overrides it.
 * A `[maxsize:` written inside a string literal also counts, which only ever leaves a
 * query on Overpass's own default.
 */
export const OVERPASS_QL_MAXSIZE_PATTERN = /\[\s*maxsize\s*:/;

/** ASCII whitespace per Overpass QL's C++ `isspace` lexer rule (` `, `\t`, `\n`, `\v`, `\f`, `\r`). */
function isAsciiWhitespace(code: number): boolean {
  return code === 32 || (code >= 9 && code <= 13);
}

/** ASCII identifier character for Overpass QL settings keys (`[A-Za-z0-9_]`). */
function isIdentChar(code: number): boolean {
  return (
    (code >= 97 && code <= 122) ||
    (code >= 65 && code <= 90) ||
    (code >= 48 && code <= 57) ||
    code === 95
  );
}

/**
 * Advances past ASCII whitespace and Overpass QL comments (`/* ... *\/` and `// ...`).
 * Unterminated block comments consume to EOF.
 */
function skipTrivia(ql: string, start: number): number {
  const len = ql.length;
  let i = start;
  while (i < len) {
    const code = ql.charCodeAt(i);
    if (isAsciiWhitespace(code)) {
      i++;
      continue;
    }
    if (code === 47 /* / */ && i + 1 < len) {
      const next = ql.charCodeAt(i + 1);
      if (next === 42 /* * */) {
        const end = ql.indexOf('*/', i + 2);
        i = end === -1 ? len : end + 2;
        continue;
      }
      if (next === 47 /* / */) {
        i += 2;
        while (i < len) {
          const c = ql.charCodeAt(i);
          if (c === 10 /* \n */ || c === 13 /* \r */) break;
          i++;
        }
        continue;
      }
    }
    break;
  }
  return i;
}

/** Skips a single- or double-quoted Overpass QL string, honoring backslash escapes. */
function skipQuotedString(ql: string, start: number): number {
  const len = ql.length;
  const quote = ql.charCodeAt(start);
  let i = start + 1;
  while (i < len) {
    const code = ql.charCodeAt(i);
    if (code === 92 /* \ */) {
      i += 2;
      continue;
    }
    if (code === quote) return i + 1;
    i++;
  }
  return len;
}

/**
 * Reads a single- or double-quoted Overpass QL string starting at `start`, unescaping
 * backslash-escaped characters. Returns `undefined` when the string is unterminated.
 */
function readQuotedString(ql: string, start: number): { value: string; next: number } | undefined {
  const len = ql.length;
  const quote = ql.charCodeAt(start);
  let i = start + 1;
  let chunkStart = i;
  let parts: string[] | undefined;

  while (i < len) {
    const code = ql.charCodeAt(i);
    if (code === 92 /* \ */) {
      if (i + 1 >= len) return undefined;
      parts ??= [];
      if (i > chunkStart) parts.push(ql.slice(chunkStart, i));
      parts.push(ql.charAt(i + 1));
      i += 2;
      chunkStart = i;
      continue;
    }
    if (code === quote) {
      let value: string;
      if (parts) {
        if (i > chunkStart) parts.push(ql.slice(chunkStart, i));
        value = parts.join('');
      } else {
        value = ql.slice(chunkStart, i);
      }
      return { value, next: i + 1 };
    }
    i++;
  }
  return undefined;
}

/** Advances past the closing `]` of a settings directive, respecting comments and strings. */
function skipToCloseBracket(ql: string, start: number): number {
  const len = ql.length;
  let i = start;
  while (i < len) {
    i = skipTrivia(ql, i);
    if (i >= len) return len;
    const code = ql.charCodeAt(i);
    if (code === 93 /* ] */) return i + 1;
    if (code === 34 /* " */ || code === 39 /* ' */) {
      i = skipQuotedString(ql, i);
      continue;
    }
    i++;
  }
  return len;
}

/**
 * Extracts the active `[date:...]` snapshot timestamp from a query's leading Overpass QL
 * settings block (#149), in one linear pass without regex backtracking.
 *
 * Scans only before the first top-level `;` outside `/* ... *\/` block comments, `// ...`
 * line comments, and quoted strings. Matches Overpass's own lexer rules: comments inside
 * brackets act as whitespace, the `date` keyword is lowercase, single or double quotes are
 * accepted, the last `[date:...]` wins across repeated directives, and an empty `[date:""]`
 * or `[date:'']` clears any earlier snapshot date and returns `undefined`.
 */
export function extractOverpassSnapshotDate(ql: string): string | undefined {
  const len = ql.length;
  let i = 0;
  let snapshotDate: string | undefined;

  while (i < len) {
    i = skipTrivia(ql, i);
    if (i >= len) break;

    const code = ql.charCodeAt(i);
    if (code === 59 /* ; */) break;

    if (code === 34 /* " */ || code === 39 /* ' */) {
      i = skipQuotedString(ql, i);
      continue;
    }

    if (code !== 91 /* [ */) {
      i++;
      continue;
    }

    i = skipTrivia(ql, i + 1);
    const keyStart = i;
    while (i < len && isIdentChar(ql.charCodeAt(i))) i++;

    if (i - keyStart !== 4 || ql.slice(keyStart, i) !== 'date') {
      i = skipToCloseBracket(ql, i);
      continue;
    }

    i = skipTrivia(ql, i);
    if (i >= len || ql.charCodeAt(i) !== 58 /* : */) {
      i = skipToCloseBracket(ql, i);
      continue;
    }

    i = skipTrivia(ql, i + 1);
    if (i >= len) break;

    const quote = ql.charCodeAt(i);
    if (quote !== 34 /* " */ && quote !== 39 /* ' */) {
      i = skipToCloseBracket(ql, i);
      continue;
    }

    const parsed = readQuotedString(ql, i);
    if (!parsed) break;
    i = skipTrivia(ql, parsed.next);

    if (i < len && ql.charCodeAt(i) === 93 /* ] */) {
      i++;
      snapshotDate = parsed.value.length > 0 ? parsed.value : undefined;
    } else {
      i = skipToCloseBracket(ql, i);
    }
  }

  return snapshotDate;
}

/**
 * The POSIX ERE specials a tag value can carry once the tag validator has rejected `"` and `\`
 * (and `;` in `list_item` mode). `}` is absent: with every `{` escaped it can close no interval.
 * `-` is only special inside `[...]`, which cannot open once `[` is escaped.
 */
const ERE_SPECIALS = /[.^$*+?{|()[\]]/g;

/**
 * A validated tag value written to match itself literally inside a quoted Overpass QL regex.
 * Each special is emitted as `\\` plus the character because Overpass QL strips one backslash
 * from a quoted string before the regex compiles, leaving `\.` — a literal dot. Shared by the
 * list-item tag clause and the name-search query a notice prints (#136), so the two escape alike.
 */
export function qlRegexLiteral(value: string): string {
  return value.replace(ERE_SPECIALS, '\\\\$&');
}
