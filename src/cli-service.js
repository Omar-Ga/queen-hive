// queenctl service start|stop|status: run the Queen service in the
// background, so nobody keeps a terminal open for it. Output goes to
// $QUEEN_DATA_DIR/service.log. Stop asks the service to shut down cleanly
// over HTTP (Windows cannot send SIGTERM to another process); running jobs are
// then marked interrupted, so stop refuses while jobs run unless --force.
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function health(baseUrl) {
  try {
    const response = await fetch(`${baseUrl}/v1/health`, { signal: AbortSignal.timeout(2_000) });
    return response.ok ? await response.json() : null;
  } catch { return null; }
}

function lockPid(dataDir) {
  try { return Number(readFileSync(path.join(dataDir, 'service.lock'), 'utf8').trim()) || null; } catch { return null; }
}

function tail(file, lines = 12) {
  try { return readFileSync(file, 'utf8').trimEnd().split('\n').slice(-lines).join('\n'); } catch { return ''; }
}

export async function serviceCommand(args, { baseUrl, dataDir, request }) {
  const [action, ...rest] = args;
  const force = rest.includes('--force');
  if (rest.some((arg) => arg !== '--force') || (force && action !== 'stop')) return false;
  const logFile = path.join(dataDir, 'service.log');
  const ui = existsSync(path.join(repoRoot, 'dist', 'index.html')) ? 'built' : 'not built: run npm run build in ' + repoRoot;

  if (action === 'status') {
    const live = await health(baseUrl);
    process.stdout.write(`${JSON.stringify(live
      ? { running: true, url: baseUrl, pid: lockPid(dataDir), project_root: live.project_root, data_dir: dataDir, log: logFile, ui }
      : { running: false, url: baseUrl, data_dir: dataDir, log: logFile })}\n`);
    if (!live) process.exitCode = 1;
    return true;
  }

  if (action === 'start') {
    if (await health(baseUrl)) {
      process.stdout.write(`${JSON.stringify({ status: 'already running', url: baseUrl, pid: lockPid(dataDir), ui })}\n`);
      return true;
    }
    mkdirSync(dataDir, { recursive: true });
    const log = openSync(logFile, 'a');
    const child = spawn(process.execPath, [path.join(repoRoot, 'src', 'service.js')], {
      cwd: process.cwd(), env: process.env, detached: true, windowsHide: true, stdio: ['ignore', log, log],
    });
    closeSync(log);
    let exited = null;
    child.on('exit', (code) => { exited = code ?? 1; });
    child.unref();
    for (let i = 0; i < 60 && exited === null; i += 1) {
      if (await health(baseUrl)) {
        process.stdout.write(`${JSON.stringify({ status: 'started', url: baseUrl, pid: child.pid, data_dir: dataDir, log: logFile, ui })}\n`);
        return true;
      }
      await sleep(250);
    }
    throw new Error(`The Queen service did not start${exited !== null ? ` (exit code ${exited})` : ' within 15 seconds'}. Last log lines from ${logFile}:\n${tail(logFile)}`);
  }

  if (action === 'stop') {
    if (!await health(baseUrl)) {
      process.stdout.write(`${JSON.stringify({ status: 'not running', url: baseUrl })}\n`);
      return true;
    }
    if (!force) {
      const running = ((await request('/v1/jobs')).jobs || []).filter((job) => job.status === 'running');
      if (running.length) throw new Error(`${running.length} job(s) are running (${running.map((job) => job.job_id).join(', ')}). Stopping would interrupt them; wait for them, or pass --force.`);
    }
    const receipt = await request('/v1/service/shutdown', { method: 'POST' });
    for (let i = 0; i < 120; i += 1) {
      if (!await health(baseUrl)) {
        process.stdout.write(`${JSON.stringify({ status: 'stopped', interrupted_jobs: receipt.active_jobs || 0 })}\n`);
        return true;
      }
      await sleep(250);
    }
    throw new Error('The Queen service is still answering 30 seconds after the shutdown request.');
  }
  return false;
}
