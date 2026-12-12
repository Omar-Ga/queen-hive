// Verification commands (`queenctl verify`): the Queen's own checks, run by the service
// in the target after each report a worker sends her, with the outcome attached to the
// report. The output is evidence she can trust without taking the worker's word for it.
import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { isWindows } from './platform.js';
import { killProcessGroup, killProcessTree } from './proc.js';

const LOG_LIMIT = 1_000_000;
const TAIL_CHARS = 3_000;
const KEEP_CHARS = 16_000;

// The line that sums a command up: a test runner's totals, a linter's verdict,
// else the last non-empty line. "378 passed, 2 skipped" is evidence; an exit code alone is not.
const SUMMARY = [
  /\b\d+\s+(passed|failed|failing|passing|errors?|tests?)\b.*$/i,
  /^\s*(Tests?|Test Suites|Test Files):\s.*$/i,
  /^ℹ (tests|pass|fail) \d+/,
  /\bAll checks passed\b|\bFound \d+ errors?\b|\bno (issues|problems|errors) found\b|\b\d+ (problems?|warnings?)\b/i,
  /^\s*(OK|FAILED)\b.*$/,
];
export function summaryLine(output) {
  const lines = String(output || '').split('\n').map((l) => l.replace(/\x1b\[[0-9;]*m/g, '').trim()).filter(Boolean);
  // node --test prints its totals over several lines.
  const node = ['tests', 'pass', 'fail', 'skipped'].map((k) => lines.filter((l) => l.startsWith(`ℹ ${k} `)).at(-1)).filter(Boolean);
  if (node.length >= 2) return node.map((l) => l.slice(2)).join(', ');
  for (const pattern of SUMMARY) {
    const hits = lines.filter((l) => pattern.test(l));
    if (hits.length) return hits.slice(-1)[0].slice(0, 200);
  }
  return (lines.at(-1) || '').slice(0, 200);
}

export const VERIFY_TIMEOUT_MS = (() => { const v = Number(process.env.QUEEN_VERIFY_TIMEOUT_MS ?? 900_000); return Number.isFinite(v) && v > 0 ? v : 900_000; })();

export function validVerifyCommands(value) {
  return Array.isArray(value) && value.length > 0 && value.length <= 10 && value.every((c) => typeof c === 'string' && c.trim() && c.length <= 2_000);
}

// Runs the commands in order through the shell; stops at the first failure.
export async function runVerify({ commands, cwd, env, logPath, timeoutMs = VERIFY_TIMEOUT_MS, onSpawn, onExit }) {
  const started = Date.now();
  const log = createWriteStream(logPath, { mode: 0o600 });
  let written = 0;
  let tail = '';
  const keep = (chunk) => {
    const text = chunk.toString();
    if (written < LOG_LIMIT) { log.write(text.slice(0, LOG_LIMIT - written)); written += text.length; }
    tail = (tail + text).slice(-TAIL_CHARS * 2);
  };
  const results = [];
  try {
    for (const command of commands) {
      keep(`$ ${command}\n`);
      let own = '';
      const mine = (chunk) => { own = (own + chunk.toString()).slice(-KEEP_CHARS); keep(chunk); };
      const outcome = await new Promise((resolve) => {
        const child = spawn(command, { shell: true, cwd, env, detached: !isWindows, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
        onSpawn?.(child);
        let timedOut = false;
        const timer = setTimeout(() => {
          timedOut = true; killProcessTree(child, 'SIGTERM');
          const kill = setTimeout(() => { if (child.pid) killProcessGroup(child.pid, 'SIGKILL'); }, 5_000); kill.unref?.();
        }, timeoutMs);
        child.stdout.on('data', mine); child.stderr.on('data', mine);
        child.on('error', (error) => { clearTimeout(timer); keep(`${error.message}\n`); resolve({ exit: null, timedOut }); });
        child.on('close', (code, signal) => { clearTimeout(timer); onExit?.(child); resolve({ exit: code, signal, timedOut }); });
      });
      results.push({ command, ...outcome, summary: summaryLine(own), tail: own.trimEnd().split('\n').slice(-30).join('\n').slice(-TAIL_CHARS) });
      if (outcome.exit !== 0) break;
    }
  } finally {
    await new Promise((resolve) => log.end(resolve));
  }
  const last = results.at(-1);
  const passed = results.length === commands.length && results.every((r) => r.exit === 0);
  // Each command reports its own summary line; the failing one also its own tail.
  return {
    passed,
    commands: results.map((r) => ({ command: r.command, exit: r.exit, summary: r.summary, ...(r.timedOut ? { timed_out: true } : {}) })),
    ...(passed ? {} : { failed: last?.command, tail: last?.tail || tail.slice(-TAIL_CHARS) }),
    duration_ms: Date.now() - started,
    log: logPath,
  };
}
