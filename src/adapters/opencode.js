import { resolveWorkerCompletion } from './completion.js';
import { devNull } from 'node:os';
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
    signIn: 'run `opencode providers login` (the opencode/*-free models need no sign-in)',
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
  if (effort !== undefined && effort !== null && String(effort).trim() !== '') {
    return `Worker '${workerName}' uses the OpenCode adapter, which does not support a separate thinking level (effort); OpenCode uses variant. Remove effort or switch to the Codex or Claude Code adapter.`;
  }
  if (variant !== undefined && typeof variant !== 'string') {
    return `Worker '${workerName}' has an invalid OpenCode variant.`;
  }
  return null;
}

export function parseOpenCodeModelsOutput(output) {
  const models = [];
  const seen = new Set();
  const lines = String(output || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    const match = line.match(/^([^\s]+\/[^\s]+)(?:\s+\((.*)\))?$/);
    if (!match) continue;
    const id = match[1];
    const slash = id.indexOf('/');
    if (slash <= 0 || slash === id.length - 1 || seen.has(id)) continue;
    let variants = [];
    let depth = 0;
    let json = '';
    let inString = false;
    let escaped = false;
    for (let j = i + 1; j < lines.length; j += 1) {
      const candidate = lines[j];
      if (!json && !candidate.trim()) continue;
      if (!json && candidate.trim()[0] !== '{') break;
      json += `${candidate}\n`;
      for (const char of candidate) {
        if (inString) {
          if (escaped) escaped = false;
          else if (char === '\\') escaped = true;
          else if (char === '"') inString = false;
        } else if (char === '"') inString = true;
        else if (char === '{' || char === '[') depth += 1;
        else if (char === '}' || char === ']') depth -= 1;
      }
      if (depth === 0) {
        try {
          const metadata = JSON.parse(json);
          if (metadata?.variants && typeof metadata.variants === 'object' && !Array.isArray(metadata.variants)) {
            variants = Object.keys(metadata.variants);
          }
        } catch {}
        i = j;
        break;
      }
    }
    seen.add(id);
    models.push({ id, provider: id.slice(0, slash), label: match[2] || id, variants });
  }
  return models;
}

export async function listOpenCodeModels({ command, cwd, env, timeoutMs, maxBuffer } = {}) {
  const cmd = command || getOpenCodeCommand();
  const root = cwd || process.cwd();
  const options = {
    cwd: root,
    env: { ...(env || process.env), PWD: root },
    timeout: timeoutMs ?? 15_000,
    maxBuffer: maxBuffer ?? 20 * 1024 * 1024,
  };
  let stdout;
  try {
    ({ stdout } = await execCli(cmd, ['models', '--verbose'], options));
  } catch (error) {
    if (!/no such column:\s*project_id\b/i.test(`${error.stderr || ''}\n${error.stdout || ''}\n${error.message || ''}`)) throw error;
    // OpenCode 1.18.x may migrate a Git project through a removed workspace column.
    // Model discovery needs its configuration, not Git identity. Retain cwd and
    // provider configuration while preventing that migration on this retry only.
    ({ stdout } = await execCli(cmd, ['models', '--verbose'], {
      ...options,
      env: { ...options.env, GIT_DIR: devNull },
    }));
  }
  const models = parseOpenCodeModelsOutput(stdout);
  if (models.length === 0) throw new Error('OpenCode reported no provider/model IDs.');
  return models;
}

export function parseOpenCodeUsageExport(value, { model, sessionId, version, excludeMessageIds, accountingScope } = {}) {
  // The export itself has no version field, so the caller passes the exact executable's --version.
  // Verified against OpenCode 1.18.33's exported-token normalization and pricing:
  // https://github.com/anomalyco/opencode/blob/v1.18.33/packages/opencode/src/session/session.ts#L321-L380
  // Exported input/output exclude cache and reasoning respectively; reconstruct billable totals.
  const knownVersion = typeof version === 'string' && /(?:^|\s)1\.18\.33(?:\+[^\s]+)?(?:$|\s)/.test(version.trim());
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
  const messages = Array.isArray(value) ? value : value?.messages;
  if (!Array.isArray(messages)) return null;
  const samples = [];
  for (const message of messages) {
    const info = message?.info || message?.message?.info || {};
    const messageId = info.id || message.id;
    if (info.role === 'assistant' && excludeMessageIds && (typeof messageId !== 'string' || !messageId)) return { accounting_scope: 'unknown', scope: 'unknown', source: 'opencode-export-message-id-unavailable', trusted: false, complete: false };
    if (excludeMessageIds?.has(messageId)) continue;
    const tokens = info.tokens || message?.tokens;
    const recordSession = info.sessionID || message?.sessionID;
    if (sessionId && recordSession && recordSession !== sessionId) continue;
    if (!tokens || (info.role && info.role !== 'assistant')) continue;
    const recordProvider = info.providerID || info.provider;
    const rawModel = info.modelID || info.model || model;
    const recordModel = typeof rawModel === 'string' && !rawModel.includes('/') && typeof recordProvider === 'string'
      ? `${recordProvider}/${rawModel}`
      : rawModel;
    const cacheRead = tokens.cache?.read;
    const cacheWrite = tokens.cache?.write;
    const reasoning = tokens.reasoning;
    const inclusiveInput = Number.isSafeInteger(tokens.input) && Number.isSafeInteger(cacheRead) && Number.isSafeInteger(cacheWrite)
      ? tokens.input + cacheRead + cacheWrite : undefined;
    const inclusiveOutput = Number.isSafeInteger(tokens.output) && Number.isSafeInteger(reasoning)
      ? tokens.output + reasoning : undefined;
    const value = {
        ...(Number.isSafeInteger(inclusiveInput) ? { input_tokens: inclusiveInput } : {}),
        ...(Number.isSafeInteger(inclusiveOutput) ? { output_tokens: inclusiveOutput } : {}),
        ...(Number.isSafeInteger(cacheRead) ? { cache_read_tokens: cacheRead, cached_input_tokens: cacheRead } : {}),
        ...(Number.isSafeInteger(cacheWrite) ? { cache_write_tokens: cacheWrite } : {}),
        ...(Number.isSafeInteger(reasoning) ? { reasoning_tokens: reasoning } : {}),
        cost: info.cost ?? message.cost,
        model: recordModel,
        provider: recordProvider,
        session_id: recordSession || sessionId,
        complete: Number.isSafeInteger(inclusiveInput) && Number.isSafeInteger(inclusiveOutput)
          && Number.isSafeInteger(cacheRead) && Number.isSafeInteger(cacheWrite),
      };
    samples.push({
      value,
      scope: 'per-request',
      source: 'opencode-session-export',
      sampleId: info.id || message.id,
      metadata: { costCurrency: 'USD' },
    });
  }
  return aggregateUsageSamples(samples, { adapter: 'opencode', model, provider, sessionId, ...(accountingScope ? { accounting_scope: accountingScope } : {}), source: 'opencode-session-export' });
}

