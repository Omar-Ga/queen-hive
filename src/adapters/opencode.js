import { resolveWorkerCompletion } from './completion.js';
import { describeStop, killProcessTree, superviseWorker } from '../proc.js';
import { trackSession } from './session.js';
import { execCli, spawnCli } from '../platform.js';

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



export function runOpenCode({ command, cwd, model, variant, prompt, timeoutMs, timeoutLabel, onActivity, onDiagnostic, onTranscript, onSpawn, env, resumeSessionId, onSession, getRecordedResult, completionMode, stderrPath }) {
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
    child.on('close', (code, signal) => {
      timeout.clear();
      const withExit = (message, exit) => {
        const error = new Error(message);
        error.exit = exit;
        return error;
      };
      if (buffer.trim()) consumeLine(buffer);
      if (timedOut) return reject(withExit(describeStop('OpenCode', timedOut, timeoutLabel), { code: null, signal: null, timedOut: true, stderr_bytes: stderrBytes }));
      if (session.finish()) return reject(session.error);
      if (protocolError) return reject(new Error(protocolError));
      if (streamError) return reject(new Error(`OpenCode reported an error: ${streamError}`));
      if (code !== 0) return reject(withExit(`OpenCode exited with code ${code ?? signal ?? 'unknown'}`, { code, signal: signal || null, timedOut: false, stderr_bytes: stderrBytes }));
      let candidate;
      try { candidate = JSON.parse(finalText); } catch { /* CLI submission owns the report. */ }
      try {
        const recorded = resolveWorkerCompletion(candidate, getRecordedResult, completionMode, finalText);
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
  return runOpenCode(ctx);
}

export const opencodeAdapter = {
  id: 'opencode',
  metadata: opencodeMetadata,
  getCommand: getOpenCodeCommand,
  listModels: listOpenCodeModels,
  validate: validateOpenCodeWorker,
  run: runOpenCodeWorker,
};
