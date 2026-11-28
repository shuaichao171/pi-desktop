import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  GOLDEN_RATIO,
  clampDrawerTranslateX,
  goldenDrawerWidth,
  shouldCaptureDrawerGesture,
  shouldSnapDrawerOpen,
} from '../apps/mobile/src/components/projectDrawerModel.ts';

test('goldenDrawerWidth computes the golden-section share of screen width', () => {
  assert.ok(Math.abs(GOLDEN_RATIO - 0.6180339887) < 1e-9);
  assert.equal(goldenDrawerWidth(360), Math.round(360 * GOLDEN_RATIO));
  assert.equal(goldenDrawerWidth(412), Math.round(412 * GOLDEN_RATIO));
  assert.equal(goldenDrawerWidth(0), 0);
  assert.equal(goldenDrawerWidth(-100), 0);
  assert.equal(goldenDrawerWidth(Number.NaN), 0);
});

test('clampDrawerTranslateX keeps the drawer within [-drawerWidth, 0]', () => {
  assert.equal(clampDrawerTranslateX(-500, 240), -240);
  assert.equal(clampDrawerTranslateX(-100, 240), -100);
  assert.equal(clampDrawerTranslateX(50, 240), 0);
  assert.equal(clampDrawerTranslateX(-10, 0), 0);
});

test('shouldCaptureDrawerGesture captures right swipes when closed and left swipes when open', () => {
  // Closed: right swipe captures, left swipe / tap / vertical scroll pass through.
  assert.equal(shouldCaptureDrawerGesture({ isOpen: false, dx: 24, dy: 4 }), true);
  assert.equal(shouldCaptureDrawerGesture({ isOpen: false, dx: -24, dy: 4 }), false);
  assert.equal(shouldCaptureDrawerGesture({ isOpen: false, dx: 8, dy: 0 }), false);
  assert.equal(shouldCaptureDrawerGesture({ isOpen: false, dx: 20, dy: 20 }), false);
  assert.equal(shouldCaptureDrawerGesture({ isOpen: false, dx: 4, dy: 40 }), false);

  // Open: left swipe captures, right swipe / tap / vertical scroll pass through.
  assert.equal(shouldCaptureDrawerGesture({ isOpen: true, dx: -24, dy: 4 }), true);
  assert.equal(shouldCaptureDrawerGesture({ isOpen: true, dx: 24, dy: 4 }), false);
  assert.equal(shouldCaptureDrawerGesture({ isOpen: true, dx: -8, dy: 0 }), false);
  assert.equal(shouldCaptureDrawerGesture({ isOpen: true, dx: -20, dy: 20 }), false);
});

test('shouldSnapDrawerOpen respects fling velocity and 25% distance threshold', () => {
  const width = 240;

  // Opening from closed
  assert.equal(shouldSnapDrawerOpen({ isOpen: false, dx: 20, vx: 0.6, drawerWidth: width }), true);
  assert.equal(shouldSnapDrawerOpen({ isOpen: false, dx: 200, vx: -0.6, drawerWidth: width }), false);
  assert.equal(shouldSnapDrawerOpen({ isOpen: false, dx: 60, vx: 0, drawerWidth: width }), true);
  assert.equal(shouldSnapDrawerOpen({ isOpen: false, dx: 40, vx: 0, drawerWidth: width }), false);

  // Closing from open
  assert.equal(shouldSnapDrawerOpen({ isOpen: true, dx: -20, vx: -0.6, drawerWidth: width }), false);
  assert.equal(shouldSnapDrawerOpen({ isOpen: true, dx: -200, vx: 0.6, drawerWidth: width }), true);
  assert.equal(shouldSnapDrawerOpen({ isOpen: true, dx: -60, vx: 0, drawerWidth: width }), false);
  assert.equal(shouldSnapDrawerOpen({ isOpen: true, dx: -40, vx: 0, drawerWidth: width }), true);
});
