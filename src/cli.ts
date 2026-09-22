#!/usr/bin/env node

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { stateDir } from './core.ts';

type Result = { status: string; job_id?: string; error?: unknown };

function connection(): { url: string; token: string } {
  const directory = stateDir();
  try {
    const saved = JSON.parse(readFileSync(join(directory, 'connection.json'), 'utf8')) as { url: string };
    const token = readFileSync(join(directory, 'token'), 'utf8').trim();
    return { url: process.env.QUEENCTL_URL || saved.url, token };
  } catch {
    throw Object.assign(new Error('queenctl service is not running'), { exitCode: 3 });
  }
}

async function request(path: string, init: RequestInit = {}): Promise<Response> {
  const service = connection();
  try {
    return await fetch(`${service.url}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${service.token}`, 'content-type': 'application/json', ...init.headers },
      signal: AbortSignal.timeout(5_000),
    });
  } catch {
    throw Object.assign(new Error('queenctl service is unreachable'), { exitCode: 3 });
  }
}

async function readResponse(response: Response): Promise<any> {
  const value = await response.json().catch(() => ({ error: `HTTP ${response.status}` }));
  if (!response.ok) throw Object.assign(new Error(value.error || `HTTP ${response.status}`), { exitCode: response.status < 500 ? 2 : 3 });
  return value;
}

async function waitForJob(id: string): Promise<Result> {
  while (true) {
    const result = (await readResponse(await request(`/v1/jobs/${id}`))) as Result;
    if (['succeeded', 'failed', 'needs_user_action', 'cancelled'].includes(result.status)) return result;
    await delay(200);
  }
}

function resultExitCode(status: string): number {
  if (status === 'succeeded') return 0;
  if (status === 'needs_user_action') return 5;
  return 4;
}

async function main(): Promise<void> {
  const [command, value, extra] = process.argv.slice(2);
  if (extra || !['submit', 'wait', 'health'].includes(command || '')) {
    throw Object.assign(new Error('usage: queenctl submit <work-order.md> | queenctl wait <job-id> | queenctl health'), { exitCode: 2 });
  }

  if (command === 'health') {
    if (value) throw Object.assign(new Error('usage: queenctl health'), { exitCode: 2 });
    process.stdout.write(`${JSON.stringify(await readResponse(await request('/v1/health')))}\n`);
    return;
  }

  if (!value) throw Object.assign(new Error(`queenctl ${command} requires an argument`), { exitCode: 2 });
  let id = value;
  if (command === 'submit') {
    const accepted = await readResponse(
      await request('/v1/jobs', {
        method: 'POST',
        body: JSON.stringify({ cwd: process.cwd(), work_order_path: value }),
      }),
    );
    id = accepted.job_id;
    process.stderr.write(`queenctl: job ${id} accepted\n`);
  }

  const result = await waitForJob(id);
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exitCode = resultExitCode(result.status);
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = Number(error?.exitCode) || 3;
});
