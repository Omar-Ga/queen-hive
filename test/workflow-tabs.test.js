// Focused slice-07 checks for the pure workflow-tab helpers.
// No new dependency: node:test + node:assert only.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  SELECTED_WORKFLOW_KEY,
  forwardChainIds,
  validateLoopAndContext,
  toDraftEdge,
  draftSignature,
  isJobForWorkflow,
  isWorkflowDirty,
  persistSelectedWorkflowId,
  resolveLoadedSelection,
  resolveSelectedWorkflowId,
  suggestWorkflowName,
  workflowLabel,
} from '../ui/src/state/workflowTabs.js';

const workflows = [
  { id: 'wf-a', name: 'Alpha' },
  { id: 'wf-b', name: 'Beta' },
];

it('before-run edits participate in dirty guards and ignore execution overlays', () => {
  const before = { id: 'gate', name: 'Gate', type: 'codex', model: 'custom', instructions: 'USER PURPOSE', skills: ['one'] };
  const saved = { name: 'Workflow', nodes: [], edges: [], after_run: [], before_run: before };
  assert.equal(isWorkflowDirty(saved, saved.name, [], [], [], before), false);
  assert.equal(isWorkflowDirty(saved, saved.name, [], [], [], { ...before, instructions: 'CHANGED' }), true);
  assert.equal(isWorkflowDirty(saved, saved.name, [], [], [], null), true);
  assert.equal(isWorkflowDirty(saved, saved.name, [], [], null, before), false);
  assert.equal(isWorkflowDirty(saved, saved.name, [], [], null, null), true);
  assert.equal(draftSignature(saved.name, [], [], [], before), draftSignature(saved.name, [], [], [], { ...before, status: 'running', result: 'REPORT' }));
});

describe('resolveSelectedWorkflowId', () => {
  it('prefers the saved selection when it still exists', () => {
    assert.equal(resolveSelectedWorkflowId('wf-b', workflows, 'wf-a'), 'wf-b');
  });
  it('falls back to the default, then the first workflow', () => {
    assert.equal(resolveSelectedWorkflowId('gone', workflows, 'wf-a'), 'wf-a');
    assert.equal(resolveSelectedWorkflowId(null, workflows, 'gone'), 'wf-a');
    assert.equal(resolveSelectedWorkflowId(null, [{ id: 'only', name: 'Only' }], null), 'only');
  });
  it('returns null for an empty collection', () => {
    assert.equal(resolveSelectedWorkflowId('wf-a', [], 'wf-a'), null);
  });
});

describe('suggestWorkflowName', () => {
  it('uses Untitled when free and numbers upwards case-insensitively', () => {
    assert.equal(suggestWorkflowName([]), 'Untitled');
    assert.equal(suggestWorkflowName(['Alpha']), 'Untitled');
    assert.equal(suggestWorkflowName(['Untitled']), 'Untitled 2');
    assert.equal(suggestWorkflowName(['UNTITLED', 'untitled 2']), 'Untitled 3');
  });
});

function canvasNode(overrides = {}) {
  return {
    id: 'w1',
    position: { x: 180, y: 140 },
    data: {
      name: 'Scout',
      type: 'agy',
      model: 'gemini-3.8-flash-low',
      effort: '',
      variant: '',
      instructions: 'Do things.',
      ending_prompt: '',
      handoff_prompt: '',
      handoff_enabled: true,
      skills: [],
      status: 'idle',
      ...overrides,
    },
  };
}

const saved = {
  id: 'wf-a',
  name: 'Alpha',
  nodes: [
    {
      id: 'w1', name: 'Scout', type: 'agy', model: 'gemini-3.8-flash-low',
      effort: '', variant: '', instructions: 'Do things.',
      ending_prompt: '', handoff_prompt: '', handoff_enabled: true,
      skills: [], position: { x: 180, y: 140 },
    },
  ],
  edges: [],
};

describe('isWorkflowDirty', () => {
  it('is clean for an identical draft', () => {
    assert.equal(isWorkflowDirty(saved, 'Alpha', [canvasNode()], []), false);
  });
  it('detects name, content, and position edits', () => {
    assert.equal(isWorkflowDirty(saved, 'Alpha 2', [canvasNode()], []), true);
    assert.equal(
      isWorkflowDirty(saved, 'Alpha', [canvasNode({ instructions: 'Changed.' })], []),
      true
    );
    assert.equal(
      isWorkflowDirty(saved, 'Alpha', [{ ...canvasNode(), position: { x: 999, y: 140 } }], []),
      true
    );
  });
  it('ignores ephemeral run overlays', () => {
    const withRun = canvasNode({ status: 'running', result: 'r', handoff: 'h', error: 'e' });
    assert.equal(isWorkflowDirty(saved, 'Alpha', [withRun], []), false);
    assert.equal(draftSignature('Alpha', [withRun], []), draftSignature('Alpha', [canvasNode()], []));
  });
  it('is never dirty without a saved workflow', () => {
    assert.equal(isWorkflowDirty(null, 'Alpha', [canvasNode()], []), false);
  });
});

describe('isJobForWorkflow', () => {
  it('matches on frozen workflow_id only', () => {
    assert.equal(isJobForWorkflow({ workflow_id: 'wf-a' }, 'wf-a', false), true);
    assert.equal(isJobForWorkflow({ workflow_id: 'wf-a' }, 'wf-b', true), false);
  });
  it('routes legacy jobs without an id to the default tab', () => {
    assert.equal(isJobForWorkflow({ workflow_id: null }, 'wf-a', true), true);
    assert.equal(isJobForWorkflow({}, 'wf-a', false), false);
    assert.equal(isJobForWorkflow(null, 'wf-a', true), false);
  });
});

