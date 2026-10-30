// queenctl setup: installs the Queen skill where the user's agent harnesses
// load skills from (registry in harnesses.js). Scope `global` is the user's
// home, `local` is one project. Global installs link to this checkout; local
// installs are editable copies, kept out of git through .git/info/exclude.
// Every install is recorded in $QUEEN_DATA_DIR/installs.json so doctor and
// --uninstall know about it. Earlier versions installed a `queen-setup` skill
// and wrote ~/.codex/skills as well as ~/.agents/skills (Codex then listed the
// skill twice); setup removes Queen's own leftovers. An existing entry that
// is not Queen's is left alone unless --force is given. Windows gets a
// junction, which needs no administrator rights.
import { cp, lstat, mkdir, mkdtemp, readFile, readlink, realpath, rename, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HARNESSES, SKILL_FOLDERS, detectHarnesses, globalSkillFolders, harnessById, skillsFolder } from './harnesses.js';

const SKILLS = ['queen'];
// Skills and names earlier versions installed; setup removes Queen's own links and copies of them.
const RETIRED_SKILLS = ['queen-setup', 'queen-planner'];
const skillsRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'skills');
export const SKILL_COPY_MARKER = '.queen-install.json';

const exists = (file) => lstat(file).then(() => true, () => false);
const resolved = (file) => realpath(file).catch(() => null);
const contains = (parent, child) => {
  const relative = path.relative(parent, child);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};

// Resolve existing ancestors before creating directories, so a --dir alias
// cannot create a new installation inside the shipped source tree.
async function installationDir(dir) {
  try { return await realpath(dir); }
  catch (error) {
    const parent = path.dirname(dir);
    if (error.code !== 'ENOENT' || parent === dir) throw error;
    return path.join(await installationDir(parent), path.basename(dir));
  }
}

// A marker identifies a copy from this checkout, not an arbitrary directory
// named queen. Both the installer and doctor use the same ownership check.
export async function isManagedSkillCopy(dir, skill) {
  try {
    if (!(await lstat(dir)).isDirectory()) return false;
    const marker = JSON.parse(await readFile(path.join(dir, SKILL_COPY_MARKER), 'utf8'));
    return marker.version === 1 && marker.skill === skill &&
      typeof marker.source_root === 'string' && path.isAbsolute(marker.source_root) &&
      await resolved(marker.source_root) === await resolved(path.dirname(skillsRoot));
  } catch { return false; }
}

async function installCopy(dir, skill, target, destination, present) {
  // Finish copying before moving the old installation. A failed publish rolls
  // back the old directory/link, rather than leaving a half-written skill.
  const staging = await mkdtemp(path.join(dir, `.${skill}-install-`));
  const prepared = path.join(staging, 'prepared');
  const previous = path.join(staging, 'previous');
  let cleanup = true;
  try {
    await cp(target, prepared, { recursive: true, dereference: true });
    await writeFile(path.join(prepared, SKILL_COPY_MARKER), `${JSON.stringify({
      version: 1, skill, source_root: await realpath(path.dirname(skillsRoot)),
    }, null, 2)}\n`);
    if (present) await rename(destination, previous);
    try { await rename(prepared, destination); }
    catch (error) {
      if (present) {
        try { await rename(previous, destination); }
        catch (rollbackError) {
          cleanup = false;
          throw new AggregateError([error, rollbackError], `Could not restore ${destination}; the previous installation remains at ${previous}.`);
        }
      }
      throw error;
    }
  } finally {
    if (cleanup) await rm(staging, { recursive: true, force: true });
  }
  return { dir, skill, status: present ? 'refreshed' : 'installed', mode: 'copy', path: destination, target };
}

