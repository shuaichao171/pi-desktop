export const TIMELINE_FOLLOW_THRESHOLD = 80;

interface CellLayout {
  readonly y: number;
  readonly height: number;
}

/** Native anchoring handles cells whose origin moved. An inverted cell that only
 * grows also moves its existing content, by the amount its height changed. */
export function timelineOffsetAfterGrowth(
  previous: CellLayout,
  current: CellLayout,
  offset: number,
  newest: boolean,
): number | undefined {
  const growth = current.height - previous.height;
  if (growth <= 0 || previous.y !== current.y) return;
  if (offset <= TIMELINE_FOLLOW_THRESHOLD) return newest && offset > 0 ? 0 : undefined;
  if (offset >= previous.y && offset < previous.y + previous.height) return offset + growth;
}
