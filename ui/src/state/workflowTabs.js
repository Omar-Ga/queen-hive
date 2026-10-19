// Pure workflow-tab helpers (slice 07).
//
// Plain JavaScript (no TypeScript syntax) so the same module is importable
// from the Vite UI and from `node --test` without any new dependency.
// All functions are side-effect free except the localStorage pair.

export const SELECTED_WORKFLOW_KEY = 'queen.selectedWorkflowId';

function idsOf(workflows) {
  return new Set((Array.isArray(workflows) ? workflows : []).map((w) => w && w.id));
}

// Resolve which workflow tab should be selected.
// Priority: saved selection (if it still exists) -> default -> first.
export function resolveSelectedWorkflowId(saved, workflows, defaultId) {
  const list = Array.isArray(workflows) ? workflows : [];
  if (list.length === 0) return null;
  const ids = idsOf(list);
  if (saved && ids.has(saved)) return saved;
  if (defaultId && ids.has(defaultId)) return defaultId;
  return list[0].id || null;
}

// Mount-safe resolution for the selection effect: while the collection has
// not loaded yet (empty list), the current/persisted selection is returned
// untouched. Resolving against an empty list would yield null and — via the
// persist effect — wipe the stored tab before context arrives, so a reload
// with a non-default tab selected would fall back to the default.
export function resolveLoadedSelection(current, saved, workflows, defaultId) {
  if (!Array.isArray(workflows) || workflows.length === 0) return current;
  return resolveSelectedWorkflowId(current || saved, workflows, defaultId);
}

// Suggest a blank-workflow name that cannot collide (case-insensitive).
export function suggestWorkflowName(existingNames) {
  const taken = new Set(
    (Array.isArray(existingNames) ? existingNames : [])
      .filter((n) => typeof n === 'string')
      .map((n) => n.trim().toLowerCase())
      .filter(Boolean)
  );
  if (!taken.has('untitled')) return 'Untitled';
  let n = 2;
  while (taken.has(`untitled ${n}`)) n += 1;
  return `Untitled ${n}`;
}

function str(value) {
  return typeof value === 'string' ? value : value == null ? '' : String(value);
}

// Reduce a ReactFlow canvas node to its persistent workflow fields only:
// ephemeral run overlays (status/result/handoff/error) and callbacks must
// never count as edits.
export function toDraftNode(node) {
  const data = (node && node.data) || {};
  return {
    id: str(node && node.id),
    name: str(data.name).trim(),
    type: str(data.type) || 'agy',
    model: str(data.model).trim(),
    effort: str(data.effort).trim().toLowerCase(),
    variant: str(data.variant).trim(),
    instructions: str(data.instructions),
    ending_prompt: str(data.ending_prompt),
    handoff_prompt: str(data.handoff_prompt),
    handoff_enabled: data.handoff_enabled !== false,
    context_sources: Array.isArray(data.context_sources) ? [...data.context_sources].sort() : [],
    skills: Array.isArray(data.skills) ? data.skills.map((s) => str(s)) : [],
    position: {
      x: Number.isFinite(node && node.position && node.position.x) ? node.position.x : 0,
      y: Number.isFinite(node && node.position && node.position.y) ? node.position.y : 0,
    },
  };
}

export function toDraftEdge(edge) {
  return {
    id: str(edge && (edge.id || `${edge.source}-${edge.target}`)),
    source: str(edge && edge.source),
    target: str(edge && edge.target),
    ...(edge?.kind === 'loop' ? { kind: 'loop', criteria: str(edge.criteria),
      max_passes: edge.max_passes ?? 3, acceptance_checks: edge.acceptance_checks || [] } : {}),
  };
}

