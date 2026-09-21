import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

export const WORKER_MODEL = 'gemini-3.8-flash-low';
export const WORKER_EFFORT = 'low';
export const REQUIRED_HEADINGS = [
  '## Objective',
  '## Acceptance Criteria',
  '## Constraints',
  '## Context / Artifacts',
] as const;

export type TerminalStatus = 'succeeded' | 'failed' | 'needs_user_action' | 'cancelled';

export type Workflow = {
  id: string;
  name: string;
  version: number;
  active: true;
  nodes: [{ id: string; type: 'agy'; profile: 'discovery' }];
};

export function stateDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.QUEENCTL_STATE_DIR) return resolve(env.QUEENCTL_STATE_DIR);
  return join(env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'queenctl');
}

export function ensurePrivateDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
}

export function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

export function validateWorkOrder(text: string): void {
  const lines = text.replaceAll('\r\n', '\n').split('\n');
  const headingIndexes: number[] = [];
  const headings: string[] = [];

  for (const [index, line] of lines.entries()) {
    if (line.startsWith('## ')) {
      headingIndexes.push(index);
      headings.push(line.trimEnd());
    }
  }

  if (JSON.stringify(headings) !== JSON.stringify(REQUIRED_HEADINGS)) {
    throw new Error(`work order must contain exactly these level-two headings in order: ${REQUIRED_HEADINGS.join(', ')}`);
  }

  for (const [index, heading] of REQUIRED_HEADINGS.entries()) {
    const start = headingIndexes[index] + 1;
    const end = headingIndexes[index + 1] ?? lines.length;
    if (!lines.slice(start, end).some((line) => line.trim() && !line.startsWith('### '))) {
      throw new Error(`${heading} must contain non-empty content`);
    }
  }
}

export function resolveProjectRoot(cwd: string): string {
  try {
    return execFileSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    throw new Error('current directory is not inside a Git repository');
  }
}

export function readWorkOrder(cwd: string, suppliedPath: string): { path: string; text: string } {
  const path = isAbsolute(suppliedPath) ? suppliedPath : resolve(cwd, suppliedPath);
  let details;
  try {
    details = statSync(path);
  } catch {
    throw new Error(`work order is not readable: ${path}`);
  }
  if (!details.isFile()) throw new Error(`work order is not a regular file: ${path}`);
  const text = readFileSync(path, 'utf8');
  validateWorkOrder(text);
  return { path, text };
}

export function loadWorkflow(projectRoot: string): Workflow {
  const path = join(projectRoot, '.queenctl', 'workflow.json');
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new Error(`active workflow is missing or invalid: ${path}`);
  }

  const candidate = value as Partial<Workflow>;
  const node = candidate.nodes?.[0];
  if (
    candidate.active !== true ||
    typeof candidate.id !== 'string' ||
    typeof candidate.name !== 'string' ||
    !Number.isInteger(candidate.version) ||
    candidate.nodes?.length !== 1 ||
    node?.type !== 'agy' ||
    node.profile !== 'discovery'
  ) {
    throw new Error('MVP requires exactly one active workflow containing one agy discovery node');
  }
  return candidate as Workflow;
}

export function openDatabase(directory: string): DatabaseSync {
  ensurePrivateDir(directory);
  const database = new DatabaseSync(join(directory, 'jobs.sqlite'));
  database.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      project_root TEXT NOT NULL,
      work_order_path TEXT NOT NULL,
      work_order_text TEXT NOT NULL,
      workflow_json TEXT NOT NULL,
      status TEXT NOT NULL,
      result_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;
  `);
  return database;
}

export function packageRoot(): string {
  return dirname(dirname(fileURLToPath(import.meta.url)));
}
