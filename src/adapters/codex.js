import { resolveWorkerCompletion } from './completion.js';
import { describeStop, killProcessTree, superviseWorker } from '../proc.js';
import { aggregateUsageSamples } from '../usage.js';
import { trackSession } from './session.js';
import { execCli, spawnCli } from '../platform.js';
// Codex wraps provider errors as JSON text inside the event message; keep the
// innermost human message, capped.
function readableError(text) {
  let message = text;
  try { const parsed = JSON.parse(text); message = parsed?.error?.message || parsed?.message || text; } catch { /* plain text */ }
  return String(message).slice(0, 500);
}

export const CODEX_DEFAULT_MODEL = 'gpt-6-luna';
export const CODEX_DEFAULT_EFFORT = 'medium';
export const CODEX_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

export function getCodexCommand() {
  return process.env.QUEEN_CODEX_PATH || 'codex';
}

export function normalizeEffort(value) {
  const normalized = String(value || '').trim().toLowerCase();
  return CODEX_EFFORTS.includes(normalized) ? normalized : null;
}

export function resolveCodexEffort(worker) {
  return normalizeEffort(worker?.effort) || CODEX_DEFAULT_EFFORT;
}

export function codexMetadata() {
  return {
    id: 'codex',
    label: 'Codex',
    cli: 'codex',
    origin: 'OpenAI CLI',
    install: 'npm install -g @openai/codex',
    signIn: 'run `codex login`',
    defaultModel: CODEX_DEFAULT_MODEL,
    modelFormat: 'any',
    supportsEffort: true,
    effortLevels: [...CODEX_EFFORTS],
    defaultEffort: CODEX_DEFAULT_EFFORT,
    supportsResume: true,
    supportsVariant: false,
    modelPicker: 'list+custom',
  };
}

export function validateCodexWorker({ model, effort, variant } = {}, workerName = 'Worker', { modelOptional = false } = {}) {
  const blankModel = typeof model !== 'string' || !model.trim();
  if (blankModel && !(modelOptional && (model === undefined || model === null || typeof model === 'string'))) {
    return `Worker '${workerName}' must specify a model ID.`;
  }
  if (effort !== undefined && effort !== null && String(effort).trim() !== '' && !normalizeEffort(effort)) {
    return `Worker '${workerName}' has invalid thinking level '${effort}'. Must be one of: ${CODEX_EFFORTS.join(', ')}.`;
  }
  if (variant !== undefined && variant !== null && String(variant).trim() !== '') {
    return `Worker '${workerName}' uses the Codex adapter, which does not support an OpenCode variant. Remove variant or switch to the OpenCode adapter.`;
  }
  return null;
}

export function parseCodexModelsOutput(output) {
  const data = JSON.parse(String(output || ''));
  const list = Array.isArray(data.models) ? data.models : data;
  if (!Array.isArray(list)) throw new Error('Codex model catalog was not a list.');
  const models = [];
  const seen = new Set();
  for (const entry of list) {
    const id = typeof entry === 'string' ? entry : entry?.slug || entry?.id || entry?.name;
    if (!id || typeof id !== 'string' || seen.has(id)) continue;
    const visibility = typeof entry === 'object' ? entry?.visibility : undefined;
    if (visibility && visibility !== 'list') continue;
    seen.add(id);
    const label = typeof entry === 'object' && entry?.display_name ? String(entry.display_name) : id;
    const rawLevels = typeof entry === 'object' && Array.isArray(entry?.supported_reasoning_levels)
      ? entry.supported_reasoning_levels
      : [];
    const efforts = [];
    for (const level of rawLevels) {
      const effort = normalizeEffort(typeof level === 'string' ? level : level?.effort);
      if (effort && !efforts.includes(effort)) efforts.push(effort);
    }
    const default_effort = normalizeEffort(typeof entry === 'object' ? entry?.default_reasoning_level : null)
      || (efforts.includes(CODEX_DEFAULT_EFFORT) ? CODEX_DEFAULT_EFFORT : efforts[0] || CODEX_DEFAULT_EFFORT);
    if (!efforts.includes(default_effort)) efforts.push(default_effort);
    models.push({ id, label, default_effort, efforts });
  }
  return models;
}

export async function listCodexModels({ command, timeoutMs } = {}) {
  const cmd = command || getCodexCommand();
  const timeout = timeoutMs ?? 15_000;
  try {
    const { stdout } = await execCli(cmd, ['debug', 'models'], { timeout });
    const models = parseCodexModelsOutput(stdout);
    if (models.length === 0) throw new Error('Codex reported no models.');
    return models;
  } catch (error) {
    // Fall back to the bundled catalog shipped with the binary (offline-safe).
    const { stdout } = await execCli(cmd, ['debug', 'models', '--bundled'], { timeout });
    const models = parseCodexModelsOutput(stdout);
    if (models.length === 0) throw error;
    return models;
  }
}

