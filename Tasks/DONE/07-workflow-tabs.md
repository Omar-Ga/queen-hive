# 07 — Edit saved workflows in tabs

## Goal

Let users create, rename, save, and switch between workflow canvases in the UI, with a visible default workflow.

## Dependencies

Requires slice 06's workflow collection, stable IDs, and default-selection API.

## Plan

1. Add a workflow tab bar to the canvas. Each tab loads its own saved nodes, edges, name, and worker settings; the selected tab persists across reloads when that workflow still exists.
2. Keep the existing manual Save workflow action. Mark unsaved changes and ask whether to save, discard, or stay when switching or deleting a dirty tab. Create a new blank workflow without overwriting another tab.
3. Provide rename, delete, and Set as default actions. Mark the default tab clearly. Enforce the server's unique-name and deletion rules with actionable UI errors.
4. Show the selected workflow's own worker status only. A job from another workflow must not animate identically named worker nodes. Label each run in history with its saved workflow name and retain the label after a rename.

## Acceptance criteria

- Multiple named tabs survive reload, and switching tabs restores each canvas independently.
- Editing one workflow does not change another; unsaved changes are never silently lost on tab switch or deletion.
- The UI can change the default, and the default marker agrees with what an unspecified CLI submission will run.
- Run history identifies the workflow used, and live status does not appear on another workflow's nodes.

## Verification

- Add focused UI/state checks for tab switching, dirty state, default display, and workflow-specific run status where the existing test setup supports them.
- Manually create two workflows with a shared worker ID, save and reload both, change the default, and inspect a run from each.
- Run `npm test` and `npm run build`.
