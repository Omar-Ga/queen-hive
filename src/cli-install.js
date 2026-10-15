// queenctl install-skill: links this checkout's skills (queen, queen-setup)
// into agents' skills folders. Without --dir it uses the skills folder of every
// agent home that exists: ~/.agents (read by OpenCode and most others),
// ~/.codex, ~/.claude and ~/.gemini/config (Claude Code and Antigravity read
// only their own folder, never ~/.agents). An existing entry pointing
// elsewhere is left alone unless --force is given; a link to the queen skill
// under its old name `queen-planner` is removed. Windows gets a junction,
// which needs no administrator rights.
import { lstat, mkdir, realpath, stat, symlink, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Agent home folder -> its user skills folder, relative to the home directory.
export const AGENT_SKILL_DIRS = { '.claude': '.claude/skills', '.codex': '.codex/skills', '.agents': '.agents/skills', '.gemini': '.gemini/config/skills' };
const SKILLS = ['queen', 'queen-setup'];
const skillsRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'skills');

const exists = (file) => lstat(file).then(() => true, () => false);
const resolved = (file) => realpath(file).catch(() => null);

async function installInto(dir, skill, target, force) {
  await mkdir(dir, { recursive: true });
  const link = path.join(dir, skill);
  if (skill === 'queen') {
    const legacy = path.join(dir, 'queen-planner');
    if (await exists(legacy) && (await lstat(legacy)).isSymbolicLink() && await resolved(legacy) === target) await unlink(legacy);
  }
  if (await exists(link)) {
    if (await resolved(link) === target) return { dir, skill, status: 'already installed' };
    if (!force) return { dir, skill, status: 'skipped', reason: `${link} exists and is not this skill; use --force to replace it` };
    if (!(await lstat(link)).isSymbolicLink()) return { dir, skill, status: 'skipped', reason: `${link} is not a link; remove it yourself` };
    await unlink(link);
  }
  await symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir');
  return { dir, skill, status: 'installed', link, target };
}

export async function installSkillCommand(args) {
  const dirs = [];
  let force = false;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--force') force = true;
    else if (args[i] === '--dir' && args[i + 1] && !args[i + 1].startsWith('--')) dirs.push(path.resolve(args[++i]));
    else return false;
  }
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
  for (const dir of dirs) for (const skill of SKILLS) results.push(await installInto(dir, skill, targets[skill], force));
  process.stdout.write(`${JSON.stringify({ skills: targets, results, note: 'Restart your agent so it picks up new skills.' })}\n`);
  if (results.some((result) => result.status === 'skipped')) process.exitCode = 1;
  return true;
}
