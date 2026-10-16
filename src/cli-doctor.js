// queenctl doctor: one report on everything Queen needs, each check with a
// fix. Used by people and by the queen-setup skill. Prints JSON; exits 1 when
// something required is missing.
import { execFile } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { getAdapterCommand, listAdapterIds } from './adapters/registry.js';
import { AGENT_SKILL_DIRS } from './cli-install.js';
import { activePersonalityId } from './personality.js';
import { commandInvocation, findExecutable, isWindows } from './platform.js';

const run = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SIGN_IN = { agy: 'run `agy` once and sign in', codex: 'run `codex login`', opencode: 'run `opencode providers login` (the opencode/*-free models need no sign-in)', claude: 'run `claude auth login`' };
const INSTALL = {
  agy: 'install the Antigravity CLI (agy)',
  codex: 'npm install -g @openai/codex',
  opencode: 'npm install -g opencode-ai',
  claude: 'npm install -g @anthropic-ai/claude-code',
};
const MIN_NODE = [22, 13];

async function version(command) {
  const call = commandInvocation(command, ['--version']);
  try {
    const { stdout } = await run(call.file, call.args, { shell: call.shell, timeout: 15_000, windowsHide: true });
    return stdout.trim().split('\n')[0];
  } catch { return null; }
}

const realpath = (file) => { try { return realpathSync(file); } catch { return null; } };

function skillLinks() {
  const found = {};
  for (const [home, skills] of Object.entries(AGENT_SKILL_DIRS)) {
    if (!existsSync(path.join(os.homedir(), home))) continue;
    for (const skill of ['queen', 'queen-setup']) {
      const target = realpath(path.join(os.homedir(), skills, skill));
      (found[skill] ||= []).push({ home: `~/${skills}`, ok: Boolean(target) && target === realpath(path.join(repoRoot, 'skills', skill)) });
    }
  }
  return found;
}

export async function doctorCommand(args, { baseUrl, dataDir, request }) {
  if (args.length) return false;
  const checks = [];
  const add = (name, ok, detail, fix, required = true) => checks.push({ name, ok, required, detail, ...(ok ? {} : { fix }) });

  const [major, minor] = process.versions.node.split('.').map(Number);
  add('node', major > MIN_NODE[0] || (major === MIN_NODE[0] && minor >= MIN_NODE[1]), `Node ${process.versions.node}`,
    `Install Node ${MIN_NODE.join('.')} or newer (https://nodejs.org).`);
  add('platform', ['linux', 'win32'].includes(process.platform), `${process.platform} ${os.release()}`,
    'Queen supports Linux and Windows.', false);
  add('app', existsSync(path.join(repoRoot, 'node_modules')), repoRoot, `Run npm install in ${repoRoot}.`);
  add('ui', existsSync(path.join(repoRoot, 'dist', 'index.html')), 'Browser canvas build', `Run npm run build in ${repoRoot}.`, false);
  add('queenctl', Boolean(findExecutable('queenctl')), findExecutable('queenctl') || 'not on PATH',
    `Run npm link in ${repoRoot}, or use node ${path.join(repoRoot, 'src', 'cli.js')}.`, false);

  let live = null;
  try { live = await (await fetch(`${baseUrl}/v1/health`, { signal: AbortSignal.timeout(3_000) })).json(); } catch {}
  add('service', Boolean(live), live ? `${baseUrl} (data ${dataDir})` : `not answering at ${baseUrl}`, 'Run queenctl service start.');

  let models = null;
  if (live) { try { models = await request('/v1/models'); } catch {} }
  let usable = 0;
  for (const id of listAdapterIds()) {
    const command = getAdapterCommand(id);
    const found = findExecutable(command);
    const installed = found ? await version(command) : null;
    const listed = models ? (models[id] || []).length : null;
    const error = models?.errors?.[id];
    const ready = Boolean(found) && (listed === null || listed > 0);
    if (found && listed) usable += 1;
    add(`cli:${id}`, ready,
      !found ? 'not installed' : `${installed || found}${listed === null ? '' : listed ? `, ${listed} models available` : `, no models listed${error ? `: ${error.split('\n')[0]}` : ''}`}`,
      !found ? `Optional. To use it: ${INSTALL[id]}${isWindows ? ' (then open a new terminal)' : ''}.` : `Sign in: ${SIGN_IN[id]}, then queenctl models --refresh.`,
      false);
  }
  if (models) add('workers', usable > 0, `${usable} worker CLI(s) ready`, 'Install and sign in to at least one of agy, codex, opencode or claude.');

  if (live) {
    try {
      const { workflows = [] } = await request('/v1/workflows');
      const runnable = workflows.filter((workflow) => workflow.nodes?.length && !workflow.missing_models?.length);
      add('workflow', runnable.length > 0, `${runnable.length} of ${workflows.length} workflow(s) ready to run`,
        'Create one: queenctl workflow create --from code-review --model <adapter>:<model> (or New workflow in the canvas).', false);
    } catch {}
  }

  const links = skillLinks();
  const queenHomes = (links.queen || []).filter((link) => link.ok).map((link) => link.home);
  const missing = (links.queen || []).filter((link) => !link.ok).map((link) => link.home);
  add('skills', queenHomes.length > 0 && !missing.length,
    [queenHomes.length ? `queen skill in ${queenHomes.join(', ')}` : 'queen skill not installed in any agent', missing.length ? `missing from ${missing.join(', ')}` : ''].filter(Boolean).join('; '),
    'Run queenctl install-skill.', false);
  add('personality', true, await activePersonalityId(dataDir), null, false);

  const ok = checks.every((check) => check.ok || !check.required);
  process.stdout.write(`${JSON.stringify({ ok, checks }, null, 2)}\n`);
  if (!ok) process.exitCode = 1;
  return true;
}