// Describes a finished tool item for the transcript. Real `exec --json` items:
// command_execution {command, aggregated_output, exit_code, status},
// file_change {changes: [{path, kind}], status}, mcp_tool_call {server, tool,
// arguments, result, error, status}, web_search {query}.
function codexToolDetails(item) {
  const json = (value) => (typeof value === 'string' ? value : JSON.stringify(value));
  const parts = [];
  if (item.type === 'command_execution') {
    if (item.command) parts.push(`Arguments:\n${item.command}`);
    if (item.aggregated_output) parts.push(`Output:\n${item.aggregated_output}`);
  } else if (item.type === 'file_change') {
    const changes = Array.isArray(item.changes) ? item.changes : [];
    parts.push(`Arguments:\n${changes.map((change) => `${change.kind || 'update'} ${change.path}`).join('\n')}`);
  } else if (item.type === 'mcp_tool_call') {
    if (item.arguments !== undefined) parts.push(`Arguments:\n${json(item.arguments)}`);
    const output = item.error?.message || item.error || item.result;
    if (output !== undefined && output !== null) parts.push(`Output:\n${json(output)}`);
  } else if (item.type === 'web_search') {
    parts.push(`Arguments:\n${item.query || ''}`);
  }
  if (item.status) parts.push(`Status: ${item.status}`);
  if (Number.isInteger(item.exit_code)) parts.push(`Exit code: ${item.exit_code}`);
  return parts.join('\n\n') || JSON.stringify(item);
}

const CODEX_TOOL_ITEMS = new Set(['command_execution', 'file_change', 'mcp_tool_call', 'web_search']);

