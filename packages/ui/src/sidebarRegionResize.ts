/** Exchange space only between the nearest expanded regions on either side of a sash. */
export interface SidebarRegionSize {
  id: string;
  height: number;
  minHeight: number;
  collapsed: boolean;
}

export function resizeSidebarRegions(regions: readonly SidebarRegionSize[], upper: string, lower: string, delta: number): Record<string, number> | null {
  const upperIndex = regions.findIndex(region => region.id === upper);
  const lowerIndex = regions.findIndex(region => region.id === lower);
  if (upperIndex < 0 || lowerIndex !== upperIndex + 1 || !Number.isFinite(delta)) return null;
  const before = regions.slice(0, upperIndex + 1).findLast(region => !region.collapsed);
  const after = regions.slice(lowerIndex).find(region => !region.collapsed);
  if (!before || !after) return null;
  // Clamp the shared delta, not the two heights independently: total height is invariant.
  const movement = Math.max(before.minHeight - before.height, Math.min(after.height - after.minHeight, delta));
  return Object.fromEntries(regions.filter(region => !region.collapsed).map(region => [
    region.id,
    region.height + (region === before ? movement : region === after ? -movement : 0),
  ]));
}
