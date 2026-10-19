import { resolveWorkerCompletion } from './completion.js';
import { describeStop, killProcessTree, superviseWorker } from '../proc.js';
import { aggregateUsageSamples } from '../usage.js';
import { trackSession } from './session.js';
import { execCli, spawnCli } from '../platform.js';

function captureOpenCodeCommand(command, args, { cwd, env, timeoutMs, maxBuffer }) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnCli(command, args, {
        cwd,
        env: { ...(env || process.env), PWD: cwd },
        shell: false,
        detached: true,
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      });
    } catch (error) {
      reject(error);
      return;
    }
    const chunks = [];
    let size = 0;
    let timedOut = false;
    let tooLarge = false;
    let timeout, killTimeout;
    const stop = (error) => {
      if (!tooLarge) tooLarge = Boolean(error);
      killProcessTree(child, 'SIGTERM');
      killTimeout ||= setTimeout(() => killProcessTree(child, 'SIGKILL'), 1000);
    };
    timeout = setTimeout(() => { timedOut = true; stop(new Error('OpenCode metadata command timed out.')); }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      size += Buffer.byteLength(chunk);
      if (size > maxBuffer) {
        stop(new Error('OpenCode metadata command output exceeded its limit.'));
        return;
      }
      chunks.push(chunk);
    });
    child.on('error', (error) => {
      clearTimeout(timeout);
      clearTimeout(killTimeout);
      reject(error);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timeout);
      clearTimeout(killTimeout);
      if (timedOut) return reject(new Error('OpenCode metadata command timed out.'));
      if (tooLarge) return reject(new Error('OpenCode metadata command output exceeded its limit.'));
      if (code !== 0) return reject(new Error(`OpenCode command exited with code ${code ?? signal ?? 'unknown'}`));
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
  });
}

export const OPENCODE_DEFAULT_MODEL = '';

export function getOpenCodeCommand() {
  return process.env.QUEEN_OPENCODE_PATH || 'opencode';
}

export function opencodeMetadata() {
  return {
    id: 'opencode',
    label: 'OpenCode',
    cli: 'opencode',
    origin: '',
    install: 'npm install -g opencode-ai',
    signIn: 'run `opencode auth login` (the opencode/*-free models need no sign-in)',
    defaultModel: OPENCODE_DEFAULT_MODEL,
    modelFormat: 'provider/model',
    supportsEffort: false,
    effortLevels: [],
    defaultEffort: null,
    supportsResume: true,
    supportsVariant: true,
    modelPicker: 'provider-search',
  };
}

export function validateOpenCodeWorker({ model, effort, variant } = {}, workerName = 'Worker', { modelOptional = false } = {}) {
  const blankModel = typeof model !== 'string' || !model.trim();
  if (blankModel && !(modelOptional && (model === undefined || model === null || typeof model === 'string'))) {
    return `Worker '${workerName}' must specify a model ID.`;
  }
  if (!blankModel && !/^[^/]+\/.+$/.test(model.trim())) {
    return `Worker '${workerName}' must specify an OpenCode model as provider/model.`;
  }
  if (!blankModel && model.includes('#')) {
    return `Worker '${workerName}' names an OpenCode variant inside the model ID; set it as the worker's variant instead.`;
  }
  if (effort !== undefined && effort !== null && String(effort).trim() !== '') {
    return `Worker '${workerName}' uses the OpenCode adapter, which does not support a separate thinking level (effort); OpenCode uses variant. Remove effort or switch to the Codex or Claude Code adapter.`;
  }
  if (variant !== undefined && typeof variant !== 'string') {
    return `Worker '${workerName}' has an invalid OpenCode variant.`;
  }
  return null;
}

