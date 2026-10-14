import test from 'node:test';
import assert from 'node:assert/strict';
import { clampWidth, dragResult, readLayout, workspacePanels, WORKSPACE_MIN } from '../ui/src/state/panelLayout.js';

test('panel preferences recover from invalid storage and clamp persisted widths', () => {
  const defaults = readLayout('invalid');
  assert.equal(defaults.navigation.width, 200);
  assert.equal(defaults.inspector.collapsed, true);
  const saved = readLayout(JSON.stringify({ inspector: { width: 900, collapsed: false }, workers: { width: 20 }, navigation: { width: 'wide', collapsed: 'yes' } }));
  assert.equal(saved.inspector.width, 560);
  assert.equal(saved.inspector.collapsed, false);
  assert.equal(saved.workers.width, 240);
  assert.equal(saved.navigation.width, 200);
  assert.equal(saved.navigation.collapsed, false);
});

test('panel collapse requires dragging 48 pixels beyond the minimum', () => {
  assert.equal(dragResult('inspector', 273, 560).collapsed, false);
  assert.equal(dragResult('inspector', 272, 560).collapsed, true);
  assert.equal(dragResult('inspector', 700, 440).width, 440);
  assert.equal(clampWidth('navigation', -10), 176);
});

test('docked panels preserve the workspace minimum including panel gaps', () => {
  const preferences = readLayout(JSON.stringify({ workers: { width: 360, collapsed: false }, inspector: { width: 560, collapsed: false } }));
  const layout = workspacePanels(1100, ['workers', 'inspector'], preferences);
  assert.equal(layout.workers.overlay, false);
  assert.ok(1100 - layout.workers.width - layout.inspector.width - 24 >= WORKSPACE_MIN);
  assert.ok(layout.workers.width >= 240);
  assert.ok(layout.inspector.width >= 320);
  assert.equal(preferences.inspector.width, 560, 'temporary clamping must not overwrite the saved preference');
  const wide = workspacePanels(1600, ['workers', 'inspector'], preferences);
  assert.equal(wide.inspector.width, 560, 'preferred widths return in a larger window');
});

test('tight windows overlay secondary panels without changing collapse preferences', () => {
  const preferences = readLayout(JSON.stringify({ workers: { collapsed: false }, inspector: { collapsed: false } }));
  assert.equal(workspacePanels(1040, ['workers', 'inspector'], preferences).inspector.overlay, true);
  assert.equal(workspacePanels(1064, ['workers', 'inspector'], preferences).inspector.overlay, false);
  preferences.workers.collapsed = true;
  assert.equal(workspacePanels(820, ['workers', 'inspector'], preferences).inspector.overlay, false);
  assert.equal(preferences.inspector.collapsed, false);
  preferences.inspector.collapsed = true;
  assert.equal(workspacePanels(600, ['workers', 'inspector'], preferences).workers.overlay, false);
});
