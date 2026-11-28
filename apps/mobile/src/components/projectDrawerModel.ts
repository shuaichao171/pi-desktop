/**
 * Pure geometry and gesture helpers for the mobile left project drawer.
 * Kept free of React Native imports so unit tests can run directly under Node.
 */

/** Reciprocal golden ratio (~0.618), the exact golden-section share of screen width. */
export const GOLDEN_RATIO = (Math.sqrt(5) - 1) / 2;

export const DRAWER_GESTURE_MIN_DX = 12;
export const DRAWER_GESTURE_DIRECTION_RATIO = 1.5;
export const DRAWER_OPEN_SNAP_RATIO = 0.25;
export const DRAWER_CLOSE_SNAP_RATIO = 0.75;
export const DRAWER_VELOCITY_THRESHOLD = 0.35;

/** Width of the left drawer: golden-ratio fraction of the full horizontal screen width. */
export function goldenDrawerWidth(screenWidth: number): number {
  if (!Number.isFinite(screenWidth) || screenWidth <= 0) return 0;
  return Math.round(screenWidth * GOLDEN_RATIO);
}

/** Clamps the drawer's horizontal translation into [-drawerWidth, 0]. */
export function clampDrawerTranslateX(x: number, drawerWidth: number): number {
  if (!Number.isFinite(drawerWidth) || drawerWidth <= 0) return 0;
  const clamped = Math.min(0, Math.max(-drawerWidth, x));
  return clamped === 0 ? 0 : clamped;
}

/**
 * Decides whether a touch drag should be captured as a horizontal drawer swipe.
 * Only right swipes open a closed drawer and only left swipes close an open drawer,
 * while vertical list scrolling and pull-to-refresh pass through untouched.
 */
export function shouldCaptureDrawerGesture(input: {
  readonly isOpen: boolean;
  readonly dx: number;
  readonly dy: number;
}): boolean {
  const absX = Math.abs(input.dx);
  const absY = Math.abs(input.dy);
  if (absX <= DRAWER_GESTURE_MIN_DX || absX <= absY * DRAWER_GESTURE_DIRECTION_RATIO) {
    return false;
  }
  return input.isOpen ? input.dx < 0 : input.dx > 0;
}

/**
 * Decides whether releasing a drag settles the drawer open (true) or closed (false).
 * Fast flicks follow velocity; slower drags settle once past 25% of the travel distance.
 */
export function shouldSnapDrawerOpen(input: {
  readonly isOpen: boolean;
  readonly dx: number;
  readonly vx: number;
  readonly drawerWidth: number;
}): boolean {
  if (input.drawerWidth <= 0) return false;
  if (input.vx > DRAWER_VELOCITY_THRESHOLD) return true;
  if (input.vx < -DRAWER_VELOCITY_THRESHOLD) return false;
  const startX = input.isOpen ? 0 : -input.drawerWidth;
  const finalX = clampDrawerTranslateX(startX + input.dx, input.drawerWidth);
  const progress = 1 + finalX / input.drawerWidth;
  return input.isOpen ? progress > DRAWER_CLOSE_SNAP_RATIO : progress >= DRAWER_OPEN_SNAP_RATIO;
}
