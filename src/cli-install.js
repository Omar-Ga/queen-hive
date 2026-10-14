// queenctl install-skill: links the Queen skill (skills/queen of this
// checkout) into agents' skills folders as `queen`. Without --dir it uses the
// skills folder of every agent home that exists (~/.claude, ~/.codex,
// ~/.agents). An existing `queen` entry pointing elsewhere is left alone
// unless --force is given; a link to this skill under the old name
// `queen-planner` is removed.
import { lstat, mkdir, realpath, stat, symlink, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const AGENT_HOMES = ['.claude', '.codex', '.agents'];
const skillDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'skills', 'queen');

const exists = (file) => lstat(file).then(() => true, () => false);
const resolved = (file) => realpath(file).catch(() => null);

async function installInto(dir, target, force) {
  await mkdir(dir, { recursive: true });
  const link = path.join(dir, 'queen');
  const legacy = path.join(dir, 'queen-planner');
  if (await exists(legacy) && (await lstat(legacy)).isSymbolicLink() && await resolved(legacy) === target) await unlink(legacy);
  if (await exists(link)) {
    if (await resolved(link) === target) return { dir, status: 'already installed' };
    if (!force) return { dir, status: 'skipped', reason: `${link} exists and is not this skill; use --force to replace it` };
    if (!(await lstat(link)).isSymbolicLink()) return { dir, status: 'skipped', reason: `${link} is not a link; remove it yourself` };
    await unlink(link);
  }
  await symlink(target, link);
  return { dir, status: 'installed', link, target };
}

export async function installSkillCommand(args) {
  const dirs = [];
  let force = false;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--force') force = true;
    else if (args[i] === '--dir' && args[i + 1] && !args[i + 1].startsWith('--')) dirs.push(path.resolve(args[++i]));
    else return false;
  }
  const target = await resolved(path.join(skillDir, 'SKILL.md')).then((file) => file && path.dirname(file));
  if (!target) throw new Error(`The Queen skill was not found at ${skillDir}.`);
  if (!dirs.length) {
    for (const home of AGENT_HOMES) {
      const agentHome = path.join(os.homedir(), home);
      if ((await stat(agentHome).catch(() => null))?.isDirectory()) dirs.push(path.join(agentHome, 'skills'));
    }
    if (!dirs.length) throw new Error(`No agent home found (~/${AGENT_HOMES.join(', ~/')}). Pass --dir <skills folder>.`);
  }
  const results = [];
  for (const dir of dirs) results.push(await installInto(dir, target, force));
  process.stdout.write(`${JSON.stringify({ skill: target, results })}\n`);
  if (results.some((result) => result.status === 'skipped')) process.exitCode = 1;
  return true;
}
