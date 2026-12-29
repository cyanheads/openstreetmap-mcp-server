/**
 * @fileoverview Shared helper for reading text blocks from MCP tool results and formatters.
 * @module tests/helpers/content
 */

/** Concatenated text of MCP `content[]` text blocks, joined with newlines. */
export function contentText(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content
    .flatMap((block: { type?: string; text?: string }) =>
      block.type === 'text' && typeof block.text === 'string' ? [block.text] : [],
    )
    .join('\n');
}
