// The shared workspace of a job: a scratch folder inside the project the job
// works on, at <project>/.queen/jobs/<job-id>/. Every worker of the job reads
// and writes it, and a later job can read it as a reference (`submit --from`).
// Queen's own record (prompts, results, handoffs, snapshots, transcripts) stays
// in the data directory, out of reach of workers.
//
// `.queen/` hides itself from git with a `.gitignore` holding `*` (that pattern
// also matches the file itself), so it works in any project, git or not.
import path from 'node:path';
import { lstat, mkdir, readFile, readdir, rm, writeFile, rename } from 'node:fs/promises';

export const WORKSPACE_FOLDER = '.queen';
const LISTING_LIMIT = 40;
const SCAN_LIMIT = 2_000;

function checkId(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(value)) throw new Error('Invalid job or execution ID.');
  return value;
}

export function workspaceRoot(projectRoot) { return path.join(projectRoot, WORKSPACE_FOLDER); }
export function workspacePath(projectRoot, jobId) { return path.join(workspaceRoot(projectRoot), 'jobs', checkId(jobId)); }
export function workspaceOutputPath(projectRoot, jobId, executionId) {
  return path.join(workspacePath(projectRoot, jobId), 'outputs', checkId(executionId));
}

export async function ensureWorkspace(projectRoot, jobId, executionId) {
  const root = workspaceRoot(projectRoot);
  await mkdir(root, { recursive: true, mode: 0o700 });
  try { await writeFile(path.join(root, '.gitignore'), '*\n', { flag: 'wx' }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const dir = workspacePath(projectRoot, jobId);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const output = workspaceOutputPath(projectRoot, jobId, executionId);
  await mkdir(output, { recursive: true, mode: 0o700 });
  return { dir, output };
}

// Relative path -> { size, mtime } for regular files, shallowest first and
// stopping after SCAN_LIMIT of them (`truncated` says so); symlinks are ignored.
export async function scanWorkspace(dir) {
  const files = new Map();
  let truncated = false;
  const pending = [dir];
  for (let next = 0; next < pending.length && !truncated; next += 1) {
    let entries;
    try { entries = await readdir(pending[next], { withFileTypes: true }); }
    catch (error) { if (error.code === 'ENOENT' && next === 0) return { files, truncated }; continue; }
    for (const entry of entries) {
      const full = path.join(pending[next], entry.name);
      if (entry.isDirectory()) { pending.push(full); continue; }
      if (!entry.isFile()) continue;
      if (files.size >= SCAN_LIMIT) { truncated = true; break; }
      try {
        const info = await lstat(full);
        files.set(path.relative(dir, full).split(path.sep).join('/'), { size: info.size, mtime: Math.round(info.mtimeMs) });
      } catch { /* removed while scanning */ }
    }
  }
  return { files, truncated };
}

// Who last changed which file. Workers run one at a time, so whatever changed
// since the previous scan was written by the execution that ran in between.
async function readIndex(file) {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.files && typeof parsed.files === 'object') return parsed;
  } catch { /* first scan, or unreadable: start over */ }
  return { last: null, files: {} };
}

export async function refreshWorkspaceIndex({ dataDir, projectRoot, jobId, current = null }) {
  const dir = workspacePath(projectRoot, jobId);
  const indexFile = path.join(dataDir, 'jobs', jobId, 'workspace-index.json');
  const index = await readIndex(indexFile);
  const { files: scanned, truncated } = await scanWorkspace(dir);
  const files = {};
  for (const [name, info] of scanned) {
    const before = index.files[name];
    const unchanged = before && before.size === info.size && before.mtime === info.mtime;
    files[name] = { ...info, ...(unchanged ? { execution_id: before.execution_id, worker: before.worker } : { execution_id: index.last?.execution_id ?? null, worker: index.last?.worker ?? null }) };
  }
  const next = { last: current ? { execution_id: current.executionId, worker: current.workerName } : index.last, files };
  const staging = `${indexFile}.tmp`;
  try {
    await mkdir(path.dirname(indexFile), { recursive: true, mode: 0o700 });
    await writeFile(staging, JSON.stringify(next), { mode: 0o600 });
    await rename(staging, indexFile);
  } catch { /* the index only improves the listing */ }
  return { files, truncated };
}

