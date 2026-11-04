import { resolveWorkerCompletion } from './completion.js';
import { describeStop, killProcessTree, superviseWorker } from '../proc.js';
import { trackSession } from './session.js';
import { execCli, spawnCli } from '../platform.js';

const HOST_AGY_ENV_KEYS = [
  'ANTIGRAVITY_AGENT',
  'ANTIGRAVITY_AGENTAPI_EXE',
  'ANTIGRAVITY_APP_DATA_DIR',
  'ANTIGRAVITY_CONVERSATION_ID',
  'ANTIGRAVITY_CSRF_TOKEN',
  'ANTIGRAVITY_EXTRACTED_INSTALL',
  'ANTIGRAVITY_LS_ADDRESS',
  'ANTIGRAVITY_LS_VERSION',
  'ANTIGRAVITY_PERM_GRANTS',
  'ANTIGRAVITY_PROJECT_ID',
  'ANTIGRAVITY_SIDECAR_UI_TOKEN',
  'ANTIGRAVITY_SIDECAR_WEB_PORT',
  'ANTIGRAVITY_SOURCE_METADATA',
  'ANTIGRAVITY_TRAJECTORY_ID',
  'AGY_BROWSER_ACTIVE_PORT_FILE',
  'AGY_BROWSER_WS_URL',
  'CHROME_DEVTOOLS_MCP_JS',
];

function stripAntigravityPathSegments(value) {
  if (typeof value !== 'string' || !value) return '';
  return value
    .split(':')
    .filter((segment) => segment && !segment.includes('/antigravity/'))
    .join(':');
}

export function agyWorkerEnv(env = process.env) {
  const clean = { ...env };
  for (const key of HOST_AGY_ENV_KEYS) delete clean[key];
  for (const pathKey of ['LD_LIBRARY_PATH', 'GSETTINGS_SCHEMA_DIR']) {
    if (pathKey in clean) {
      const filtered = stripAntigravityPathSegments(clean[pathKey]);
      if (filtered) clean[pathKey] = filtered;
      else delete clean[pathKey];
    }
  }
  return clean;
}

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

export function runAgy({ command, cwd, model, prompt, schemaPath, timeoutMs, timeoutLabel, onActivity, onDiagnostic, onUsage, onTranscript, onSpawn, env, resumeSessionId, onSession, getRecordedResult, stderrPath }) {
  return new Promise((resolve, reject) => {
    let child;
    const workerEnv = agyWorkerEnv(env);
    try {
      child = spawnCli(command, [
        ...(resumeSessionId ? ['--conversation', resumeSessionId] : []),
        ...(workerEnv.QUEEN_JOB_DIR ? ['--add-dir', workerEnv.QUEEN_JOB_DIR] : []),
        '--model', model || 'gemini-3.8-flash-low', '--mode', 'accept-edits',
        '--dangerously-skip-permissions', '--disable-slash-commands',
        '--input-format', 'stream-json', '--output-format', 'stream-json', '--print-timeout', timeoutLabel,
        ...(!getRecordedResult ? ['--json-schema', schemaPath] : []),
      ], { cwd, env: workerEnv, shell: false, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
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
        // Preserve readable step text only in the private transcript channel.
        // AGY streams a reply as text_delta pieces of one step and reports a
        // tool once more when it is DONE, with its parameters and output.
        const step = event.step_update || {};
        const key = step.step_index ?? 'reply';
        if (typeof step.text_delta === 'string') {
          replyText.set(key, (replyText.get(key) || '') + step.text_delta);
        }
        if (step.state === 'DONE' && replyText.has(key)) {
          const text = replyText.get(key).trim();
          replyText.delete(key);
          if (text) onTranscript?.({ kind: 'message', role: 'assistant', content: text });
        }
        if (step.step_type === 'tool' && step.state === 'DONE') {
          const info = step.tool_info && typeof step.tool_info === 'object' ? step.tool_info : {};
          const tool = step.tool_name || info.name || 'tool';
          onActivity?.({ kind: 'tool', tool });
          onDiagnostic?.({ kind: 'tool', tool, bytes: Buffer.byteLength(line) });
          onTranscript?.({
            kind: 'tool',
            tool,
            state: step.status || step.state,
            input: info.parameters,
            output: info.output,
          });
          return;
        }
        const activityText = typeof event.message === 'string' ? event.message
          : typeof event.text === 'string' ? event.text
            : typeof step.message === 'string' ? step.message : '';
        if (activityText) onTranscript?.({ kind: 'activity', role: 'assistant', content: activityText });
        onActivity?.({ kind: 'step' });
        onDiagnostic?.({ kind: 'step', bytes: Buffer.byteLength(line) });
      } else if (eventType === 'result') {
        finalResult = event.result?.result || event.result;
        const u = event.result?.usage;
        if (u) onUsage?.({ input: (u.input_tokens || 0) + (u.cache_read_tokens || 0), cached: u.cache_read_tokens || 0, output: (u.output_tokens || 0) + (u.thinking_tokens || 0) });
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
      for (const [key, rawText] of replyText.entries()) {
        const text = String(rawText || '').trim();
        replyText.delete(key);
        if (text) onTranscript?.({ kind: 'message', role: 'assistant', content: text });
      }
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
  const result = resolveWorkerCompletion(candidate, ctx.getRecordedResult, ctx.completionMode, raw.response);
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
