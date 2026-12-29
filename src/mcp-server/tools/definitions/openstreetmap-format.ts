/**
 * @fileoverview Shared formatting helpers for Nominatim place result rendering.
 * @module mcp-server/tools/definitions/openstreetmap-format
 */

import { escapeMarkdownInline as escapeMarkdownText } from '@cyanheads/mcp-ts-core/utils';

/**
 * Returns a non-empty string-to-string copy of an optional Nominatim map (`extratags` or
 * `namedetails`), or `undefined` when absent, `null`, non-object, or empty (`{}`). Shared
 * by the three Nominatim tools and {@link appendPlaceLines} so `structuredContent` and
 * `content[]` agree on omission.
 */
export function nonEmptyStringMap(value: unknown): Record<string, string> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const entries = Object.entries(value as Record<string, unknown>).filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string',
  );
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

/** Formats a non-empty string map as comma-separated Markdown-escaped `key: value` pairs. */
function formatStringMap(map: Record<string, string>): string {
  return Object.entries(map)
    .map(([k, v]) => `${escapeMarkdownText(k)}: ${escapeMarkdownText(v)}`)
    .join(', ');
}

/**
 * Append formatted lines for the common fields shared across all three Nominatim
 * tool format() functions: OSM ref, category, address type, address breakdown,
 * bounding box, extratags, namedetails.
 *
 * Every upstream value is escaped for literal display — address, extratags, and
 * namedetails entries (keys and values alike, preserving leading-underscore keys
 * such as `_place_name:ja`), the category pair, and the address type.
 * `structuredContent` still carries the raw text; only this rendering changes.
 */
export function appendPlaceLines(
  lines: string[],
  r: {
    osm_type?: 'node' | 'way' | 'relation' | undefined;
    osm_id?: number | undefined;
    category?: string | undefined;
    type?: string | undefined;
    addresstype?: string | undefined;
    address?: Record<string, string> | undefined;
    boundingbox?: [number, number, number, number] | undefined;
    extratags?: Record<string, string> | undefined;
    namedetails?: Record<string, string> | undefined;
  },
): void {
  if (r.osm_type && r.osm_id !== undefined) {
    lines.push(`**OSM:** ${r.osm_type.charAt(0).toUpperCase()}${r.osm_id}`);
  }
  if (r.category) {
    const type = r.type ? ` / ${escapeMarkdownText(r.type)}` : '';
    lines.push(`**Category:** ${escapeMarkdownText(r.category)}${type}`);
  }
  if (r.addresstype) lines.push(`**Address type:** ${escapeMarkdownText(r.addresstype)}`);
  if (r.address) {
    const addrParts = formatStringMap(r.address);
    if (addrParts) lines.push(`**Address details:** ${addrParts}`);
  }
  if (r.boundingbox) {
    lines.push(
      `**Bounding box:** S:${r.boundingbox[0]} N:${r.boundingbox[1]} W:${r.boundingbox[2]} E:${r.boundingbox[3]}`,
    );
  }
  const extratags = nonEmptyStringMap(r.extratags);
  if (extratags) {
    lines.push(`**Extra tags:** ${formatStringMap(extratags)}`);
  }
  const namedetails = nonEmptyStringMap(r.namedetails);
  if (namedetails) {
    lines.push(`**Name details:** ${formatStringMap(namedetails)}`);
  }
}
