// The one string comparison for every sort that orders paths, names and ids.
//
// Seven copies of the same three-line comparator grew up under src/, spelled two
// different ways, and a divergence in any one of them would quietly reorder a list
// a reader has memorized. One definition, one order.

/** Deterministic string order: -1, 0 or 1. */
export function cmp(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * The served candidate order: tier-1 entity anchors first, then descending `rank`, then path.
 * Serving, stage-1 and the adoption guard all rank with it, so a guard that judges a different
 * order measures a baseline that is never served.
 */
export function tierFirst(isTier1) {
  return (a, b) => (isTier1(a) ? 1 : 2) - (isTier1(b) ? 1 : 2) || b.rank - a.rank || cmp(a.path, b.path);
}
