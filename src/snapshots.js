// Turn snapshots: what each worker turn changed in the target. Before and after every
// turn the service records the target's files as a git tree in a private repository in
// the job folder (`<job dir>/snapshots.git`, its index `snapshots.index`). The project's
// own `.git` is only read: its objects are borrowed through `alternates` and its index
// seeds ours, so only changed files are hashed and nothing is written into the project.
// Git projects only; ignored files (.gitignore, info/exclude) are left out as git does.
import { execFile } from 'node:child_process';
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

const MAX_PATCH = 400_000;

function git(args, { cwd, env = {}, maxBuffer = 64 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', ...env }, maxBuffer, windowsHide: true }, (error, stdout, stderr) => {
      if (error) { error.message = String(stderr || error.message).trim().slice(0, 500); reject(error); } else resolve(stdout);
    });
  });
}

// One repository per job; snapshot calls for a job run one at a time (they share an index).
const repos = new Map();

async function prepare(jobDir, projectRoot) {
  let lines;
  try { lines = (await git(['rev-parse', '--show-toplevel', '--git-common-dir', '--show-prefix'], { cwd: projectRoot })).split('\n'); }
  catch { return { unavailable: 'the target is not a git repository' }; }
  const [top, commonDir, prefix = ''] = lines;
  const gitDir = path.join(jobDir, 'snapshots.git');
  const index = path.join(jobDir, 'snapshots.index');
  const common = path.resolve(projectRoot, commonDir);
  await git(['init', '-q', '--bare', gitDir]);
  await writeFile(path.join(gitDir, 'objects', 'info', 'alternates'), `${path.join(common, 'objects')}\n`);
  try { await mkdir(path.join(gitDir, 'info'), { recursive: true }); await writeFile(path.join(gitDir, 'info', 'exclude'), await readFile(path.join(common, 'info', 'exclude'))); } catch {}
  // The project's index carries stat data for every tracked file: starting from it, the
  // first snapshot hashes only what differs from it.
  let seeded = false;
  try { const own = (await git(['rev-parse', '--git-path', 'index'], { cwd: projectRoot })).trim(); await copyFile(path.resolve(projectRoot, own), index); seeded = true; } catch {}
  return { top, prefix: prefix.trim(), gitDir, index, seeded, env: { GIT_DIR: gitDir, GIT_WORK_TREE: top, GIT_INDEX_FILE: index } };
}

function repoFor(jobDir, projectRoot) {
  let entry = repos.get(jobDir);
  if (!entry) { entry = { ready: prepare(jobDir, projectRoot), queue: Promise.resolve() }; repos.set(jobDir, entry); }
  return entry;
}

// The target's files now, as a tree ID (null when snapshots are unavailable).
export function snapshotTree(jobDir, projectRoot) {
  const entry = repoFor(jobDir, projectRoot);
  const next = entry.queue.then(async () => {
    const repo = await entry.ready;
    if (repo.unavailable) return { tree: null, unavailable: repo.unavailable };
    const spec = repo.prefix ? [repo.prefix] : ['.'];
    try { await git(['add', '-A', '--', ...spec], { cwd: repo.top, env: repo.env }); }
    catch (error) {
      // A seeded index git cannot use (split index, newer format): start a fresh one.
      if (!repo.seeded) throw error;
      repo.seeded = false; await rm(repo.index, { force: true });
      await git(['add', '-A', '--', ...spec], { cwd: repo.top, env: repo.env });
    }
    return { tree: (await git(['write-tree'], { cwd: repo.top, env: repo.env })).trim() };
  });
  entry.queue = next.catch(() => {});
  return next.catch((error) => ({ tree: null, unavailable: `snapshot failed: ${error.message}` }));
}

// Paths are relative to the target (the project root the job runs in).
export async function changedFiles(jobDir, projectRoot, before, after) {
  if (!before || !after || before === after) return [];
  const repo = await repoFor(jobDir, projectRoot).ready;
  const out = await git(['diff', '--name-status', '--no-renames', '-z', before, after], { cwd: repo.top, env: { GIT_DIR: repo.gitDir } });
  const parts = out.split('\0').filter(Boolean);
  const files = [];
  for (let i = 0; i + 1 < parts.length; i += 2) files.push({ status: parts[i], path: repo.prefix && parts[i + 1].startsWith(repo.prefix) ? parts[i + 1].slice(repo.prefix.length) : parts[i + 1] });
  return files;
}

export async function treeDiff(jobDir, projectRoot, before, after, { stat = false } = {}) {
  if (!before || !after) return { text: '', truncated: false };
  const repo = await repoFor(jobDir, projectRoot).ready;
  const args = ['diff', '--no-color', '--no-ext-diff', ...(stat ? ['--stat'] : []), before, after, '--', ...(repo.prefix ? [repo.prefix] : [])];
  const text = await git(args, { cwd: repo.top, env: { GIT_DIR: repo.gitDir }, maxBuffer: 256 * 1024 * 1024 });
  return text.length > MAX_PATCH ? { text: text.slice(0, MAX_PATCH), truncated: true } : { text, truncated: false };
}

export function forgetSnapshots(jobDir) { repos.delete(jobDir); }

// Allowed-path patterns for `spawn --paths`: `dir/` or `dir` (that folder), globs with
// `*` (within one folder), `**` (any depth) and `?`. Relative to the target.
export function pathMatcher(patterns) {
  const regexes = patterns.map((raw) => {
    let p = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!/[*?]/.test(p)) p = `${p.replace(/\/+$/, '')}/**`;
    let re = '';
    for (let i = 0; i < p.length; i++) {
      const c = p[i];
      if (c === '*' && p[i + 1] === '*') { i += 1; if (p[i + 1] === '/') { i += 1; re += '(?:.*/)?'; } else re += '.*'; }
      else if (c === '*') re += '[^/]*';
      else if (c === '?') re += '[^/]';
      else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
    return new RegExp(`^${re}$`);
  });
  return (file) => regexes.some((r) => r.test(file));
}

export function validPathPatterns(value) {
  return Array.isArray(value) && value.length > 0 && value.length <= 50
    && value.every((p) => typeof p === 'string' && p.trim() && p.length <= 300 && !path.isAbsolute(p) && !p.split(/[\\/]/).includes('..'));
}
