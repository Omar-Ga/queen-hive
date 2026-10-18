import { resolveWorkerCompletion } from './completion.js';
import { describeStop, killProcessTree, superviseWorker } from '../proc.js';
import { aggregateUsageSamples } from '../usage.js';
import { trackSession } from './session.js';
import { execCli, spawnCli } from '../platform.js';

export const AGY_DEFAULT_MODEL = 'gemini-3.8-flash-low';

export function getAgyCommand() {
  return process.env.QUEEN_AGY_PATH || 'agy';
}

export function agyMetadata() {
  return {
    id: 'agy',
    label: 'AGY',
    cli: 'agy',
    origin: 'Google Antigravity CLI',
    install: 'install the Antigravity CLI (agy)',
    signIn: 'run `agy` once and sign in',
    defaultModel: AGY_DEFAULT_MODEL,
    modelFormat: 'any',
    supportsEffort: false,
    effortLevels: [],
    defaultEffort: null,
    supportsResume: true,
    supportsVariant: false,
    modelPicker: 'list+custom',
  };
}

export function validateAgyWorker({ model, effort, variant } = {}, workerName = 'Worker', { modelOptional = false } = {}) {
  const blankModel = typeof model !== 'string' || !model.trim();
  if (blankModel && !(modelOptional && (model === undefined || model === null || typeof model === 'string'))) {
    return `Worker '${workerName}' must specify a model ID.`;
  }
  if (effort !== undefined && effort !== null && String(effort).trim() !== '') {
    return `Worker '${workerName}' uses the AGY adapter, which does not support a separate effort setting. Select the desired thinking level through the model ID.`;
  }
  if (variant !== undefined && variant !== null && String(variant).trim() !== '') {
    return `Worker '${workerName}' uses the AGY adapter, which does not support an OpenCode variant. Remove variant or switch to the OpenCode adapter.`;
  }
  return null;
}

export function parseAgyModelsOutput(output) {
  const models = [];
  const seen = new Set();
  for (const rawLine of String(output || '').split('\n')) {
    const line = rawLine.trim();
    if (!line || /^fetching/i.test(line)) continue;
    // `agy models` prints "<id>\t<Label>"; fall back to 2+ spaces.
    let id = '';
    let label = '';
    if (rawLine.includes('\t')) {
      const parts = rawLine.split('\t');
      id = parts[0].trim();
      label = parts.slice(1).join(' ').trim();
    } else {
      const parts = line.split(/\s{2,}|\t/);
      id = (parts[0] || '').trim();
      label = parts.slice(1).join(' ').trim();
    }
    if (!id || /\s/.test(id) || seen.has(id)) continue;
    seen.add(id);
    models.push({ id, label: label || id });
  }
  return models;
}

export async function listAgyModels({ command, timeoutMs } = {}) {
  const cmd = command || getAgyCommand();
  const { stdout } = await execCli(cmd, ['models'], { timeout: timeoutMs ?? 15_000 });
  const models = parseAgyModelsOutput(stdout);
  if (models.length === 0) throw new Error('AGY reported no models.');
  return models;
}

export function normalizeAgyResult(agyResult) {
  if (!agyResult || typeof agyResult !== 'object') {
    throw new Error('AGY result status was missing.');
  }
  if (agyResult.status !== 'SUCCESS') {
    throw new Error(agyResult.error ? `AGY reported an error: ${agyErrorText(agyResult.error)}` : `AGY result status was ${agyResult.status || 'missing'}.`);
  }
  if (Array.isArray(agyResult.denied_actions) && agyResult.denied_actions.length) {
    throw new Error(`AGY reported denied actions: ${agyResult.denied_actions.join(', ')}`);
  }
  return agyResult.structured_output || agyResult;
}

// AGY's own error text (an unknown model, a rejected request), first line
// only: the rest lists every available model.
function agyErrorText(error) {
  return String(error).split('\n')[0].slice(0, 500);
}