function byId(a, b) {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export function toDraftAfterRun(entry) {
  const data = entry && entry.data ? entry.data : entry;
  return {
    id: str(entry && entry.id ? entry.id : data && data.id),
    name: str(data && data.name).trim(),
    type: str(data && data.type) || 'agy',
    model: str(data && data.model).trim(),
    effort: str(data && data.effort).trim().toLowerCase(),
    variant: str(data && data.variant).trim(),
    instructions: str(data && data.instructions),
    ending_prompt: str(data && data.ending_prompt),
    handoff_prompt: str(data && data.handoff_prompt),
    handoff_enabled: (data && data.handoff_enabled) !== false,
    skills: Array.isArray(data && data.skills) ? data.skills.map((s) => str(s)) : [],
    interval: Number.isInteger(data && data.interval) ? data.interval : Number(data && data.interval) || 1,
  };
}

// Stable signature of the editable canvas state for dirty comparison.
export function draftSignature(name, nodes, edges, afterRun = null, beforeRun = undefined) {
  const before = beforeRun === undefined ? {} : { before_run: toDraftBeforeRun(beforeRun) };
  const draftNodes = (Array.isArray(nodes) ? nodes : []).map(toDraftNode).sort(byId);
  const draftEdges = (Array.isArray(edges) ? edges : []).map(toDraftEdge).sort(byId);
  if (afterRun === null || afterRun === undefined) {
    return JSON.stringify({ ...before, name: str(name).trim(), nodes: draftNodes, edges: draftEdges });
  }
  const draftAfter = (Array.isArray(afterRun) ? afterRun : []).map(toDraftAfterRun).sort(byId);
  return JSON.stringify({ ...before, name: str(name).trim(), nodes: draftNodes, edges: draftEdges, after_run: draftAfter });
}

function savedNodeShape(node) {
  return {
    id: str(node && node.id),
    name: str(node && node.name).trim(),
    type: str(node && node.type) || 'agy',
    model: str(node && node.model).trim(),
    effort: str(node && node.effort).trim().toLowerCase(),
    variant: str(node && node.variant).trim(),
    instructions: str(node && node.instructions),
    ending_prompt: str(node && node.ending_prompt),
    handoff_prompt: str(node && node.handoff_prompt),
    handoff_enabled: (node && node.handoff_enabled) !== false,
    context_sources: Array.isArray(node?.context_sources) ? [...node.context_sources].sort() : [],
    skills: Array.isArray(node && node.skills) ? node.skills.map((s) => str(s)) : [],
    position: {
      x: Number.isFinite(node && node.position && node.position.x) ? node.position.x : 0,
      y: Number.isFinite(node && node.position && node.position.y) ? node.position.y : 0,
    },
  };
}

// True when the canvas draft differs from the last-saved workflow definition.
export function isWorkflowDirty(savedWorkflow, draftName, draftNodes, draftEdges, draftAfterRun = null, draftBeforeRun = undefined) {
  if (!savedWorkflow) return false;
  const savedNodes = (Array.isArray(savedWorkflow.nodes) ? savedWorkflow.nodes : [])
    .map(savedNodeShape)
    .sort(byId);
  const savedEdges = (Array.isArray(savedWorkflow.edges) ? savedWorkflow.edges : [])
    .map(toDraftEdge)
    .sort(byId);
  if (draftAfterRun === null || draftAfterRun === undefined) {
    const savedKey = JSON.stringify({
      ...(draftBeforeRun === undefined ? {} : { before_run: toDraftBeforeRun(savedWorkflow.before_run) }),
      name: str(savedWorkflow.name).trim(),
      nodes: savedNodes,
      edges: savedEdges,
    });
    return savedKey !== draftSignature(draftName, draftNodes, draftEdges, draftAfterRun, draftBeforeRun);
  }
  const savedAfter = (Array.isArray(savedWorkflow.after_run) ? savedWorkflow.after_run : [])
    .map((n) => ({
      id: str(n && n.id),
      name: str(n && n.name).trim(),
      type: str(n && n.type) || 'agy',
      model: str(n && n.model).trim(),
      effort: str(n && n.effort).trim().toLowerCase(),
      variant: str(n && n.variant).trim(),
      instructions: str(n && n.instructions),
      ending_prompt: str(n && n.ending_prompt),
      handoff_prompt: str(n && n.handoff_prompt),
      handoff_enabled: (n && n.handoff_enabled) !== false,
      skills: Array.isArray(n && n.skills) ? n.skills.map((s) => str(s)) : [],
      interval: Number.isInteger(n && n.interval) ? n.interval : 1,
    }))
    .sort(byId);
  const savedKey = JSON.stringify({
    ...(draftBeforeRun === undefined ? {} : { before_run: toDraftBeforeRun(savedWorkflow.before_run) }),
    name: str(savedWorkflow.name).trim(),
    nodes: savedNodes,
    edges: savedEdges,
    after_run: savedAfter,
  });
  return savedKey !== draftSignature(draftName, draftNodes, draftEdges, draftAfterRun, draftBeforeRun);
}

// True when a job's live status belongs on the given workflow tab.
// Jobs carry frozen workflow_id (slice 06); legacy jobs without one only
// animate the default tab so identically named workers elsewhere stay idle.
export function isJobForWorkflow(job, workflowId, isDefault) {
  if (!job || !workflowId) return false;
  if (job.workflow_id) return job.workflow_id === workflowId;
  return Boolean(isDefault);
}

// Frozen label for run history: survives later workflow renames because it
// reads the job snapshot, never the live workflow collection.
export function workflowLabel(job) {
  const name = job && typeof job.workflow_name === 'string' ? job.workflow_name.trim() : '';
  return name || 'unknown workflow';
}

export function loadSelectedWorkflowId() {
  try {
    const value = window.localStorage.getItem(SELECTED_WORKFLOW_KEY);
    return value && value.trim() ? value : null;
  } catch {
    return null;
  }
}

export function persistSelectedWorkflowId(id) {
  // Never wipe storage on a transient null (e.g. pre-load): the last
  // meaningful selection is always a better reload candidate, and stale ids
  // are already ignored by the resolvers above.
  if (!id) return;
  try {
    window.localStorage.setItem(SELECTED_WORKFLOW_KEY, id);
  } catch {
    // Storage unavailable (private mode, etc.): selection just won't persist.
  }
}

// Chain order follows forward connections, independently of node positions.
export function forwardChainIds(nodes, edges) {
  const ids = nodes.map((node) => node.id);
  const forward = edges.filter((edge) => edge.kind !== 'loop');
  const next = new Map();
  const incoming = new Set();
  for (const edge of forward) {
    if (!ids.includes(edge.source) || !ids.includes(edge.target) || edge.source === edge.target || next.has(edge.source) || incoming.has(edge.target)) return [];
    next.set(edge.source, edge.target); incoming.add(edge.target);
  }
  const starts = ids.filter((id) => !incoming.has(id));
  if (starts.length !== 1) return [];
  const ordered = [];
  let id = starts[0];
  while (id && !ordered.includes(id)) { ordered.push(id); id = next.get(id); }
  return !id && ordered.length === ids.length ? ordered : [];
}

export function validateLoopAndContext(nodes, edges) {
  const order = forwardChainIds(nodes, edges);
  if (nodes.length && !order.length) return 'Connect workers into a single forward chain before configuring a loop or additional context.';
  const loops = edges.filter((edge) => edge.kind === 'loop');
  if (loops.length > 1) return 'Only one repair loop is supported.';
  for (const edge of loops) {
    if (!order.includes(edge.source) || !order.includes(edge.target) || order.indexOf(edge.source) <= order.indexOf(edge.target)) return 'A repair loop must connect a later worker to an earlier worker.';
    if (!edge.criteria?.trim()) return 'Repair loop acceptance criteria are required.';
    if (!Number.isSafeInteger(edge.max_passes) || edge.max_passes < 1) return 'Total passes must be a positive safe integer.';
    if (!Array.isArray(edge.acceptance_checks)) return 'Loop checks must be an array.';
  }
  for (const node of nodes) {
    const data = node.data || node;
    const sources = data.context_sources || [];
    if (!Array.isArray(sources) || new Set(sources).size !== sources.length) return 'Additional context sources must be unique worker IDs.';
    for (const id of sources) {
      const source = nodes.find((other) => other.id === id);
      if (!source || order.indexOf(id) >= order.indexOf(node.id)) return `Worker '${data.name}' has a missing or later context source.`;
      if ((source.data || source).handoff_enabled === false) return `Context source '${(source.data || source).name}' has handoff disabled.`;
    }
  }
  return null;
}

export function toDraftBeforeRun(worker) {
  if (!worker) return null;
  const { interval, handoff_enabled, ...fields } = toDraftAfterRun(worker);
  const data = worker.data ? worker.data : worker;
  return { ...fields, required: data.required === true };
}
