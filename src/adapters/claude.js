import { readFileSync } from 'node:fs';
import { resolveWorkerCompletion } from './completion.js';
import { describeStop, killProcessTree, superviseWorker } from '../proc.js';
import { aggregateUsageSamples } from '../usage.js';
import { trackSession } from './session.js';
import { execCli, spawnCli } from '../platform.js';

export const CLAUDE_DEFAULT_MODEL = 'sonnet';
export const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

// Claude Code has no model-listing command. These are the aliases it
// documents (each follows the latest model of its family) and the current
// full IDs; any other model name still runs.
const CLAUDE_MODELS = [
  { id: 'fable', label: 'Fable (latest)' },
  { id: 'opus', label: 'Opus (latest)' },
  { id: 'sonnet', label: 'Sonnet (latest)' },
  { id: 'haiku', label: 'Haiku (latest)' },
  { id: 'claude-fable-5-1', label: 'Claude Fable 5.1' },
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5' },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' },
];

// Variables that tie a process to a running Claude Code session. A service
// started from inside Claude Code (the Queen often is one) inherits them;
// workers must start as independent sessions with their own effort.
const HOST_SESSION_ENV = [
  'CLAUDECODE', 'CLAUDE_PID', 'CLAUDE_EFFORT', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_HOST_SESSION_ID', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN',
];

export function getClaudeCommand() {
  return process.env.QUEEN_CLAUDE_PATH || 'claude';
}

export function normalizeClaudeEffort(value) {
  const normalized = String(value || '').trim().toLowerCase();
  return CLAUDE_EFFORTS.includes(normalized) ? normalized : null;
}

export function claudeMetadata() {
  return {
    id: 'claude',
    label: 'Claude Code',
    cli: 'claude',
    origin: 'Anthropic CLI',
    install: 'npm install -g @anthropic-ai/claude-code',
    signIn: 'run `claude auth login`',
    defaultModel: CLAUDE_DEFAULT_MODEL,
    modelFormat: 'any',
    supportsEffort: true,
    effortLevels: [...CLAUDE_EFFORTS],
    // Unset effort leaves the choice to Claude Code, whose default depends on the model.
    defaultEffort: null,
    supportsResume: true,
    supportsVariant: false,
    modelPicker: 'list+custom',
  };
}

export function validateClaudeWorker({ model, effort, variant } = {}, workerName = 'Worker', { modelOptional = false } = {}) {
  const blankModel = typeof model !== 'string' || !model.trim();
  if (blankModel && !(modelOptional && (model === undefined || model === null || typeof model === 'string'))) {
    return `Worker '${workerName}' must specify a model ID.`;
  }
  if (effort !== undefined && effort !== null && String(effort).trim() !== '' && !normalizeClaudeEffort(effort)) {
    return `Worker '${workerName}' has invalid thinking level '${effort}'. Must be one of: ${CLAUDE_EFFORTS.join(', ')}.`;
  }
  if (variant !== undefined && variant !== null && String(variant).trim() !== '') {
    return `Worker '${workerName}' uses the Claude Code adapter, which does not support an OpenCode variant. Remove variant or switch to the OpenCode adapter.`;
  }
  return null;
}

// Confirms the CLI starts and is signed in (`auth status` exits 1 when it is
// not), then offers the known aliases and IDs.
export async function listClaudeModels({ command, timeoutMs } = {}) {
  let stdout;
  try { ({ stdout } = await execCli(command || getClaudeCommand(), ['auth', 'status', '--json'], { timeout: timeoutMs ?? 15_000 })); }
  catch (error) {
    let status = null;
    try { status = JSON.parse(error.stdout || ''); } catch { /* not a status report */ }
    if (status?.loggedIn === false) throw new Error('Claude Code is not signed in.');
    throw error;
  }
  let status = null;
  try { status = JSON.parse(stdout); } catch { /* older output: the CLI started, which is enough */ }
  if (status?.loggedIn === false) throw new Error('Claude Code is not signed in.');
  return CLAUDE_MODELS.map((model) => ({ ...model, efforts: [...CLAUDE_EFFORTS] }));
}

export function claudeWorkerEnv(env) {
  const clean = { ...env };
  for (const name of HOST_SESSION_ENV) delete clean[name];
  return clean;
}