describe('workflowLabel', () => {
  it('uses the frozen snapshot name and survives renames', () => {
    assert.equal(workflowLabel({ workflow_name: 'Old Name' }), 'Old Name');
    assert.equal(workflowLabel({ workflow_name: '  ' }), 'unknown workflow');
    assert.equal(workflowLabel({}), 'unknown workflow');
    assert.equal(workflowLabel(null), 'unknown workflow');
  });
});

describe('reload tab persistence (regression)', () => {
  it('keeps a persisted non-default tab across the empty-then-loaded sequence', () => {
    // Mount: collection not yet loaded — selection must survive untouched.
    let selected = resolveLoadedSelection('wf-b', 'wf-b', [], 'wf-a');
    assert.equal(selected, 'wf-b');
    // Context arrives: the stored tab exists, so it stays selected.
    selected = resolveLoadedSelection(selected, 'wf-b', workflows, 'wf-a');
    assert.equal(selected, 'wf-b');
  });
  it('still falls back once loaded when the saved tab is gone', () => {
    assert.equal(resolveLoadedSelection('gone', 'gone', workflows, 'wf-a'), 'wf-a');
    assert.equal(resolveLoadedSelection(null, null, workflows, 'wf-a'), 'wf-a');
  });
  it('never wipes storage on a transient null selection', () => {
    const store = new Map([[SELECTED_WORKFLOW_KEY, 'wf-b']]);
    const realWindow = globalThis.window;
    globalThis.window = {
      localStorage: {
        getItem: (k) => (store.has(k) ? store.get(k) : null),
        setItem: (k, v) => { store.set(k, String(v)); },
        removeItem: (k) => { store.delete(k); },
      },
    };
    try {
      persistSelectedWorkflowId(null);
      assert.equal(store.get(SELECTED_WORKFLOW_KEY), 'wf-b');
      persistSelectedWorkflowId('wf-a');
      assert.equal(store.get(SELECTED_WORKFLOW_KEY), 'wf-a');
    } finally {
      if (realWindow === undefined) delete globalThis.window;
      else globalThis.window = realWindow;
    }
  });
});

describe('repair loop and context draft preservation', () => {
  it('tracks loop criteria, limits, checks and extra sources as edits', () => {
    const node = canvasNode({ context_sources: ['planner'] });
    const edge = { id: 'repair', source: 'reviewer', target: 'coder', kind: 'loop', criteria: 'Works', max_passes: 3, acceptance_checks: [] };
    const baseline = draftSignature('Alpha', [node], [edge]);
    assert.notEqual(baseline, draftSignature('Alpha', [node], [{ ...edge, criteria: 'New criteria' }]));
    assert.notEqual(baseline, draftSignature('Alpha', [node], [{ ...edge, max_passes: 4 }]));
    assert.notEqual(baseline, draftSignature('Alpha', [node], [{ ...edge, acceptance_checks: [{ id: 'check', type: 'git_diff_clean', config: {} }] }]));
    assert.notEqual(baseline, draftSignature('Alpha', [canvasNode({ context_sources: [] })], [edge]));
  });
});


describe('forward chain order and repair loop validation', () => {
  const nodes = [
    { id: 'reviewer', data: { name: 'Reviewer', context_sources: ['planner'] }, position: { x: 0, y: 0 } },
    { id: 'planner', data: { name: 'Planner' }, position: { x: 999, y: 0 } },
    { id: 'coder', data: { name: 'Coder' }, position: { x: -999, y: 0 } },
  ];
  const forward = [{ id: 'pc', source: 'planner', target: 'coder' }, { id: 'cr', source: 'coder', target: 'reviewer' }];
  const loop = { id: 'repair', source: 'reviewer', target: 'coder', kind: 'loop', criteria: 'Pass checks', max_passes: 3, acceptance_checks: [] };
  it('follows edges independently of positions, preserves loop metadata', () => {
    assert.deepEqual(forwardChainIds(nodes, [...forward, loop]), ['planner', 'coder', 'reviewer']);
    assert.equal(validateLoopAndContext(nodes, [...forward, loop]), null);
    assert.deepEqual(toDraftEdge({ ...loop, data: { onConfigure() {} } }), loop);
    assert.equal(validateLoopAndContext(nodes, [...forward, { ...loop, max_passes: 101 }]), null);
    const evaluatorOff = nodes.map((node) => node.id === 'reviewer' ? { ...node, data: { ...node.data, handoff_enabled: false } } : node);
    assert.equal(validateLoopAndContext(evaluatorOff, [...forward, loop]), null);
  });
  it('rejects invalid loop limits, forward loops, extra loops and unavailable context', () => {
    assert.match(validateLoopAndContext(nodes, [...forward, { ...loop, max_passes: Number.MAX_SAFE_INTEGER + 1 }]), /positive safe integer/);
    assert.match(validateLoopAndContext(nodes, [...forward, { ...loop, source: 'coder', target: 'reviewer' }]), /later worker/);
    assert.match(validateLoopAndContext(nodes, [...forward, loop, { ...loop, id: 'again' }]), /Only one/);
    const disabled = nodes.map((node) => node.id === 'planner' ? { ...node, data: { ...node.data, handoff_enabled: false } } : node);
    assert.match(validateLoopAndContext(disabled, forward), /handoff disabled/);
    const later = nodes.map((node) => node.id === 'coder' ? { ...node, data: { ...node.data, context_sources: ['reviewer'] } } : node);
    assert.match(validateLoopAndContext(later, forward), /missing or later/);
  });
});