// AGY counts thinking inside output_tokens (total_tokens = input + output);
// thinking_tokens is reported separately for information only.
export function normalizeAgyUsage(value) {
  if (!value || typeof value !== 'object') return null;
  const input = Number.isSafeInteger(value.input_tokens) && value.input_tokens >= 0 ? value.input_tokens : undefined;
  const cacheRead = Number.isSafeInteger(value.cache_read_tokens) && value.cache_read_tokens >= 0 ? value.cache_read_tokens : undefined;
  const visibleOutput = Number.isSafeInteger(value.output_tokens) && value.output_tokens >= 0 ? value.output_tokens : undefined;
  const reasoning = Number.isSafeInteger(value.thinking_tokens) && value.thinking_tokens >= 0 ? value.thinking_tokens : undefined;
  const billedInput = input !== undefined && cacheRead !== undefined && Number.isSafeInteger(input + cacheRead)
    ? input + cacheRead : undefined;
  const billedOutput = visibleOutput;
  return {
    ...(billedInput !== undefined ? { input_tokens: billedInput } : {}),
    ...(billedOutput !== undefined ? { output_tokens: billedOutput } : {}),
    ...(cacheRead !== undefined ? { cache_read_tokens: cacheRead, cached_input_tokens: cacheRead } : {}),
    ...(reasoning !== undefined ? { reasoning_tokens: reasoning } : {}),
    ...(Number.isSafeInteger(value.cache_write_tokens) && value.cache_write_tokens >= 0 ? { cache_write_tokens: value.cache_write_tokens } : {}),
    complete: billedInput !== undefined && billedOutput !== undefined && cacheRead !== undefined
      && Number.isSafeInteger(value.cache_write_tokens),
  };
}

