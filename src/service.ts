import { spawn } from 'node:child_process';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  WORKER_EFFORT,
  WORKER_MODEL,
  ensurePrivateDir,
  loadWorkflow,
  openDatabase,
  packageRoot,
  readWorkOrder,
  resolveProjectRoot,
  sha256,
  stateDir,
  validateWorkOrder,
  type TerminalStatus,
  type Workflow,
} from './core.ts';

const directory = stateDir();
ensurePrivateDir(directory);
const artifactsRoot = join(directory, 'artifacts');
ensurePrivateDir(artifactsRoot);
const database = openDatabase(directory);
const tokenPath = join(directory, 'token');
const connectionPath = join(directory, 'connection.json');
const token = existsSync(tokenPath) ? readFileSync(tokenPath, 'utf8').trim() : randomBytes(32).toString('hex');
if (!existsSync(tokenPath)) writeFileSync(tokenPath, `${token}\n`, { mode: 0o600 });
chmodSync(tokenPath, 0o600);
const browserBootstrap = randomBytes(32).toString('hex');
const browserSession = randomBytes(32).toString('hex');
let browserBootstrapAvailable = true;
const launchProjectRoot = resolveProjectRoot(process.cwd());

const root = packageRoot();
const discoveryProfilePath = join(root, 'worker-profiles', 'discovery.md');
const resultSchemaPath = join(root, 'worker-profiles', 'result.schema.json');
const publicRoot = join(root, 'public');

type JobRow = {
  id: string;
  project_root: string;
  work_order_path: string;
  work_order_text: string;
  workflow_json: string;
  status: string;
  result_json: string | null;
};

function send(response: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
  });
  response.end(body);
}

