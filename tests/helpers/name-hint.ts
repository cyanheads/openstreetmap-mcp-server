/**
 * @fileoverview Shared literal expectations for name-search variant-folding regexes (#154).
 * Kept independent of `src/` so test assertions verify the emitted alternation classes directly.
 * @module tests/helpers/name-hint
 */

/** Expected 6-member apostrophe alternation class printed by `nameSearchHint`. */
export const APOSTROPHE_GROUP = "('|‘|’|ʼ|`|´)";

/** Expected 11-member dash/space alternation class printed by `nameSearchHint`. */
export const DASH_SPACE_GROUP =
  '( |\u00A0|\u202F|-|\u2010|\u2011|\u2012|\u2013|\u2014|\u2015|\u2212)';

/** Expected folded regex body for `"Dick's Drive-In"`. */
export const DICKS_FOLDED = `Dick${APOSTROPHE_GROUP}s${DASH_SPACE_GROUP}Drive${DASH_SPACE_GROUP}In`;