const size = (bytes) => bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;

export function formatListing(files, { limit = LISTING_LIMIT, truncated = false } = {}) {
  if (!files) return '[listed when the worker starts]';
  const names = Object.keys(files).sort();
  if (!names.length) return '(empty)';
  const lines = names.slice(0, limit).map((name) => `- ${name} (${size(files[name].size)}${files[name].worker ? `, last written by ${files[name].worker}` : ''})`);
  if (names.length > limit) lines.push(`- … and ${names.length - limit} more; list the folder to see them`);
  if (truncated) lines.push(`- … the folder holds more than ${SCAN_LIMIT} files; the rest are not listed. It should stay small.`);
  return lines.join('\n');
}

// Prompt section for one execution.
export function workspaceSection({ dir, output, files, truncated = false, reference = null }) {
  const parts = [`## Shared workspace\n\nA scratch folder shared by every worker of this job, kept inside the project but hidden from git: ${dir}\nUse it for working notes, plans, findings, test logs and anything a later worker or the user needs that does not belong in the project's own files. Read what earlier workers left before you start; update a file instead of adding a near-duplicate, and keep names descriptive. It is not part of the deliverable: do not copy scratch files into the project or ship them. Keep it small: do not copy the project, its dependencies or build output into it (refer to paths, or use git diff); large copies fill the disk. Name the files that matter in your handoff. Files do not trigger execution.\nYour own evidence folder: ${output} (put your evidence here; treat other executions' folders as read-only).\n\nCurrent files:\n${formatListing(files, { truncated })}`];
  if (reference) {
    parts.push(`### Earlier run's workspace (read-only reference)\n\nThis job continues from job ${reference.jobId}. Its workspace is ${reference.dir}. Read it for context; do not change it, and copy into your workspace anything you want to build on.\n${reference.missing ? '(That folder no longer exists.)' : formatListing(reference.files, { truncated: reference.truncated })}`);
  }
  return parts.join('\n\n');
}

export async function referenceWorkspace({ dataDir, projectRoot, jobId }) {
  const dir = workspacePath(projectRoot, jobId);
  const { files: scanned, truncated } = await scanWorkspace(dir);
  const index = await readIndex(path.join(dataDir, 'jobs', jobId, 'workspace-index.json'));
  const files = {};
  for (const [name, info] of scanned) files[name] = { ...info, worker: index.files[name]?.worker ?? null };
  return { jobId, dir, files, truncated, missing: scanned.size === 0 && !(await lstat(dir).catch(() => null)) };
}

// Removes a job's workspace; drops `.queen/` too once nothing else is in it.
export async function removeWorkspace(projectRoot, jobId) {
  const dir = workspacePath(projectRoot, jobId);
  const existed = Boolean(await lstat(dir).catch(() => null));
  await rm(dir, { recursive: true, force: true });
  const root = workspaceRoot(projectRoot);
  const jobs = path.join(root, 'jobs');
  const remaining = await readdir(jobs).catch(() => null);
  if (remaining && !remaining.length) await rm(jobs, { recursive: true, force: true });
  const left = await readdir(root).catch(() => null);
  if (left && left.every((name) => name === '.gitignore')) await rm(root, { recursive: true, force: true });
  return existed;
}

// Bytes under a folder (symlinks are not followed).
export async function folderSize(dir) {
  let total = 0;
  const pending = [dir];
  while (pending.length) {
    const current = pending.pop();
    let entries;
    try { entries = await readdir(current, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) pending.push(full);
      else { try { total += (await lstat(full)).size; } catch { /* removed while counting */ } }
    }
  }
  return total;
}

export async function workspaceExists(projectRoot, jobId) {
  const info = await lstat(workspacePath(projectRoot, jobId)).catch(() => null);
  return Boolean(info?.isDirectory());
}
