// queenctl install-skill: links this checkout's skills (queen, queen-setup)
// into agents' skills folders, or installs editable managed copies with --copy.
// Without --dir it uses the skills folder of every
// agent home that exists: ~/.agents (read by OpenCode and most others),
// ~/.codex, ~/.claude and ~/.gemini/config (Claude Code and Antigravity read
// only their own folder, never ~/.agents). An existing entry pointing
// elsewhere is left alone unless --force is given; a link to the queen skill
// under its old name `queen-planner` is removed. Windows gets a junction,
// which needs no administrator rights.
import { cp, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Agent home folder -> its user skills folder, relative to the home directory.
export const AGENT_SKILL_DIRS = { '.claude': '.claude/skills', '.codex': '.codex/skills', '.agents': '.agents/skills', '.gemini': '.gemini/config/skills' };
const SKILLS = ['queen', 'queen-setup'];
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

export async function installSkillCommand(args) {
  const dirs = [];
  let force = false;
  let copy = false;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--force') force = true;
    else if (args[i] === '--copy') copy = true;
    else if (args[i] === '--dir' && args[i + 1] && !args[i + 1].startsWith('--')) dirs.push(path.resolve(args[++i]));
    else return false;
  }
  if (copy && !dirs.length) throw new Error('--copy requires --dir <skills folder> for the current harness.');
  const targets = {};
  for (const skill of SKILLS) {
    targets[skill] = await resolved(path.join(skillsRoot, skill, 'SKILL.md')).then((file) => file && path.dirname(file));
    if (!targets[skill]) throw new Error(`The ${skill} skill was not found in ${skillsRoot}.`);
  }
  if (!dirs.length) {
    for (const [home, skills] of Object.entries(AGENT_SKILL_DIRS)) {
      if ((await stat(path.join(os.homedir(), home)).catch(() => null))?.isDirectory()) dirs.push(path.join(os.homedir(), skills));
    }
    if (!dirs.length) throw new Error(`No agent home found (~/${Object.keys(AGENT_SKILL_DIRS).join(', ~/')}). Pass --dir <skills folder>.`);
  }
  const results = [];
  for (const dir of [...new Set(dirs)]) for (const skill of SKILLS) results.push(await installInto(dir, skill, targets[skill], { force, copy }));
  process.stdout.write(`${JSON.stringify({ skills: targets, results, note: 'Restart your agent so it picks up new skills.' })}\n`);
  if (results.some((result) => result.status === 'skipped')) process.exitCode = 1;
  return true;
}
