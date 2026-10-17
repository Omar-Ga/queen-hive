// Adapter registry (Task 3): one explicit registration point for CLI runtimes.
//
// Each adapter owns its CLI flags, output parsing, model discovery, option
// validation, and result normalization. The core service owns scheduling,
// cancellation, snapshots, handoffs, auth, and run events. To add a runtime,
// add an adapter module exporting the contract below and register it here.
// No dynamic plugin loading: registration is explicit and in-repository.

import { agyAdapter, AGY_DEFAULT_MODEL } from './agy.js';
import { codexAdapter, CODEX_DEFAULT_MODEL } from './codex.js';
import { opencodeAdapter } from './opencode.js';
import { claudeAdapter } from './claude.js';

// Defaults of the two legacy discovery/coder workers.
export { AGY_DEFAULT_MODEL, CODEX_DEFAULT_MODEL };

const ADAPTERS = {
  agy: agyAdapter,
  codex: codexAdapter,
  opencode: opencodeAdapter,
  claude: claudeAdapter,
};

export function listAdapterIds() {
  return Object.keys(ADAPTERS);
}

export function isKnownAdapter(type) {
  return typeof type === 'string' && Object.hasOwn(ADAPTERS, type);
}

export function getAdapter(type) {
  return isKnownAdapter(type) ? ADAPTERS[type] : null;
}

export function getAdapterCommand(type) {
  const adapter = getAdapter(type);
  return adapter ? adapter.getCommand() : null;
}

export function getDefaultModel(type) {
  const adapter = getAdapter(type);
  if (!adapter) return '';
  return adapter.metadata().defaultModel || '';
}

// A stored thinking level in the adapter's own terms: '' when the adapter has
// no separate level or the value is not one of its levels.
export function normalizeWorkerEffort(type, value) {
  return getAdapter(type)?.normalizeEffort?.(value) || '';
}

// Shared worker-option validation. Returns an error string or null.
// Unknown types are rejected here; callers preserve stored values on read
// paths and only reject on save/submit paths.
// `modelOptional` lets a workflow be saved before its models are chosen;
// submission always validates with the model required.
export function validateWorkerConfig(worker, options = {}) {
  const name = worker?.name || 'Worker';
  const adapter = getAdapter(worker?.type);
  if (!adapter) {
    return `Worker '${name}' has invalid CLI type '${worker?.type}'. Must be ${listAdapterIds().join(', ')}.`;
  }
  return adapter.validate(
    { model: worker?.model, effort: worker?.effort, variant: worker?.variant },
    name,
    options,
  );
}

export function listAdapterMetadata() {
  return listAdapterIds().map((id) => ADAPTERS[id].metadata());
}

// Route model discovery through the adapter. Discovery failures throw
// adapter-local errors; callers must isolate them per adapter.
export async function listAdapterModels(type, opts = {}) {
  const adapter = getAdapter(type);
  if (!adapter) throw new Error(`Unknown worker CLI type: ${type}`);
  const command = opts.command || adapter.getCommand();
  return adapter.listModels({ ...opts, command });
}

// Route execution through the adapter without per-adapter branches in core.
// The resolved value is the normalized worker result
// { status: 'completed'|'blocked', result: string, handoff?: string|null }.
// Transport/protocol failures throw adapter-local errors.
export async function runAdapterWorker(type, ctx) {
  const adapter = getAdapter(type);
  if (!adapter) throw new Error(`Unknown worker CLI type: ${type}`);
  const command = ctx?.command || adapter.getCommand();
  return adapter.run({ ...ctx, command });
}
