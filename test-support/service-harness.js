// Shared by the tests that run a real Queen service: a free port, the spawned
// service with its output captured, readiness, the service token and an
// authenticated `request`. Lives outside test/ so `node --test` does not run it.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export async function availablePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

// `env` is added to the process environment; it must name QUEEN_DATA_DIR (its
// service.token is read). A given QUEEN_PORT is kept, so a test can restart on
// the same port. The service stops when the test ends.
export async function launchService(t, { env = {}, cwd = repoRoot, args = [] } = {}) {
  const port = env.QUEEN_PORT ? Number(env.QUEEN_PORT) : await availablePort();
  const url = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [path.join(repoRoot, 'src/service.js'), ...args], {
    cwd, env: { ...process.env, ...env, QUEEN_PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => { output += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk) => { output += chunk; });
  const stop = async () => {
    if (child.exitCode !== null) return;
    child.kill('SIGTERM');
    await Promise.race([once(child, 'exit'), new Promise((resolve) => setTimeout(resolve, 5_000))]);
  };
  t.after(stop);
  for (let i = 0; i < 300; i += 1) {
    try { if ((await fetch(`${url}/v1/health`)).ok) break; } catch { /* not listening yet */ }
    if (child.exitCode !== null) assert.fail(output);
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  assert.match(output, /Queen service listening/, output);
  const token = (await readFile(path.join(env.QUEEN_DATA_DIR, 'service.token'), 'utf8')).trim();
  const request = async (route, options = {}) => {
    const response = await fetch(`${url}${route}`, { ...options, headers: { authorization: `Bearer ${token}`, ...options.headers } });
    return { response, body: await response.json() };
  };
  return { child, service: child, port, url, token, request, stop, output: () => output };
}