// The result event's usage covers this invocation only, resumed or not.
// Anthropic reports input without cache reads and cache writes, and output
// with thinking included.
export function normalizeClaudeUsage(usage, costUsd) {
  if (!usage || typeof usage !== 'object') return null;
  const count = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : undefined);
  const input = count(usage.input_tokens);
  const cacheRead = count(usage.cache_read_input_tokens);
  const cacheWrite = count(usage.cache_creation_input_tokens);
  const output = count(usage.output_tokens);
  const thinking = count(usage.output_tokens_details?.thinking_tokens);
  const billedInput = input !== undefined && cacheRead !== undefined && cacheWrite !== undefined
    ? input + cacheRead + cacheWrite : undefined;
  return {
    ...(billedInput !== undefined ? { input_tokens: billedInput } : {}),
    ...(output !== undefined ? { output_tokens: output } : {}),
    ...(cacheRead !== undefined ? { cache_read_tokens: cacheRead, cached_input_tokens: cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cache_write_tokens: cacheWrite } : {}),
    ...(thinking !== undefined ? { reasoning_tokens: thinking } : {}),
    ...(typeof costUsd === 'number' && Number.isFinite(costUsd) && costUsd >= 0 ? { provider_cost_usd: costUsd } : {}),
    complete: billedInput !== undefined && output !== undefined,
  };
}

// Claude Code's own error text (an unknown model, a rejected request), first
// line only, capped.
function claudeErrorText(text) {
  return String(text || '').trim().split('\n')[0].slice(0, 500);
}

function toolResultText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part) => (typeof part?.text === 'string' ? part.text : '')).filter(Boolean).join('\n');
}

