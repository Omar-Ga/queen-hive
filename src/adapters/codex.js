import { resolveWorkerCompletion } from './completion.js';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { describeStop, killProcessTree, superviseWorker } from '../proc.js';
import { aggregateUsageSamples } from '../usage.js';
import { trackSession } from './session.js';

// Codex wraps provider errors as JSON text inside the event message; keep the
// innermost human message, capped.
function readableError(text) {
  let message = text;
  try { const parsed = JSON.parse(text); message = parsed?.error?.message || parsed?.message || text; } catch { /* plain text */ }
  return String(message).slice(0, 500);
}

const execFileAsync = promisify(execFile);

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
    const { stdout } = await execFileAsync(cmd, ['debug', 'models'], { timeout });
    const models = parseCodexModelsOutput(stdout);
    if (models.length === 0) throw new Error('Codex reported no models.');
    return models;
  } catch (error) {
    // Fall back to the bundled catalog shipped with the binary (offline-safe).
    const { stdout } = await execFileAsync(cmd, ['debug', 'models', '--bundled'], { timeout });
    const models = parseCodexModelsOutput(stdout);
    if (models.length === 0) throw error;
    return models;
  }
}

export function runCodex({ command, cwd, model, effort, prompt, schemaPath, timeoutMs, timeoutLabel, onActivity, onDiagnostic, onUsage, onTranscript, onSpawn, env, resumeSessionId, onSession, getRecordedResult, stderrPath }) {
  return new Promise((resolve, reject) => {
    let child;
    const reasoningEffort = String(effort || 'medium').trim().toLowerCase() || 'medium';
    try {
      const args = ['exec', '--sandbox', 'danger-full-access'];
      if (resumeSessionId) args.push('resume');
      args.push('--skip-git-repo-check', '--json', '--model', model || 'gpt-6-luna', '--config', `model_reasoning_effort=${reasoningEffort}`, ...(!getRecordedResult ? ['--output-schema', schemaPath] : []));
      if (resumeSessionId) args.push(resumeSessionId);
      args.push('-');
      child = spawn(command, args, { cwd, env: env || process.env, shell: false, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
      onSpawn?.(child);
    } catch (error) {
      reject(new Error(`Could not start Codex: ${error.message}`));
      return;
    }
    let output = '';
    let lineBuffer = '';
    let assistantText = '';
    let streamedResult = null;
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
      if (event.type === 'error' || event.type === 'turn.failed') streamError = typeof event.error === 'string' ? event.error : event.error?.message || event.message || 'Native turn failed.';
      if (!['completed', 'blocked'].includes(event.status)) session.observe(event.thread_id, event.threadId, event.session_id, event.sessionID, event.thread?.id, event.session?.id);
      if (event && ['completed', 'blocked'].includes(event.status) && typeof event.result === 'string') {
        streamedResult = event;
        if (!usageSamples.length && event.usage && typeof event.usage === 'object') usageSamples.push({ value: { ...event.usage, trusted: false }, source: 'assistant-reported', scope: 'unknown' });
        onTranscript?.({ kind: 'message', role: 'assistant', content: JSON.stringify(event) });
        return;
      }
      const item = event.item || event;
      const eventType = String(event.type || event.event || item.type || 'event');
      const itemType = String(item.type || '');
      const text = typeof item.text === 'string' ? item.text : typeof event.text === 'string' ? event.text : '';
      if (itemType === 'agent_message' && text && (eventType === 'item.completed' || eventType.endsWith('.completed'))) {
        assistantText = text;
        streamedResult = null;
        onTranscript?.({ kind: 'message', role: 'assistant', content: text });
        try { streamedResult = JSON.parse(text); } catch { /* schema validation below reports invalid final text */ }
      } else if (itemType === 'reasoning' || eventType.includes('reasoning')) {
        onTranscript?.({ kind: 'reasoning', role: 'assistant', content: text });
      } else if (eventType === 'item.started') {
        // A tool is recorded once, when it finishes with its output and exit code.
      } else if (['command_execution', 'file_change', 'mcp_tool_call', 'web_search'].includes(itemType) || eventType.includes('tool') || eventType.includes('command')) {
        const args = item.arguments || item.input || item.command;
        const outputText = [item.aggregated_output, item.output, item.result, text].filter((value) => typeof value === 'string' && value).join('\n');
        const details = [args ? `Arguments:\n${typeof args === 'string' ? args : JSON.stringify(args)}` : '', outputText ? `Output:\n${outputText}` : '', item.status ? `Status: ${item.status}` : '', item.exit_code !== undefined ? `Exit code: ${item.exit_code}` : ''].filter(Boolean).join('\n\n') || JSON.stringify(item);
        onTranscript?.({ kind: 'tool', role: 'tool', tool: item.name || itemType || eventType, content: details, collapsed: true, duration_ms: item.duration_ms });
      }
      const eventId = event.turn_id || event.turnId || event.id || item.id;
      const turnUsage = event.last_token_usage || event.info?.last_token_usage || event.token_count?.info?.last_token_usage;
      const totalUsage = event.total_token_usage || event.info?.total_token_usage || event.token_count?.info?.total_token_usage;
      if (turnUsage && typeof turnUsage === 'object') {
        usageSamples.push({ value: turnUsage, scope: 'per-request', metadata: { accounting_scope: 'execution' }, source: 'codex-turn-usage', sampleId: eventId || `turn-${usageSamples.length}` });
      } else if (totalUsage && typeof totalUsage === 'object') {
        usageSamples.push({ value: totalUsage, scope: 'cumulative', source: 'codex-session-total', metadata: { accounting_scope: 'session' }, sampleId: eventId });
      } else if (event.usage && typeof event.usage === 'object') {
        const last = event.usage.last_token_usage;
        const cumulative = event.usage.total_token_usage;
        if (last && typeof last === 'object') {
          usageSamples.push({ value: last, scope: 'per-request', metadata: { accounting_scope: 'execution' }, source: 'codex-turn-usage', sampleId: eventId || `turn-${usageSamples.length}` });
        } else {
          usageSamples.push({ value: cumulative || event.usage, scope: cumulative ? 'cumulative' : (event.usage.scope || (eventType === 'turn.completed' ? 'cumulative' : 'unknown')), source: 'codex-event-usage', metadata: { accounting_scope: cumulative ? 'session' : eventType === 'turn.completed' ? 'execution' : 'unknown' }, sampleId: eventId });
        }
      }
    };
    const flushUsage = () => {
      const executionSamples = usageSamples.filter((sample) => sample.metadata?.accounting_scope !== 'session');
      const sessionSamples = usageSamples.filter((sample) => sample.metadata?.accounting_scope === 'session');
      const sessionUsage = aggregateUsageSamples(sessionSamples, { model, provider: 'openai', sessionId: session.id });
      const reportedUsage = (value) => session.error?.code === 'session_mismatch'
        ? { ...value, accounting_scope: 'unknown', identity_consistent: false, trusted: false, complete: false } : value;
      if (sessionUsage) onUsage?.(reportedUsage(sessionUsage));
      const usage = aggregateUsageSamples(executionSamples, { adapter: 'codex', model, provider: 'openai', sessionId: session.id, accounting_scope: 'unknown', source: 'codex-json-events' });
      if (usage) onUsage?.(reportedUsage(usage));
    };
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      output = (output + chunk).slice(-20_000);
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
      let recorded;
      try { recorded = resolveWorkerCompletion(streamedResult, getRecordedResult); }
      catch (error) { return fail(error); }
      if (recorded && recorded !== streamedResult) { flushUsage(); return resolve(recorded); }
      if (!output.trim()) return fail(new Error('Codex exited without a final result.'));
      let result = streamedResult;
      if (!result) {
        try { result = JSON.parse(output); } catch {
          if (!assistantText) return fail(new Error('Codex did not emit a final assistant result.'));
          try { result = JSON.parse(assistantText); } catch { return fail(new Error('Codex final result was not valid JSON.')); }
        }
      }
      if (!result || !['completed', 'blocked'].includes(result.status) || typeof result.result !== 'string' || !result.result.trim()) return fail(new Error('Codex final result did not match the worker result contract.'));
      if (result.usage && typeof result.usage === 'object') {
        if (!usageSamples.length) usageSamples.push({ value: { ...result.usage, trusted: false }, source: 'assistant-reported', scope: 'unknown', sampleId: result.usage.id });
      }
      flushUsage();
      if (!streamedResult && !assistantText) onTranscript?.({ kind: 'message', role: 'assistant', content: JSON.stringify(result), milestone: true });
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
  run: runCodexWorker,
};