export function runAgy({ command, cwd, model, prompt, schemaPath, timeoutMs, timeoutLabel, onActivity, onDiagnostic, onUsage, onTranscript, onSpawn, env, resumeSessionId, onSession, getRecordedResult, stderrPath }) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnCli(command, [
        ...(resumeSessionId ? ['--conversation', resumeSessionId] : ['--new-project']),
        '--model', model || 'gemini-3.8-flash-low', '--mode', 'accept-edits',
        '--input-format', 'stream-json', '--output-format', 'stream-json', '--print-timeout', timeoutLabel,
        ...(!getRecordedResult ? ['--json-schema', schemaPath] : []),
      ], { cwd, env: env || process.env, shell: false, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
      onSpawn?.(child);
    } catch (error) {
      reject(new Error(`Could not start AGY: ${error.message}`));
      return;
    }

    let buffer = '';
    let finalResult = null;
    let protocolError = null;
    let stderrBytes = 0;
    let timedOut = false;
    const session = trackSession({ resumeSessionId, onSession, stop: () => killProcessTree(child, 'SIGTERM') });
    let usageValue = null;
    const stepUsageSamples = [];
    const replyText = new Map();
    const timeout = superviseWorker(child, { timeoutMs, onTimeout: (reason) => { timedOut = reason; }, stderrPath });
    child.stdout.setEncoding('utf8');
    // Process output is untrusted: count bytes for metadata, never forward content.
    child.stderr.on('data', (chunk) => { stderrBytes += Buffer.byteLength(chunk); });

    const consumeLine = (line) => {
      if (!line.trim()) return;
      let event;
      try { event = JSON.parse(line); }
      catch { protocolError = 'AGY emitted malformed stream-json output.'; killProcessTree(child, 'SIGTERM'); return; }
      const eventType = event.event || event.type;
      session.observe(event.conversation_id, event.session_id, event.sessionID);
      if (eventType === 'step_update') {
        if (event.step_update?.usage && typeof event.step_update.usage === 'object') {
          stepUsageSamples.push({
            value: normalizeAgyUsage(event.step_update.usage),
            scope: 'per-request',
            source: 'agy-step-usage',
            sampleId: event.step_update.id || event.step_update.step_id
              || (event.step_update.step_index !== undefined ? `agy-step-${event.step_update.step_index}` : `agy-step-${stepUsageSamples.length}`),
          });
        }
        // Preserve readable step text only in the private transcript channel.
        // AGY streams a reply as text_delta pieces of one step and reports a
        // tool once more when it is DONE, with its parameters and output.
        const step = event.step_update || {};
        if (typeof step.text_delta === 'string') {
          const key = step.step_index ?? 'reply';
          replyText.set(key, (replyText.get(key) || '') + step.text_delta);
          if (step.state === 'DONE') {
            const text = replyText.get(key).trim();
            replyText.delete(key);
            if (text) onTranscript?.({ kind: 'message', role: 'assistant', content: text });
          }
        } else if (step.step_type === 'tool' && step.state === 'DONE') {
          const info = step.tool_info || {};
          const output = typeof info.output === 'string' ? info.output : '';
          const details = [info.parameters ? `Arguments:\n${JSON.stringify(info.parameters)}` : '', output ? `Output:\n${output}` : ''].filter(Boolean).join('\n\n') || JSON.stringify(info);
          onTranscript?.({ kind: 'tool', role: 'tool', tool: step.tool_name || info.name || 'Tool', content: details, collapsed: true,
            ...(Number.isFinite(step.duration_seconds) ? { duration_ms: Math.round(step.duration_seconds * 1000) } : {}) });
        } else {
          const activityText = typeof event.message === 'string' ? event.message
            : typeof event.text === 'string' ? event.text
              : typeof step.message === 'string' ? step.message : '';
          if (activityText) onTranscript?.({ kind: 'activity', role: 'assistant', content: activityText });
        }
        onActivity?.({ kind: 'step' });
        onDiagnostic?.({ kind: 'step', bytes: Buffer.byteLength(line) });
      } else if (eventType === 'result') {
        finalResult = event.result?.result || event.result;
        const usageCandidate = event.usage || event.result?.usage;
        if (usageCandidate && typeof usageCandidate === 'object') usageValue = {
          ...normalizeAgyUsage(usageCandidate),
          ...(event.usage ? {} : { trusted: false }),
        };
        if (Array.isArray(event.denied_actions) && event.denied_actions.length) finalResult = { ...finalResult, denied_actions: event.denied_actions };
      }
    };

    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = lines.pop();
      lines.forEach(consumeLine);
    });
    child.on('error', (error) => { timeout.clear(); reject(new Error(`Could not start AGY (${command}): ${error.message}`)); });
    child.on('close', (code, signal) => {
      timeout.clear();
      const withExit = (message, exit) => {
        const error = new Error(message);
        error.exit = exit;
        return error;
      };
      if (buffer.trim()) consumeLine(buffer);
      const provider = /^(gemini|google)/i.test(String(model || '')) ? 'google' : undefined;
      let usage;
      if (stepUsageSamples.length) {
        usage = aggregateUsageSamples(stepUsageSamples, {
          adapter: 'agy', model, provider, sessionId: session.id, source: 'agy-step-usage',
        });
        if (usageValue && usage && usageValue.input_tokens === usage.input_tokens
            && usageValue.output_tokens === usage.output_tokens
            && usageValue.cache_read_tokens === usage.cache_read_tokens
            && usageValue.reasoning_tokens === usage.reasoning_tokens
            && usageValue.cache_write_tokens === usage.cache_write_tokens) {
          usage.scope = 'cumulative';
          usage.accounting_scope = 'execution';
          usage.source = 'agy-step-usage+result-total-verified';
        } else {
          usage.scope = 'unknown';
          usage.accounting_scope = 'unknown';
          usage.complete = false;
          usage.source = 'agy-step-usage-partial';
        }
      } else if (usageValue) {
        usage = aggregateUsageSamples([{
          value: { ...usageValue, trusted: false },
          scope: 'unknown', accounting_scope: 'unknown', source: 'agy-result-event-unverified',
        }], { adapter: 'agy', model, provider, sessionId: session.id, accounting_scope: 'unknown', source: 'agy-result-event-unverified' });
      }
      if (usage) onUsage?.(session.error?.code === 'session_mismatch'
        ? { ...usage, accounting_scope: 'unknown', identity_consistent: false, trusted: false, complete: false } : usage);
      if (timedOut) return reject(withExit(describeStop('AGY', timedOut, timeoutLabel), { code: null, signal: null, timedOut: true, stderr_bytes: stderrBytes }));
      if (session.finish()) return reject(session.error);
      if (protocolError) return reject(new Error(protocolError));
      // A failed turn's own message says more than the exit code after it.
      if (code !== 0) return reject(withExit(finalResult?.status === 'ERROR' && finalResult.error ? `AGY reported an error: ${agyErrorText(finalResult.error)}` : `AGY exited with code ${code ?? signal ?? 'unknown'}`, { code, signal: signal || null, timedOut: false, stderr_bytes: stderrBytes }));
      if (!finalResult) return reject(new Error('AGY exited without a final result event.'));
      resolve(finalResult);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(`${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`);
  });
}

export async function runAgyWorker(ctx) {
  const raw = await runAgy(ctx);
  let candidate = normalizeAgyResult(raw);
  if (!raw.structured_output && typeof raw.response === 'string') {
    try { candidate = JSON.parse(raw.response); } catch { /* CLI reports can accompany ordinary prose. */ }
  }
  const result = resolveWorkerCompletion(candidate, ctx.getRecordedResult, ctx.completionMode);
  if (!result || !['completed', 'blocked'].includes(result.status) || typeof result.result !== 'string' || !result.result.trim()) {
    throw new Error('AGY final result did not match the worker result contract.');
  }
  return result;
}

export const agyAdapter = {
  id: 'agy',
  metadata: agyMetadata,
  getCommand: getAgyCommand,
  listModels: listAgyModels,
  validate: validateAgyWorker,
  run: runAgyWorker,
};