async function installInto(dir, skill, target, { force, copy }) {
  const link = path.join(dir, skill);
  // Never replace the shipped source, even if --dir resolves through a link.
  const destination = path.join(await installationDir(dir), skill);
  const shipped = await realpath(skillsRoot);
  if (contains(shipped, destination) || contains(destination, shipped)) {
    return { dir, skill, status: 'skipped', reason: 'The installation overlaps the shipped skill source.' };
  }
  await mkdir(dir, { recursive: true });
  if (skill === 'queen') {
    const legacy = path.join(dir, 'queen-planner');
    if (await exists(legacy) && (await lstat(legacy)).isSymbolicLink() && await resolved(legacy) === target) await unlink(legacy);
  }
  const present = await exists(link);
  if (present) {
    const linked = (await lstat(link)).isSymbolicLink();
    const ownLink = linked && await resolved(link) === target;
    const ownCopy = await isManagedSkillCopy(link, skill);
    if (!copy && (ownLink || ownCopy)) return { dir, skill, status: 'already installed' };
    if (!ownLink && !ownCopy) {
      if (!force) return { dir, skill, status: 'skipped', reason: `${link} exists and is not this skill; use --force to replace it` };
      if (!linked) return { dir, skill, status: 'skipped', reason: `${link} is not a link; remove it yourself` };
    }
    if (copy) return installCopy(dir, skill, target, link, present);
    await unlink(link);
  }
  if (copy) return installCopy(dir, skill, target, link, present);
  await symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir');
  return { dir, skill, status: 'installed', link, target };
}


// 'link' or 'copy' when `entry` is Queen's own installation of `skill` from
// this checkout (a link is recognised even once its target is gone), else null.
export async function ownedEntry(entry, skill) {
  let info;
  try { info = await lstat(entry); } catch { return null; }
  if (info.isSymbolicLink()) {
    const raw = await readlink(entry).catch(() => null);
    if (!raw) return null;
    const target = path.resolve(path.dirname(entry), raw);
    const root = await resolved(skillsRoot) || skillsRoot;
    if (target === path.join(skillsRoot, skill) || target === path.join(root, skill)) return 'link';
    const real = await resolved(entry);
    return real && real === await resolved(path.join(skillsRoot, skill)) ? 'link' : null;
  }
  return await isManagedSkillCopy(entry, skill) ? 'copy' : null;
}

// `queen-planner` was the queen skill under its old name, so it is a link to skills/queen.
const sourceOf = (skill) => (skill === 'queen-planner' ? 'queen' : skill);

async function removeOwn(dir, skill, { linksOnly = false } = {}) {
  const entry = path.join(dir, skill);
  const kind = await ownedEntry(entry, sourceOf(skill));
  if (!kind || (linksOnly && kind !== 'link')) return null;
  if (kind === 'link') await unlink(entry); else await rm(entry, { recursive: true, force: true });
  return { dir, skill, status: 'removed', path: entry };
}

// Queen's own leftovers from earlier versions in the user-level folders.
export async function staleEntries(home = os.homedir()) {
  const found = [];
  for (const dir of globalSkillFolders(home)) {
    for (const skill of RETIRED_SKILLS) if (await ownedEntry(path.join(dir, skill), sourceOf(skill))) found.push(path.join(dir, skill));
  }
  return found;
}

const installsFile = (dataDir) => path.join(dataDir, 'installs.json');
export async function readInstalls(dataDir) {
  try {
    const record = JSON.parse(await readFile(installsFile(dataDir), 'utf8'));
    return Array.isArray(record.installs) ? record.installs.filter((item) => item && typeof item.path === 'string') : [];
  } catch { return []; }
}
async function writeInstalls(dataDir, installs) {
  await mkdir(dataDir, { recursive: true });
  await writeFile(installsFile(dataDir), `${JSON.stringify({ version: 1, installs }, null, 2)}\n`);
}

// Keep a project's installed skill out of git without touching .gitignore.
async function excludeFromGit(project, paths) {
  try {
    const out = await new Promise((resolve, reject) => execFile('git', ['rev-parse', '--git-path', 'info/exclude'], { cwd: project, windowsHide: true },
      (error, stdout) => (error ? reject(error) : resolve(stdout.trim()))));
    const file = path.resolve(project, out);
    const current = await readFile(file, 'utf8').catch(() => '');
    const lines = paths.map((item) => `/${path.relative(project, item).split(path.sep).join('/')}`).filter((line) => !current.split('\n').includes(line));
    if (!lines.length) return [];
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `${current}${current && !current.endsWith('\n') ? '\n' : ''}${lines.join('\n')}\n`);
    return lines;
  } catch { return []; }
}

