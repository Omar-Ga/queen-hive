// Where each agent harness loads skills from, and how to tell it is installed.
// Verified against codex-cli 0.159.2, opencode 2.0.19, agy 1.4.11 and claude
// 2.1.301 (2026-10-30; project folders are searched from the working
// directory up to the repository root); the rest follow the harnesses' docs.
//
// Skill folders are shared: Codex, OpenCode, Gemini CLI, Cursor, Copilot and
// Roo all read ~/.agents/skills, so one install there serves them all, and
// installing a second copy into ~/.codex/skills would list the skill twice
// in Codex. Claude Code reads only ~/.claude/skills (OpenCode and Cursor read
// it too), Antigravity (agy) only its own folder, Cline only ~/.cline/skills.
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findExecutable } from './platform.js';

const under = (base, relative) => path.join(base, ...relative.split('/'));

// Folder key -> user-level folder (relative to the home directory) and
// project folder (relative to the project root).
export const SKILL_FOLDERS = {
  agents: { global: '.agents/skills', local: '.agents/skills' },
  claude: { global: '.claude/skills', local: '.claude/skills' },
  // agy 1.4.11 reads ~/.gemini/config/skills (shared with the IDE) and
  // ~/.gemini/antigravity-cli/skills, plus the workspace .agents/skills, but
  // not ~/.agents/skills (probed headlessly 2026-10-30). One folder is enough;
  // installing in both could list the skill twice.
  antigravity: { global: '.gemini/config/skills', local: '.agents/skills' },
  cline: { global: '.cline/skills', local: '.cline/skills' },
};

// `home`: folders under ~ whose existence shows the harness was used.
// `bin`: executable looked up on PATH.
export const HARNESSES = [
  { id: 'claude', label: 'Claude Code', folder: 'claude', bin: 'claude', home: ['.claude'] },
  { id: 'codex', label: 'Codex', folder: 'agents', bin: 'codex', home: ['.codex'] },
  { id: 'opencode', label: 'OpenCode', folder: 'agents', bin: 'opencode', home: ['.config/opencode', '.local/share/opencode'] },
  { id: 'antigravity', label: 'Antigravity (agy)', folder: 'antigravity', bin: 'agy', home: ['.gemini/antigravity-cli', '.gemini/config'] },
  // ~/.gemini is shared with Antigravity, so Gemini CLI is detected by its binary only.
  { id: 'gemini', label: 'Gemini CLI', folder: 'agents', bin: 'gemini', home: [] },
  { id: 'cursor', label: 'Cursor', folder: 'agents', bin: null, home: ['.cursor'] },
  { id: 'copilot', label: 'GitHub Copilot', folder: 'agents', bin: null, home: ['.copilot'] },
  { id: 'roo', label: 'Roo Code', folder: 'agents', bin: null, home: ['.roo'] },
  { id: 'cline', label: 'Cline', folder: 'cline', bin: null, home: ['.cline'] },
  { id: 'agents', label: 'Other agents (shared ~/.agents folder)', folder: 'agents', bin: null, home: ['.agents'] },
];

export const harnessById = (id) => HARNESSES.find((harness) => harness.id === id);

export function skillsFolder(harness, scope, { home = os.homedir(), project } = {}) {
  const relative = SKILL_FOLDERS[harness.folder][scope];
  return under(scope === 'local' ? project : home, relative);
}

// Which harnesses look installed, and why.
export function detectHarnesses({ home = os.homedir(), env = process.env } = {}) {
  return HARNESSES.map((harness) => {
    const binary = harness.bin ? findExecutable(harness.bin, env) : null;
    const folder = harness.home.find((relative) => existsSync(under(home, relative)));
    const reason = binary ? `\`${harness.bin}\` on PATH` : folder ? `~/${folder} exists` : null;
    return { id: harness.id, label: harness.label, detected: Boolean(reason), reason };
  });
}

// Every user-level skills folder any harness uses, for cleanup and doctor.
export function globalSkillFolders(home = os.homedir()) {
  return [...new Set(Object.values(SKILL_FOLDERS).map((folder) => under(home, folder.global))), under(home, '.codex/skills')];
}
