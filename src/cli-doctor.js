// queenctl doctor: one report on everything Queen needs, each check with a
// fix. Used by people and agents. Prints JSON; exits 1 when
// something required is missing.
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { getAdapterCommand, listAdapterMetadata } from './adapters/registry.js';
import { isManagedSkillCopy, readInstalls, staleEntries } from './cli-install.js';
import { detectHarnesses, harnessById, skillsFolder } from './harnesses.js';
import { activePersonalityId } from './personality.js';
import { commandInvocation, findExecutable, isWindows } from './platform.js';

const run = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MIN_NODE = [22, 13];

async function version(command) {
  const call = commandInvocation(command, ['--version']);
  try {
    const { stdout } = await run(call.file, call.args, { shell: call.shell, timeout: 15_000, windowsHide: true });
    return stdout.trim().split('\n')[0];
  } catch { return null; }
}

const realpath = (file) => { try { return realpathSync(file); } catch { return null; } };

// Every place Queen's skill should be: recorded installs, plus the user-level
// folder of each harness that looks installed.
async function skillInstalls(dataDir) {
  const places = new Map();
  for (const item of await readInstalls(dataDir)) if (item.skill === 'queen') places.set(item.path, { recorded: true });
  for (const found of detectHarnesses().filter((item) => item.detected)) {
    const installed = path.join(skillsFolder(harnessById(found.id), 'global'), 'queen');
    if (!places.has(installed)) places.set(installed, { recorded: false, harness: found.label });
  }
  const checked = [];
  for (const [installed, info] of places) {
    const target = realpath(installed);
    let readable = false;
    try { readable = Boolean(readFileSync(path.join(installed, 'SKILL.md'), 'utf8').trim()); } catch {}
    const present = Boolean(target) || existsSync(installed);
    const owned = Boolean(target) && (target === realpath(path.join(repoRoot, 'skills', 'queen')) || await isManagedSkillCopy(installed, 'queen'));
    checked.push({ path: installed, ok: readable && owned, present, ...info });
  }
  return checked;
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
  const adapters = listAdapterMetadata();
  for (const { id, install, signIn } of adapters) {
    const command = getAdapterCommand(id);
    const found = findExecutable(command);
    const installed = found ? await version(command) : null;
    const listed = models ? (models[id] || []).length : null;
    const error = models?.errors?.[id];
    const ready = Boolean(found) && (listed === null || listed > 0);
    if (found && listed) usable += 1;
    add(`cli:${id}`, ready,
      !found ? 'not installed' : `${installed || found}${listed === null ? '' : listed ? `, ${listed} models available` : `, no models listed${error ? `: ${error.split('\n')[0]}` : ''}`}`,
      !found ? `Optional. To use it: ${install}${isWindows ? ' (then open a new terminal)' : ''}.` : `Sign in: ${signIn}, then queenctl models --refresh.`,
      false);
  }
  if (models) add('workers', usable > 0, `${usable} worker CLI(s) ready`, `Install and sign in to at least one of ${adapters.map((adapter) => adapter.cli).join(', ')}.`);
  // Team-room live delivery needs Codex to trust Queen's hook; without it Codex
  // teammates still talk, but notes reach them only at their next turn.
  const codexPath = findExecutable(getAdapterCommand('codex'));
  if (codexPath) {
    try {
      const { inspectCodexRoomHook } = await import('./codex-hook-trust.js');
      const hook = await inspectCodexRoomHook({ codexPath, queenctlPath: path.join(dataDir, 'bin', isWindows ? 'queenctl.cmd' : 'queenctl') });
      add('room:codex-hook', hook.status === 'trusted', `Codex ${hook.status === 'trusted' ? 'trusts' : `does not trust (${hook.status})`} Queen's team-room hook`,
        'Run queenctl room trust-codex so Codex teammates get notes while they work.', false);
    } catch (error) {
      add('room:codex-hook', false, `could not check: ${error.message}`, 'Run queenctl room trust-codex.', false);
    }
  }

  if (live) {
    try {
      const { workflows = [] } = await request('/v1/workflows');
      const runnable = workflows.filter((workflow) => workflow.nodes?.length && !workflow.missing_models?.length);
      add('workflow', runnable.length > 0, `${runnable.length} of ${workflows.length} workflow(s) ready to run`,
        'Create one: queenctl workflow create --from code-review --model <adapter>:<model> (or New workflow in the canvas).', false);
    } catch {}
  }

  const installs = await skillInstalls(dataDir);
  const stale = await staleEntries();
  const good = installs.filter((item) => item.ok);
  const broken = installs.filter((item) => !item.ok && (item.recorded || item.present));
  const absent = installs.filter((item) => !item.ok && !item.recorded && !item.present);
  const tilde = (file) => file.replace(os.homedir(), '~');
  add('skills', good.length > 0 && !broken.length && !stale.length,
    [good.length ? `queen skill in ${good.map((item) => tilde(path.dirname(item.path))).join(', ')}` : 'queen skill not installed in any agent',
      broken.length ? `damaged or not Queen's: ${broken.map((item) => tilde(item.path)).join(', ')}` : '',
      stale.length ? `leftover from an older version: ${stale.map(tilde).join(', ')}` : '',
      good.length && absent.length ? `not installed for ${absent.map((item) => item.harness).join(', ')}` : ''].filter(Boolean).join('; '),
    'Run queenctl setup.', false);
  add('personality', true, await activePersonalityId(dataDir), null, false);

  const ok = checks.every((check) => check.ok || !check.required);
  process.stdout.write(`${JSON.stringify({ ok, checks }, null, 2)}\n`);
  if (!ok) process.exitCode = 1;
  return true;
}