export function runClaude({ command, cwd, model, effort, prompt, schemaPath, timeoutMs, timeoutLabel, onActivity, onDiagnostic, onUsage, onTranscript, onSpawn, env, resumeSessionId, onSession, getRecordedResult, completionMode, stderrPath }) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      const args = ['-p', '--output-format', 'stream-json', '--verbose', '--model', model || CLAUDE_DEFAULT_MODEL, '--permission-mode', 'bypassPermissions'];
      if (effort) args.push('--effort', effort);
      if (resumeSessionId) args.push('--resume', resumeSessionId);
      // --json-schema takes the schema itself, not a path.
      if (!getRecordedResult) args.push('--json-schema', readFileSync(schemaPath, 'utf8'));
      child = spawnCli(command, args, { cwd, env: claudeWorkerEnv(env || process.env), shell: false, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
      onSpawn?.(child);
    } catch (error) {
      reject(new Error(`Could not start Claude Code: ${error.message}`));
      return;
    }

    let buffer = '';
    let finalResult = null;
    let protocolError = null;
    let stderrBytes = 0;
    let timedOut = false;
    const session = trackSession({ resumeSessionId, onSession, stop: () => killProcessTree(child, 'SIGTERM') });
    const pendingTools = new Map();
    const timeout = superviseWorker(child, { timeoutMs, onTimeout: (reason) => { timedOut = reason; }, stderrPath });
    child.stdout.setEncoding('utf8');
    // Stderr is untrusted: count bytes for metadata, never forward content.
    child.stderr.on('data', (chunk) => {
      stderrBytes += Buffer.byteLength(chunk);
      onActivity?.({ kind: 'process' });
      onDiagnostic?.({ kind: 'process', bytes: Buffer.byteLength(chunk) });
    });

    const consumeLine = (line) => {
      if (!line.trim()) return;
      let event;
      try { event = JSON.parse(line); }
      catch { protocolError = 'Claude Code emitted malformed stream-json output.'; killProcessTree(child, 'SIGTERM'); return; }
      session.observe(event.session_id);
      if (event.type === 'assistant') {
        for (const block of Array.isArray(event.message?.content) ? event.message.content : []) {
          if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
            // A failed API call arrives as a synthetic assistant message.
            onTranscript?.(event.is_api_error_message
              ? { kind: 'error', role: 'status', content: block.text }
              : { kind: 'message', role: 'assistant', content: block.text });
          } else if (block?.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.trim()) {
            onTranscript?.({ kind: 'reasoning', role: 'assistant', content: block.thinking });
          } else if (block?.type === 'tool_use') {
            // A tool is recorded once, when its result arrives.
            pendingTools.set(block.id, { name: block.name, input: block.input, at: Date.now() });
            onActivity?.({ kind: 'tool', tool: block.name });
            onDiagnostic?.({ kind: 'tool', tool: block.name, bytes: Buffer.byteLength(line) });
          }
        }
        onActivity?.({ kind: 'step' });
      } else if (event.type === 'user') {
        for (const block of Array.isArray(event.message?.content) ? event.message.content : []) {
          if (block?.type !== 'tool_result') continue;
          const call = pendingTools.get(block.tool_use_id) || {};
          pendingTools.delete(block.tool_use_id);
          const output = toolResultText(block.content);
          const details = [call.input !== undefined ? `Arguments:\n${typeof call.input === 'string' ? call.input : JSON.stringify(call.input)}` : '', output ? `Output:\n${output}` : '', block.is_error ? 'Status: error' : ''].filter(Boolean).join('\n\n') || JSON.stringify(block);
          onTranscript?.({ kind: 'tool', role: 'tool', tool: call.name || 'Tool', content: details, collapsed: true, ...(call.at ? { duration_ms: Date.now() - call.at } : {}) });
        }
        onActivity?.({ kind: 'step' });
      } else if (event.type === 'result') {
        finalResult = event;
      }
    };

    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = lines.pop();
      lines.forEach(consumeLine);
    });
    child.on('error', (error) => { timeout.clear(); reject(new Error(`Could not start Claude Code (${command}): ${error.message}`)); });
    child.on('close', (code, signal) => {
      timeout.clear();
      const withExit = (message, exit) => {
        const error = new Error(message);
        error.exit = exit;
        return error;
      };
      if (buffer.trim()) consumeLine(buffer);
      const usageValue = normalizeClaudeUsage(finalResult?.usage, finalResult?.total_cost_usd);
      if (usageValue) {
        const usage = aggregateUsageSamples([{ value: usageValue, scope: 'cumulative', source: 'claude-result-usage', sampleId: finalResult.uuid }], {
          adapter: 'claude', model, provider: 'anthropic', sessionId: session.id, accounting_scope: 'execution', source: 'claude-result-usage',
        });
        if (usage) onUsage?.(session.error?.code === 'session_mismatch'
          ? { ...usage, accounting_scope: 'unknown', identity_consistent: false, trusted: false, complete: false } : usage);
      }
      if (timedOut) return reject(withExit(describeStop('Claude Code', timedOut, timeoutLabel), { code: null, signal: null, timedOut: true, stderr_bytes: stderrBytes }));
      if (session.finish()) return reject(session.error);
      if (protocolError) return reject(new Error(protocolError));
      // A failed turn's own message says more than the exit code after it.
      const turnError = finalResult?.is_error ? `Claude Code reported an error: ${claudeErrorText(finalResult.result || finalResult.subtype)}` : null;
      if (code !== 0) return reject(withExit(turnError || `Claude Code exited with code ${code ?? signal ?? 'unknown'}`, { code, signal: signal || null, timedOut: false, stderr_bytes: stderrBytes }));
      if (!finalResult) return reject(new Error('Claude Code exited without a final result event.'));
      if (turnError) return reject(new Error(turnError));
      const denied = Array.isArray(finalResult.permission_denials) ? finalResult.permission_denials : [];
      if (denied.length) return reject(new Error(`Claude Code reported denied actions: ${[...new Set(denied.map((item) => item?.tool_name || 'unknown'))].join(', ')}`));
      let candidate = finalResult.structured_output;
      if (candidate === undefined || candidate === null) {
        try { candidate = JSON.parse(finalResult.result); } catch { /* CLI reports can accompany ordinary prose. */ }
      }
      let result;
      try { result = resolveWorkerCompletion(candidate, getRecordedResult, completionMode); }
      catch (error) { return reject(error); }
      if (!result || !['completed', 'blocked'].includes(result.status) || typeof result.result !== 'string' || !result.result.trim()) {
        return reject(new Error('Claude Code final result did not match the worker result contract.'));
      }
      resolve(result);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(prompt);
  });
}

export async function runClaudeWorker(ctx) {
  return runClaude({ ...ctx, effort: normalizeClaudeEffort(ctx?.effort) });
}

export const claudeAdapter = {
  id: 'claude',
  metadata: claudeMetadata,
  getCommand: getClaudeCommand,
  listModels: listClaudeModels,
  validate: validateClaudeWorker,
  normalizeEffort: normalizeClaudeEffort,
  run: runClaudeWorker,
};