function parseSetupArgs(args) {
  const options = { harnesses: null, dirs: [], scope: null, project: null, copy: false, link: false, force: false, yes: false, detect: false, uninstall: false };
  const value = (i) => (args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : null);
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--copy' || arg === '--link' || arg === '--force' || arg === '--yes' || arg === '--detect' || arg === '--uninstall') options[arg.slice(2)] = true;
    else if (arg === '-y') options.yes = true;
    else if (arg === '--dir' && value(i)) options.dirs.push(path.resolve(args[++i]));
    else if (arg === '--harness' && value(i)) options.harnesses = args[++i].split(',').map((id) => id.trim()).filter(Boolean);
    else if (arg === '--scope' && value(i)) options.scope = args[++i];
    else if (arg === '--project' && value(i)) options.project = path.resolve(args[++i]);
    else return null;
  }
  if (options.copy && options.link) return null;
  if (options.scope && !['global', 'local'].includes(options.scope)) return null;
  return options;
}

// Numbered questions on stderr, so stdout stays machine-readable JSON.
async function ask(detected) {
  const { createInterface } = await import('node:readline/promises');
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    process.stderr.write('Which agents do you use? (detected ones are marked *)\n');
    detected.forEach((item, index) => process.stderr.write(`  ${index + 1}) ${item.detected ? '*' : ' '} ${item.label}${item.reason ? `  (${item.reason})` : ''}\n`));
    const picked = (await rl.question('Numbers separated by commas, "a" for all, Enter for the marked ones: ')).trim().toLowerCase();
    const ids = picked === 'a' ? detected.map((item) => item.id)
      : picked ? picked.split(/[\s,]+/).map((n) => detected[Number(n) - 1]?.id).filter(Boolean)
        : detected.filter((item) => item.detected).map((item) => item.id);
    const scope = (await rl.question('Install for 1) every project (global, default) or 2) this project only? ')).trim() === '2' ? 'local' : 'global';
    return { ids, scope };
  } finally { rl.close(); }
}

function describeTargets(ids, scope, project, home) {
  const folders = new Map();
  for (const id of ids) {
    const harness = harnessById(id);
    const dir = skillsFolder(harness, scope, { home, project });
    if (!folders.has(dir)) folders.set(dir, []);
    folders.get(dir).push(harness.id);
  }
  return folders;
}