export function runOpenCode({ command, cwd, model, variant, prompt, timeoutMs, timeoutLabel, onActivity, onDiagnostic, onUsage, onTranscript, onSpawn, env, resumeSessionId, onSession, getRecordedResult, stderrPath, excludeMessageIds = new Set() }) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      const args = ['run', '--model', model];
      if (resumeSessionId) args.push('--session', resumeSessionId);
      if (variant) args.push('--variant', variant);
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
        // Real errors nest the text: { name, data: { message, ref } }.
        const error = event.error;
        streamError = typeof error === 'string' ? error
          : error?.data?.message ? `${error.data.message}${error.name ? ` (${error.name}${error.data.ref ? ` ${error.data.ref}` : ''})` : ''}`
            : error?.message || JSON.stringify(error || event);
        onTranscript?.({ kind: 'error', role: 'status', content: streamError });
        return;
      }
      if (['text', 'reasoning'].includes(event.type) && ['text', 'reasoning'].includes(event.part?.type) && typeof event.part.text === 'string') {
        if (event.type === 'text' && event.part.type === 'text' && event.part.time?.end) finalText = event.part.text;
        onTranscript?.({ kind: event.part?.reasoning === true || event.part?.type === 'reasoning' ? 'reasoning' : 'message', role: 'assistant', content: event.part.text });
        onActivity?.({ kind: 'step' });
        return;
      }
      if (event.usage && typeof event.usage === 'object') eventUsage.push({ value: event.usage, scope: event.usage.scope || 'unknown', source: 'opencode-json-event', sampleId: event.id || event.part?.id });
      if (event.type === 'tool_use' || event.type?.startsWith('step-')) {
        const tool = typeof event.part?.tool === 'string' ? event.part.tool : undefined;
        const state = event.part?.state || {};
        const args = state.input || event.part?.input;
        const output = state.output || event.part?.output;
        const toolText = typeof output === 'string' ? output : typeof event.part?.text === 'string' ? event.part.text : '';
        const details = [args ? `Arguments:\n${typeof args === 'string' ? args : JSON.stringify(args)}` : '', toolText ? `Output:\n${toolText}` : '', state.status ? `Status: ${state.status}` : ''].filter(Boolean).join('\n\n') || JSON.stringify(event.part || {});
        const start = event.part?.time?.start, end = event.part?.time?.end;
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
          const stdout = await captureOpenCodeCommand(command, ['export', session.id], {
            cwd, env, timeoutMs: 15_000, maxBuffer: 20 * 1024 * 1024,
          });
          let version = '';
          try {
            version = (await captureOpenCodeCommand(command, ['--version'], {
              cwd, env, timeoutMs: 5_000, maxBuffer: 1024 * 1024,
            })).trim();
          } catch {
            version = JSON.parse(stdout)?.info?.version || '';
          }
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
        const recorded = resolveWorkerCompletion(candidate, getRecordedResult);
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
      const exported = JSON.parse(await captureOpenCodeCommand(ctx.command, ['export', ctx.resumeSessionId], {
        cwd: ctx.cwd, env: ctx.env, timeoutMs: 15_000, maxBuffer: 20 * 1024 * 1024,
      }));
      const messages = Array.isArray(exported) ? exported : exported.messages;
      if (!Array.isArray(messages)) throw new Error('Missing session messages.');
      for (const message of messages) {
        const info = message?.info || message?.message?.info || {};
        if (info.role !== 'assistant') continue;
        if (info.sessionID && info.sessionID !== ctx.resumeSessionId) continue;
        const id = info.id || message.id;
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
