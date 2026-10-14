export const PANEL_LIMITS = {
  navigation: { min: 176, max: 240, initial: 200, collapsed: false },
  workers: { min: 240, max: 360, initial: 280, collapsed: true },
  inspector: { min: 320, max: 560, initial: 380, collapsed: true },
  runs: { min: 260, max: 420, initial: 310, collapsed: false },
};
export const LAYOUT_KEY = 'queen.layout.v1';
export const WORKSPACE_MIN = 480;
export const COLLAPSE_DISTANCE = 48;

export function clampWidth(id, width, maximum = PANEL_LIMITS[id].max) {
  const limits = PANEL_LIMITS[id];
  return Math.max(limits.min, Math.min(limits.max, maximum, Number.isFinite(width) ? width : limits.initial));
}

export function readLayout(raw) {
  let saved;
  try { saved = JSON.parse(raw || '{}'); } catch { saved = {}; }
  return Object.fromEntries(Object.entries(PANEL_LIMITS).map(([id, limits]) => [id, {
    width: clampWidth(id, saved?.[id]?.width),
    collapsed: typeof saved?.[id]?.collapsed === 'boolean' ? saved[id].collapsed : limits.collapsed,
  }]));
}

export function dragResult(id, rawWidth, maximum) {
  return { width: clampWidth(id, rawWidth, maximum), collapsed: rawWidth <= PANEL_LIMITS[id].min - COLLAPSE_DISTANCE };
}

// Allocate minimums first, then preferred widths, keeping the canvas usable.
export function workspacePanels(availableWidth, ids, preferences) {
  const open = ids.filter((id) => !preferences[id].collapsed);
  const gaps = open.length * 12;
  const minimums = open.reduce((sum, id) => sum + PANEL_LIMITS[id].min, 0);
  const overlay = availableWidth < WORKSPACE_MIN + minimums + gaps;
  let remaining = Math.max(0, availableWidth - WORKSPACE_MIN - gaps);
  return Object.fromEntries(ids.map((id) => {
    const otherMinimums = open.filter((other) => ids.indexOf(other) > ids.indexOf(id))
      .reduce((sum, other) => sum + PANEL_LIMITS[other].min, 0);
    const maximum = overlay ? Math.min(PANEL_LIMITS[id].max, Math.max(PANEL_LIMITS[id].min, availableWidth - 24))
      : Math.min(PANEL_LIMITS[id].max, remaining - otherMinimums);
    const width = clampWidth(id, preferences[id].width, maximum);
    if (!preferences[id].collapsed) remaining -= width;
    return [id, { width, maximum: Math.max(PANEL_LIMITS[id].min, maximum), overlay }];
  }));
}