export async function setupCommand(args, { dataDir }) {
  const options = parseSetupArgs(args);
  if (!options) return false;
  const home = os.homedir();
  const detected = detectHarnesses({ home });
  if (options.detect) {
    process.stdout.write(`${JSON.stringify({ harnesses: detected.map((item) => ({ ...item, folder: skillsFolder(harnessById(item.id), 'global', { home }) })), data_dir: dataDir })}\n`);
    return true;
  }
  const unknown = (options.harnesses || []).filter((id) => id !== 'all' && id !== 'detected' && !harnessById(id));
  if (unknown.length) throw new Error(`Unknown harness: ${unknown.join(', ')}. Known: ${HARNESSES.map((h) => h.id).join(', ')}, all, detected.`);

  let ids = null;
  let scope = options.scope;
  if (options.harnesses) {
    ids = options.harnesses.flatMap((id) => (id === 'all' ? HARNESSES.map((h) => h.id) : id === 'detected' ? detected.filter((d) => d.detected).map((d) => d.id) : [id]));
  } else if (!options.dirs.length && !options.uninstall) {
    if (process.stdin.isTTY && process.stderr.isTTY && !options.yes) {
      const answers = await ask(detected);
      ids = answers.ids;
      scope ||= answers.scope;
    } else if (options.yes) ids = detected.filter((d) => d.detected).map((d) => d.id);
    else {
      process.stdout.write(`${JSON.stringify({ harnesses: detected, note: 'Choose with --harness <ids|all|detected> or accept the detected agents with --yes. Add --scope local for the current project only.' })}\n`);
      process.exitCode = 1;
      return true;
    }
  }
  scope ||= 'global';
  const project = options.project || process.cwd();

  const targets = {};
  for (const skill of SKILLS) {
    targets[skill] = await resolved(path.join(skillsRoot, skill, 'SKILL.md')).then((file) => file && path.dirname(file));
    if (!targets[skill]) throw new Error(`The ${skill} skill was not found in ${skillsRoot}.`);
  }

  const installs = await readInstalls(dataDir);

  if (options.uninstall) {
    const dirs = new Set([...globalSkillFolders(home), ...options.dirs, ...installs.map((item) => path.dirname(item.path))]);
    if (options.harnesses) for (const [dir] of describeTargets(ids, scope, project, home)) dirs.add(dir);
    const results = [];
    for (const dir of dirs) for (const skill of [...SKILLS, ...RETIRED_SKILLS]) results.push(await removeOwn(dir, skill));
    const removed = results.filter(Boolean);
    const gone = new Set(removed.map((item) => item.path));
    await writeInstalls(dataDir, installs.filter((item) => !gone.has(item.path) && !gone.has(path.join(path.dirname(item.path), path.basename(item.path)))));
    process.stdout.write(`${JSON.stringify({ results: removed })}\n`);
    return true;
  }

  if (!ids?.length && !options.dirs.length) throw new Error('No agent detected. Pass --harness <ids> (see queenctl setup --detect) or --dir <skills folder>.');
  const folders = ids?.length ? describeTargets(ids, scope, project, home) : new Map();
  for (const dir of options.dirs) if (!folders.has(dir)) folders.set(dir, []);
  const mode = options.copy || (scope === 'local' && !options.link && ids?.length) ? 'copy' : 'link';

  if (scope === 'local' && ids?.length) {
    if (!(await stat(project).catch(() => null))?.isDirectory()) throw new Error(`${project} is not a directory.`);
    const data = path.resolve(dataDir);
    if (contains(project, data) || contains(data, project)) throw new Error('The project folder and QUEEN_DATA_DIR must not contain each other.');
  }

  const results = [];
  for (const [dir] of folders) for (const skill of SKILLS) results.push(await installInto(dir, skill, targets[skill], { force: options.force, copy: mode === 'copy' }));

  // Remove Queen's own leftovers from earlier versions (user-level folders).
  const removed = [];
  if (scope === 'global') {
    for (const dir of globalSkillFolders(home)) for (const skill of RETIRED_SKILLS) {
      const gone = await removeOwn(dir, skill);
      if (gone) removed.push(gone);
    }
    const shared = path.join(home, ...SKILL_FOLDERS.agents.global.split('/'));
    if (folders.has(shared)) {
      const codex = await removeOwn(path.join(home, '.codex', 'skills'), 'queen', { linksOnly: true });
      if (codex) removed.push({ ...codex, reason: 'Codex also reads ~/.agents/skills, so it listed the skill twice.' });
    }
  }

  const okStatus = new Set(['installed', 'refreshed', 'already installed']);
  const kept = installs.filter((item) => !results.some((r) => okStatus.has(r.status) && path.join(r.dir, r.skill) === item.path) && !removed.some((r) => r.path === item.path));
  for (const result of results) {
    if (!okStatus.has(result.status)) continue;
    const destination = path.join(result.dir, result.skill);
    kept.push({
      path: destination, skill: result.skill, scope: options.dirs.includes(result.dir) ? 'custom' : scope,
      mode: result.mode || ((await lstat(destination)).isSymbolicLink() ? 'link' : 'copy'), harnesses: folders.get(result.dir) || [],
      ...(scope === 'local' && !options.dirs.includes(result.dir) ? { project_root: project } : {}),
    });
  }
  await writeInstalls(dataDir, kept);

  let excluded = [];
  if (scope === 'local' && ids?.length) {
    excluded = await excludeFromGit(project, results.filter((r) => okStatus.has(r.status) && contains(project, r.dir)).map((r) => path.join(r.dir, r.skill)));
  }

  const summary = [...folders].map(([dir, who]) => `${dir}${who.length ? `  <- ${who.map((id) => harnessById(id).label).join(', ')}` : ''}`);
  process.stdout.write(`${JSON.stringify({
    scope: options.dirs.length && !ids?.length ? 'custom' : scope, mode, skills: targets, results, removed, ...(excluded.length ? { git_excluded: excluded } : {}),
    note: 'Most agents list new skills right away; restart one that does not show `queen`. Next: queenctl service start, then queenctl doctor.',
  })}\n`);
  if (process.stderr.isTTY) process.stderr.write(`Installed the Queen skill (${mode}):\n  ${summary.join('\n  ')}\n`);
  if (results.some((result) => result.status === 'skipped')) process.exitCode = 1;
  return true;
}