function sendText(response: ServerResponse, status: number, body: string, contentType = 'text/plain; charset=utf-8'): void {
  response.writeHead(status, {
    'content-type': contentType,
    'content-length': Buffer.byteLength(body),
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    'referrer-policy': 'no-referrer',
  });
  response.end(body);
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function cookieValue(request: IncomingMessage, name: string): string | undefined {
  for (const part of (request.headers.cookie || '').split(';')) {
    const [key, ...value] = part.trim().split('=');
    if (key === name) return value.join('=');
  }
}

function authKind(request: IncomingMessage): 'bearer' | 'browser' | null {
  if (request.headers.authorization === `Bearer ${token}`) return 'bearer';
  const session = cookieValue(request, 'queenctl_session');
  return session && safeEqual(session, browserSession) ? 'browser' : null;
}

function sendPublic(response: ServerResponse, filename: string, contentType: string): void {
  sendText(response, 200, readFileSync(join(publicRoot, filename), 'utf8'), contentType);
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  let body = '';
  for await (const chunk of request) {
    body += chunk;
    if (body.length > 1_000_000) throw new Error('request body exceeds 1 MB');
  }
  try {
    return JSON.parse(body || '{}') as Record<string, unknown>;
  } catch {
    throw new Error('request body must be valid JSON');
  }
}

function findJob(id: string): JobRow | undefined {
  return database.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as JobRow | undefined;
}

function updateJob(id: string, status: string, result: unknown = null): void {
  database.prepare('UPDATE jobs SET status = ?, result_json = ?, updated_at = ? WHERE id = ?').run(
    status,
    result === null ? null : JSON.stringify(result),
    new Date().toISOString(),
    id,
  );
}

function workerRun(profileHash: string, sessionId: string, status: string) {
  return {
    role: 'discovery',
    model: WORKER_MODEL,
    effort: WORKER_EFFORT,
    profile_version: 1,
    profile_sha256: profileHash,
    session_id: sessionId,
    status,
  };
}

function failureEnvelope(
  job: JobRow,
  workflow: Workflow,
  profileHash: string,
  code: string,
  message: string,
  artifacts: string[] = [],
  sessionId = '',
  status: TerminalStatus = 'failed',
) {
  return {
    schema_version: 1,
    job_id: job.id,
    status,
    workflow: { id: workflow.id, name: workflow.name, version: workflow.version },
    worker_runs: [workerRun(profileHash, sessionId, status)],
    summary: message,
    evidence: [],
    artifacts,
    changed_files: [],
    validation: [],
    warnings: [],
    unresolved_questions: [],
    worktree: null,
    error: { code, message },
  };
}

function failUnexpectedly(id: string, error: unknown): void {
  const job = findJob(id);
  if (!job) return;
  const workflow = JSON.parse(job.workflow_json) as Workflow;
  let profileHash = '';
  try {
    profileHash = sha256(readFileSync(discoveryProfilePath));
  } catch {}
  const message = error instanceof Error ? error.message : String(error);
  updateJob(id, 'failed', failureEnvelope(job, workflow, profileHash, 'INTERNAL_ERROR', message));
}

function runProcess(executable: string, args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string; error?: Error }> {
  return new Promise((resolveProcess) => {
    const child = spawn(executable, args, { cwd, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (result: { code: number; stdout: string; stderr: string; error?: Error }) => {
      if (!settled) {
        settled = true;
        resolveProcess(result);
      }
    };
    const append = (current: string, chunk: Buffer): string => {
      const next = current + chunk.toString('utf8');
      if (next.length > 5_000_000) child.kill('SIGTERM');
      return next.slice(0, 5_000_000);
    };
    child.stdout.on('data', (chunk: Buffer) => (stdout = append(stdout, chunk)));
    child.stderr.on('data', (chunk: Buffer) => (stderr = append(stderr, chunk)));
    child.once('error', (error) => finish({ code: -1, stdout, stderr, error }));
    child.once('close', (code) => finish({ code: code ?? -1, stdout, stderr }));
  });
}

async function runJob(id: string): Promise<void> {
  const job = findJob(id);
  if (!job) return;
  const workflow = JSON.parse(job.workflow_json) as Workflow;
  const profile = readFileSync(discoveryProfilePath, 'utf8');
  const profileHash = sha256(profile);
  const artifactDirectory = join(artifactsRoot, id);
  mkdirSync(artifactDirectory, { recursive: true, mode: 0o700 });
  const stdoutPath = join(artifactDirectory, 'agy.json');
  const stderrPath = join(artifactDirectory, 'agy.stderr.log');
  updateJob(id, 'running');

  const prompt = `${profile}\n\n# Work Order\n\n${job.work_order_text}`;
  const args = [
    '--new-project',
    '--print',
    prompt,
    '--model',
    WORKER_MODEL,
    '--effort',
    WORKER_EFFORT,
    '--mode',
    'plan',
    '--sandbox',
    '--output-format',
    'json',
    '--json-schema',
    resultSchemaPath,
  ];
  const processResult = await runProcess(process.env.QUEENCTL_AGY_PATH || 'agy', args, job.project_root);
  writeFileSync(stdoutPath, processResult.stdout, { mode: 0o600 });
  writeFileSync(stderrPath, processResult.stderr, { mode: 0o600 });
  const artifacts = [stdoutPath, stderrPath];

  if (processResult.error || processResult.code !== 0) {
    const message = processResult.error?.message || processResult.stderr.trim() || `agy exited with code ${processResult.code}`;
    const result = failureEnvelope(job, workflow, profileHash, 'AGY_FAILED', message, artifacts);
    updateJob(id, 'failed', result);
    return;
  }

  let wrapper: Record<string, any>;
  try {
    wrapper = JSON.parse(processResult.stdout) as Record<string, any>;
  } catch {
    const result = failureEnvelope(job, workflow, profileHash, 'INVALID_AGY_WRAPPER', 'agy did not return valid wrapper JSON', artifacts);
    updateJob(id, 'failed', result);
    return;
  }

  const output = wrapper.structured_output as Record<string, any> | undefined;
  if (!output || typeof output.summary !== 'string' || !['succeeded', 'failed', 'needs_user_action'].includes(output.status)) {
    const result = failureEnvelope(
      job,
      workflow,
      profileHash,
      'INVALID_WORKER_RESULT',
      'agy wrapper did not contain a valid structured_output payload',
      artifacts,
      String(wrapper.conversation_id || ''),
    );
    updateJob(id, 'failed', result);
    return;
  }

  const status = output.status as TerminalStatus;
  const result = {
    schema_version: 1,
    job_id: id,
    status,
    workflow: { id: workflow.id, name: workflow.name, version: workflow.version },
    worker_runs: [workerRun(profileHash, String(wrapper.conversation_id || ''), status)],
    summary: output.summary,
    evidence: output.evidence || [],
    artifacts,
    changed_files: [],
    validation: output.validation || [],
    warnings: output.warnings || [],
    unresolved_questions: output.unresolved_questions || [],
    worktree: null,
    error: output.error || null,
  };
  updateJob(id, status, result);
}

for (const stale of database.prepare("SELECT * FROM jobs WHERE status IN ('queued', 'running')").all() as JobRow[]) {
  const workflow = JSON.parse(stale.workflow_json) as Workflow;
  const profileHash = sha256(readFileSync(discoveryProfilePath));
  updateJob(stale.id, 'failed', failureEnvelope(stale, workflow, profileHash, 'SERVICE_RESTARTED', 'service restarted before the job completed'));
}

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url || '/', 'http://localhost');
    if (request.method === 'GET' && url.pathname === '/' && url.searchParams.has('setup')) {
      if (!browserBootstrapAvailable || !safeEqual(url.searchParams.get('setup') || '', browserBootstrap)) {
        return sendText(response, 401, 'Invalid or expired GUI link.');
      }
      browserBootstrapAvailable = false;
      response.writeHead(303, {
        location: '/',
        'set-cookie': `queenctl_session=${browserSession}; HttpOnly; SameSite=Strict; Path=/`,
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
      });
      return response.end();
    }

    const authentication = authKind(request);
    if (!authentication) return send(response, 401, { error: 'unauthorized; open the GUI URL printed when the service starts' });

    if (authentication === 'browser' && request.method !== 'GET') {
      const expectedOrigin = `http://${request.headers.host}`;
      if (request.headers.origin !== expectedOrigin) return send(response, 403, { error: 'invalid request origin' });
    }

    if (request.method === 'GET' && url.pathname === '/') return sendPublic(response, 'index.html', 'text/html; charset=utf-8');
    if (request.method === 'GET' && url.pathname === '/app.css') return sendPublic(response, 'app.css', 'text/css; charset=utf-8');
    if (request.method === 'GET' && url.pathname === '/app.js') return sendPublic(response, 'app.js', 'text/javascript; charset=utf-8');
    if (request.method === 'GET' && url.pathname === '/v1/health') return send(response, 200, { status: 'ok' });
    if (request.method === 'GET' && url.pathname === '/v1/gui/context') {
      return send(response, 200, { project_root: launchProjectRoot, workflow: loadWorkflow(launchProjectRoot) });
    }

    if (request.method === 'POST' && url.pathname === '/v1/gui/jobs') {
      if (authentication !== 'browser') return send(response, 403, { error: 'GUI session required' });
      const body = await readJson(request);
      if (typeof body.work_order !== 'string') return send(response, 400, { error: 'work_order must be a string' });
      validateWorkOrder(body.work_order);
      const workflow = loadWorkflow(launchProjectRoot);
      const id = randomUUID();
      const now = new Date().toISOString();
      database.prepare(`
        INSERT INTO jobs (id, project_root, work_order_path, work_order_text, workflow_json, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'queued', ?, ?)
      `).run(id, launchProjectRoot, 'gui://work-order', body.work_order, JSON.stringify(workflow), now, now);
      send(response, 202, { job_id: id });
      queueMicrotask(() => void runJob(id).catch((error) => failUnexpectedly(id, error)));
      return;
    }

    if (request.method === 'POST' && url.pathname === '/v1/jobs') {
      const body = await readJson(request);
      if (typeof body.cwd !== 'string' || typeof body.work_order_path !== 'string') {
        return send(response, 400, { error: 'cwd and work_order_path must be strings' });
      }
      const projectRoot = resolveProjectRoot(body.cwd);
      const workOrder = readWorkOrder(body.cwd, body.work_order_path);
      const workflow = loadWorkflow(projectRoot);
      const id = randomUUID();
      const now = new Date().toISOString();
      database.prepare(`
        INSERT INTO jobs (id, project_root, work_order_path, work_order_text, workflow_json, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'queued', ?, ?)
      `).run(id, projectRoot, workOrder.path, workOrder.text, JSON.stringify(workflow), now, now);
      send(response, 202, { job_id: id });
      queueMicrotask(() => void runJob(id).catch((error) => failUnexpectedly(id, error)));
      return;
    }

    const match = request.method === 'GET' ? url.pathname.match(/^\/v1\/jobs\/([0-9a-f-]+)$/) : null;
    if (match) {
      const job = findJob(match[1]);
      if (!job) return send(response, 404, { error: 'job not found' });
      return send(response, 200, job.result_json ? JSON.parse(job.result_json) : { job_id: job.id, status: job.status });
    }

    send(response, 404, { error: 'not found' });
  } catch (error) {
    send(response, 400, { error: error instanceof Error ? error.message : String(error) });
  }
});

const port = Number(process.env.QUEENCTL_PORT ?? 47123);
server.listen(port, '127.0.0.1', () => {
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('service did not bind a TCP port');
  const serviceUrl = `http://127.0.0.1:${address.port}`;
  const guiUrl = `${serviceUrl}/?setup=${browserBootstrap}`;
  writeFileSync(connectionPath, `${JSON.stringify({ url: serviceUrl, gui_url: guiUrl, pid: process.pid })}\n`, { mode: 0o600 });
  process.stderr.write(`queenctl service listening on 127.0.0.1:${address.port}\n`);
  process.stderr.write(`queenctl GUI: ${guiUrl}\n`);
});

function shutdown(): void {
  server.close(() => {
    try {
      unlinkSync(connectionPath);
    } catch {}
    database.close();
    process.exit(0);
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