// OpenCode 2.x `models` prints bare IDs only, so discovery reads the model list
// (with variants) through `api model.list`, scoped to the target directory. The
// first request for a directory the service has not loaded yet returns an empty
// list while the catalog loads, so an empty answer is retried briefly. A
// `--standalone` server is always fresh and always answers empty, so discovery
// uses the background service.
export function parseOpenCodeModelList(value) {
  const models = [];
  const seen = new Set();
  for (const entry of Array.isArray(value?.data) ? value.data : []) {
    if (!entry || entry.enabled === false) continue;
    const provider = entry.providerID;
    const modelId = entry.id;
    if (typeof provider !== 'string' || !provider || typeof modelId !== 'string' || !modelId) continue;
    const id = `${provider}/${modelId}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const variants = Array.isArray(entry.variants)
      ? entry.variants.map((variant) => variant?.id).filter((variant) => typeof variant === 'string' && variant) : [];
    models.push({ id, provider, label: typeof entry.name === 'string' && entry.name ? entry.name : id, variants });
  }
  return models;
}

export async function listOpenCodeModels({ command, cwd, env, timeoutMs, maxBuffer } = {}) {
  const cmd = command || getOpenCodeCommand();
  const root = cwd || process.cwd();
  const deadline = Date.now() + (timeoutMs ?? 15_000);
  const options = {
    cwd: root,
    env: { ...(env || process.env), PWD: root },
    maxBuffer: maxBuffer ?? 20 * 1024 * 1024,
  };
  for (let attempt = 0; ; attempt += 1) {
    const { stdout } = await execCli(cmd, ['api', 'model.list', '--param', `location[directory]=${root}`], {
      ...options, timeout: Math.max(1_000, deadline - Date.now()),
    });
    let parsed;
    try { parsed = JSON.parse(stdout); } catch { throw new Error('OpenCode model listing was not valid JSON.'); }
    const models = parseOpenCodeModelList(parsed);
    if (models.length) return models;
    if (attempt >= 5 || Date.now() + 1_000 >= deadline) throw new Error('OpenCode reported no provider/model IDs.');
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
}

// OpenCode 2.x token counts: `input` excludes cache reads/writes and `output`
// excludes reasoning (2.0.19 prices `output + reasoning` at the output rate),
// so billable totals are reconstructed here.
function openCodeTokens(tokens) {
  if (!tokens || typeof tokens !== 'object') return null;
  const cacheRead = tokens.cache?.read;
  const cacheWrite = tokens.cache?.write;
  const reasoning = tokens.reasoning;
  const inclusiveInput = Number.isSafeInteger(tokens.input) && Number.isSafeInteger(cacheRead) && Number.isSafeInteger(cacheWrite)
    ? tokens.input + cacheRead + cacheWrite : undefined;
  const inclusiveOutput = Number.isSafeInteger(tokens.output) && Number.isSafeInteger(reasoning)
    ? tokens.output + reasoning : undefined;
  return {
    ...(Number.isSafeInteger(inclusiveInput) ? { input_tokens: inclusiveInput } : {}),
    ...(Number.isSafeInteger(inclusiveOutput) ? { output_tokens: inclusiveOutput } : {}),
    ...(Number.isSafeInteger(cacheRead) ? { cache_read_tokens: cacheRead, cached_input_tokens: cacheRead } : {}),
    ...(Number.isSafeInteger(cacheWrite) ? { cache_write_tokens: cacheWrite } : {}),
    ...(Number.isSafeInteger(reasoning) ? { reasoning_tokens: reasoning } : {}),
    complete: Number.isSafeInteger(inclusiveInput) && Number.isSafeInteger(inclusiveOutput),
  };
}

const VERIFIED_EXPORT_VERSION = /(?:^|\s)v?2\.0\.19(?:\+[^\s]+)?(?:$|\s)/;

// Assistant messages of a 2.x `session export`: { info: { id, ... }, messages:
// [{ id, type: 'user'|'assistant'|'idle'|..., tokens, cost, model: { id, providerID } }] }.
function exportedAssistantMessages(value, sessionId) {
  const messages = value?.messages;
  if (!Array.isArray(messages)) return null;
  if (sessionId && typeof value?.info?.id === 'string' && value.info.id !== sessionId) return null;
  return messages.filter((message) => message?.type === 'assistant');
}

export function parseOpenCodeUsageExport(value, { model, sessionId, version, excludeMessageIds, accountingScope } = {}) {
  // The export itself has no version field, so the caller passes the exact executable's --version.
  const knownVersion = typeof version === 'string' && VERIFIED_EXPORT_VERSION.test(version.trim());
  const provider = typeof model === 'string' && model.includes('/') ? model.slice(0, model.indexOf('/')) : undefined;
  if (!knownVersion) {
    return {
      ...(provider ? { provider } : {}),
      ...(typeof model === 'string' && model ? { model } : {}),
      ...(typeof sessionId === 'string' && sessionId ? { session_id: sessionId } : {}),
      accounting_scope: 'unknown', scope: 'unknown', source: 'opencode-session-export-unverified-version', trusted: false,
      complete: false, identity_consistent: true,
    };
  }
  if (accountingScope === 'execution' && excludeMessageIds === null) return { accounting_scope: 'unknown', scope: 'unknown', source: 'opencode-export-baseline-unavailable', trusted: false, complete: false };
  const messages = exportedAssistantMessages(value, sessionId);
  if (!messages) return null;
  const samples = [];
  for (const message of messages) {
    const messageId = message.id;
    if (excludeMessageIds && (typeof messageId !== 'string' || !messageId)) return { accounting_scope: 'unknown', scope: 'unknown', source: 'opencode-export-message-id-unavailable', trusted: false, complete: false };
    if (excludeMessageIds?.has(messageId)) continue;
    const counts = openCodeTokens(message.tokens);
    if (!counts) continue;
    const recordProvider = message.model?.providerID;
    const recordModel = typeof message.model?.id === 'string' && typeof recordProvider === 'string'
      ? `${recordProvider}/${message.model.id}` : model;
    samples.push({
      value: { ...counts, cost: message.cost, model: recordModel, provider: recordProvider, session_id: sessionId },
      scope: 'per-request',
      source: 'opencode-session-export',
      sampleId: messageId,
      metadata: { costCurrency: 'USD' },
    });
  }
  return aggregateUsageSamples(samples, { adapter: 'opencode', model, provider, sessionId, ...(accountingScope ? { accounting_scope: accountingScope } : {}), source: 'opencode-session-export' });
}

export function runOpenCode({ command, cwd, model, variant, prompt, timeoutMs, timeoutLabel, onActivity, onDiagnostic, onUsage, onTranscript, onSpawn, env, resumeSessionId, onSession, getRecordedResult, completionMode, stderrPath, excludeMessageIds = new Set() }) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      // --standalone runs a private server owned by this process tree, so a job
      // never depends on (or disturbs) the background service the desktop app uses.
      // 2.x takes the variant in the model ID: provider/model#variant.
      const args = ['run', '--standalone', '--model', variant ? `${model}#${variant}` : model];
      if (resumeSessionId) args.push('--session', resumeSessionId);
      args.push('--format', 'json', '--thinking', '--auto');
      child = spawnCli(command, args, {
        cwd, env: { ...(env || process.env), PWD: cwd }, shell: false, detached: true, stdio: ['pipe', 'pipe', 'pipe'],
      });
      onSpawn?.(child);
    } catch (error) {
      reject(new Error(`Could not start OpenCode: ${error.message}`));
      return;
    }

    let buffer = '';
    let stderrBytes = 0;
    let finalText = '';
    let streamError = null;
    let protocolError = null;
    let timedOut = false;
    const session = trackSession({ resumeSessionId, onSession, stop: () => killProcessTree(child, 'SIGTERM') });
    const eventUsage = [];
    const timeout = superviseWorker(child, { timeoutMs, onTimeout: (reason) => { timedOut = reason; }, stderrPath });
    child.stdout.setEncoding('utf8');
    // Stderr is untrusted: count bytes for metadata, never forward content.
    child.stderr.on('data', (chunk) => {
      stderrBytes += Buffer.byteLength(chunk);
      const line = chunk.toString('utf8').trim().split('\n').at(-1);
      if (line) {
        onActivity?.({ kind: 'process' });
        onDiagnostic?.({ kind: 'process', bytes: Buffer.byteLength(line) });
      }
    });

    const consumeLine = (line) => {
      if (!line.trim()) return;
      let event;
      try { event = JSON.parse(line); }
      catch { protocolError = 'OpenCode emitted malformed JSON event output.'; killProcessTree(child, 'SIGTERM'); return; }
      session.observe(event.sessionID, event.session_id, event.part?.sessionID);
      if (event.type === 'error') {
        // Real 2.x errors: { type: 'provider.no-route', message: 'Model unavailable: ...' }.
        const error = event.error;
        streamError = typeof error === 'string' ? error
          : typeof error?.message === 'string' && error.message ? error.message
            : JSON.stringify(error || event);
        onTranscript?.({ kind: 'error', role: 'status', content: streamError });
        return;
      }
      if (['text', 'reasoning'].includes(event.type) && ['text', 'reasoning'].includes(event.part?.type) && typeof event.part.text === 'string') {
        if (event.type === 'text' && event.part.type === 'text' && event.part.time?.end) finalText = event.part.text;
        onTranscript?.({ kind: event.part?.reasoning === true || event.part?.type === 'reasoning' ? 'reasoning' : 'message', role: 'assistant', content: event.part.text });
        onActivity?.({ kind: 'step' });
        return;
      }
      // step_finish carries the step's tokens, but the last step of a run emits
      // none, so these are only a fallback when the session export is unavailable.
      if (event.type === 'step_finish') {
        const counts = openCodeTokens(event.part?.tokens);
        if (counts) eventUsage.push({ value: { ...counts, complete: false, cost: event.part.cost }, scope: 'per-request', source: 'opencode-json-event', sampleId: event.part?.id });
        return;
      }
      if (event.type === 'tool_use') {
        const tool = typeof event.part?.tool === 'string' ? event.part.tool : undefined;
        const state = event.part?.state || {};
        const args = state.input || event.part?.input;
        const output = state.output || event.part?.output;
        const toolText = typeof output === 'string' ? output : typeof event.part?.text === 'string' ? event.part.text : '';
        const details = [args ? `Arguments:\n${typeof args === 'string' ? args : JSON.stringify(args)}` : '', toolText ? `Output:\n${toolText}` : '', state.status ? `Status: ${state.status}` : ''].filter(Boolean).join('\n\n') || JSON.stringify(event.part || {});
        const start = state.time?.start ?? event.part?.time?.start, end = state.time?.end ?? event.part?.time?.end;
        const duration = Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, end - start) : undefined;
        onTranscript?.({ kind: 'tool', role: 'tool', tool: tool || 'Tool', content: details, collapsed: true, duration_ms: duration });
        onActivity?.({ kind: 'tool', tool });
        onDiagnostic?.({ kind: 'tool', tool, bytes: Buffer.byteLength(line) });
      }
    };

    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = lines.pop();
      lines.forEach(consumeLine);
    });
    child.on('error', (error) => { timeout.clear(); reject(new Error(`Could not start OpenCode (${command}): ${error.message}`)); });
    child.on('close', async (code, signal) => {
      timeout.clear();
      const withExit = (message, exit) => {
        const error = new Error(message);
        error.exit = exit;
        return error;
      };
      if (buffer.trim()) consumeLine(buffer);
      let exportedUsage = null;
      if (session.id && !session.error) {
        try {
          const stdout = await captureOpenCodeCommand(command, ['session', 'export', '--standalone', session.id], {
            cwd, env, timeoutMs: 15_000, maxBuffer: 20 * 1024 * 1024,
          });
          let version = '';
          try {
            version = (await captureOpenCodeCommand(command, ['--version'], {
              cwd, env, timeoutMs: 5_000, maxBuffer: 1024 * 1024,
            })).trim();
          } catch { /* An unknown version leaves usage unverified. */ }
          exportedUsage = parseOpenCodeUsageExport(JSON.parse(stdout), { model, sessionId: session.id, version, excludeMessageIds, accountingScope: 'execution' });
        } catch { /* Export failure leaves usage unknown; never consult global statistics. */ }
      }
      if (exportedUsage) onUsage?.(exportedUsage);
      else {
        const provider = typeof model === 'string' && model.includes('/') ? model.slice(0, model.indexOf('/')) : undefined;
        const fallback = aggregateUsageSamples(eventUsage, { adapter: 'opencode', model, provider, sessionId: session.id, accounting_scope: 'unknown', source: 'opencode-json-event' });
        if (fallback) onUsage?.(session.error?.code === 'session_mismatch'
          ? { ...fallback, accounting_scope: 'unknown', identity_consistent: false, trusted: false, complete: false } : fallback);
      }
      if (timedOut) return reject(withExit(describeStop('OpenCode', timedOut, timeoutLabel), { code: null, signal: null, timedOut: true, stderr_bytes: stderrBytes }));
      if (session.finish()) return reject(session.error);
      if (protocolError) return reject(new Error(protocolError));
      if (streamError) return reject(new Error(`OpenCode reported an error: ${streamError}`));
      if (code !== 0) return reject(withExit(`OpenCode exited with code ${code ?? signal ?? 'unknown'}`, { code, signal: signal || null, timedOut: false, stderr_bytes: stderrBytes }));
      let candidate;
      try { candidate = JSON.parse(finalText); } catch { /* CLI submission owns the report. */ }
      try {
        const recorded = resolveWorkerCompletion(candidate, getRecordedResult, completionMode);
        if (recorded && recorded !== candidate) return resolve(recorded);
      } catch (error) { return reject(error); }
      if (!finalText.trim()) return reject(new Error('OpenCode exited without a final assistant text event.'));
      let result;
      try { result = JSON.parse(finalText); }
      catch { return reject(new Error('OpenCode final assistant text was not valid JSON.')); }
      if (!result || !['completed', 'blocked'].includes(result.status) || typeof result.result !== 'string' || !result.result.trim()) {
        return reject(new Error('OpenCode final assistant text did not match the worker result contract.'));
      }
      resolve(result);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(prompt);
  });
}

export async function runOpenCodeWorker(ctx) {
  let excludeMessageIds = new Set();
  if (ctx.resumeSessionId) {
    try {
      const exported = JSON.parse(await captureOpenCodeCommand(ctx.command, ['session', 'export', '--standalone', ctx.resumeSessionId], {
        cwd: ctx.cwd, env: ctx.env, timeoutMs: 15_000, maxBuffer: 20 * 1024 * 1024,
      }));
      const messages = exportedAssistantMessages(exported, ctx.resumeSessionId);
      if (!messages) throw new Error('Missing session messages.');
      for (const message of messages) {
        const id = message.id;
        if (typeof id !== 'string' || !id) throw new Error('Missing message identity.');
        excludeMessageIds.add(id);
      }
    } catch { excludeMessageIds = null; }
  }
  return runOpenCode({ ...ctx, excludeMessageIds });
}

export const opencodeAdapter = {
  id: 'opencode',
  metadata: opencodeMetadata,
  getCommand: getOpenCodeCommand,
  listModels: listOpenCodeModels,
  validate: validateOpenCodeWorker,
  run: runOpenCodeWorker,
};