export function runCodex({ command, cwd, model, effort, prompt, schemaPath, timeoutMs, timeoutLabel, onActivity, onDiagnostic, onUsage, onTranscript, onSpawn, env, resumeSessionId, onSession, getRecordedResult, completionMode, stderrPath }) {
  return new Promise((resolve, reject) => {
    let child;
    const reasoningEffort = String(effort || CODEX_DEFAULT_EFFORT).trim().toLowerCase() || CODEX_DEFAULT_EFFORT;
    try {
      const args = ['exec', '--sandbox', 'danger-full-access'];
      if (resumeSessionId) args.push('resume');
      args.push('--skip-git-repo-check', '--json', '--model', model || CODEX_DEFAULT_MODEL, '--config', `model_reasoning_effort=${reasoningEffort}`, ...(!getRecordedResult ? ['--output-schema', schemaPath] : []));
      if (resumeSessionId) args.push(resumeSessionId);
      args.push('-');
      child = spawnCli(command, args, { cwd, env: env || process.env, shell: false, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
      onSpawn?.(child);
    } catch (error) {
      reject(new Error(`Could not start Codex: ${error.message}`));
      return;
    }
    let lineBuffer = '';
    let finalText = null;
    let protocolError = null;
    let streamError = null;
    const session = trackSession({ resumeSessionId, onSession, stop: () => killProcessTree(child, 'SIGTERM') });
    const usageSamples = [];
    const MAX_CODEX_EVENT_LINE = 1_000_000;
    let stderrBytes = 0;
    let timedOut = false;
    const timeout = superviseWorker(child, { timeoutMs, onTimeout: (reason) => { timedOut = reason; }, stderrPath });
    const consumeLine = (line) => {
      if (!line.trim()) return;
      if (Buffer.byteLength(line) > MAX_CODEX_EVENT_LINE) { protocolError = 'Codex emitted an oversized JSON event.'; return; }
      let event;
      try { event = JSON.parse(line); }
      catch { protocolError = 'Codex emitted malformed JSON event output.'; return; }
      if (event.type === 'thread.started') {
        session.observe(event.thread_id);
      } else if (event.type === 'turn.completed') {
        // Usage of this turn only, also on a resumed thread.
        if (event.usage && typeof event.usage === 'object') usageSamples.push({ value: event.usage, scope: 'per-request', source: 'codex-turn-usage', sampleId: `turn-${usageSamples.length}` });
      } else if (event.type === 'turn.failed' || event.type === 'error') {
        streamError = event.error?.message || event.message || 'Native turn failed.';
      } else if (event.type === 'item.completed' && event.item) {
        const item = event.item;
        if (item.type === 'agent_message' && typeof item.text === 'string') {
          finalText = item.text;
          onTranscript?.({ kind: 'message', role: 'assistant', content: item.text });
          onActivity?.({ kind: 'step' });
        } else if (item.type === 'reasoning' && typeof item.text === 'string' && item.text.trim()) {
          onTranscript?.({ kind: 'reasoning', role: 'assistant', content: item.text });
          onActivity?.({ kind: 'step' });
        } else if (CODEX_TOOL_ITEMS.has(item.type)) {
          onTranscript?.({ kind: 'tool', role: 'tool', tool: item.type === 'mcp_tool_call' && item.tool ? item.tool : item.type, content: codexToolDetails(item), collapsed: true });
          onActivity?.({ kind: 'tool', tool: item.type });
          onDiagnostic?.({ kind: 'tool', tool: item.type, bytes: Buffer.byteLength(line) });
        } else if (item.type === 'error' && item.message) {
          onTranscript?.({ kind: 'error', role: 'status', content: item.message });
        }
      }
    };
    const flushUsage = () => {
      const usage = aggregateUsageSamples(usageSamples, { adapter: 'codex', model, provider: 'openai', sessionId: session.id, accounting_scope: 'execution', source: 'codex-turn-usage' });
      if (usage) onUsage?.(session.error?.code === 'session_mismatch'
        ? { ...usage, accounting_scope: 'unknown', identity_consistent: false, trusted: false, complete: false } : usage);
    };
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      lineBuffer += chunk;
      if (Buffer.byteLength(lineBuffer) > MAX_CODEX_EVENT_LINE && !lineBuffer.includes('\n')) {
        protocolError = 'Codex emitted an oversized JSON event.';
        lineBuffer = '';
        return;
      }
      const lines = lineBuffer.split(/\r?\n/);
      lineBuffer = lines.pop();
      for (const line of lines) consumeLine(line);
    });
    // Stderr lines are untrusted: emit kind-only signals, never raw content.
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderrBytes += Buffer.byteLength(chunk);
      const line = chunk.trim().split('\n').at(-1);
      if (line) {
        onActivity?.({ kind: 'process' });
        onDiagnostic?.({ kind: 'process', bytes: Buffer.byteLength(line) });
      }
    });
    child.on('error', (error) => { timeout.clear(); reject(new Error(`Could not start Codex (${command}): ${error.message}`)); });
    child.on('close', (code, signal) => {
      timeout.clear();
      const fail = (error) => { flushUsage(); reject(error); };
      const withExit = (message, exit) => {
        const error = new Error(message);
        error.exit = exit;
        return error;
      };
      if (lineBuffer.trim()) consumeLine(lineBuffer);
      if (timedOut) return fail(withExit(describeStop('Codex', timedOut, timeoutLabel), { code: null, signal: null, timedOut: true, stderr_bytes: stderrBytes }));
      if (session.finish()) return fail(session.error);
      // A failed turn's own message (an unknown model, a rejected request)
      // says more than the exit code that follows it.
      if (code !== 0) return fail(withExit(streamError ? `Codex reported an error: ${readableError(streamError)}` : `Codex exited with code ${code ?? signal ?? 'unknown'}`, { code, signal: signal || null, timedOut: false, stderr_bytes: stderrBytes }));
      if (protocolError) return fail(new Error(protocolError));
      if (streamError) return fail(new Error(`Codex reported an error: ${readableError(streamError)}`));
      flushUsage();
      // The last assistant message is the legacy structured result; with a
      // CLI report it may be ordinary prose.
      let candidate;
      try { candidate = finalText === null ? undefined : JSON.parse(finalText); } catch { /* CLI submission owns the report. */ }
      let result;
      try { result = resolveWorkerCompletion(candidate, getRecordedResult, completionMode); }
      catch (error) { return reject(error); }
      if (finalText === null && !result) return reject(new Error('Codex did not emit a final assistant result.'));
      if (!result || !['completed', 'blocked'].includes(result.status) || typeof result.result !== 'string' || !result.result.trim()) {
        return reject(new Error(candidate === undefined ? 'Codex final result was not valid JSON.' : 'Codex final result did not match the worker result contract.'));
      }
      resolve(result);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(prompt);
  });
}

export async function runCodexWorker(ctx) {
  const effort = normalizeEffort(ctx?.effort) || CODEX_DEFAULT_EFFORT;
  return runCodex({ ...ctx, effort });
}

export const codexAdapter = {
  id: 'codex',
  metadata: codexMetadata,
  getCommand: getCodexCommand,
  listModels: listCodexModels,
  validate: validateCodexWorker,
  normalizeEffort,
  run: runCodexWorker,
};
