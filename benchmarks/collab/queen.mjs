// An automated Queen for the Queen-led arms: a Claude Code agent that acts for the user. It holds the
// specification, writes the work order, submits the job, and then follows up with the workers through
// `queenctl wait / reply / close` without reading any code. Its tokens are the "orchestrator" spend.
import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

const CLAUDE = process.env.QUEEN_CLAUDE_PATH || path.join(homedir(), '.local/bin/claude');

const COMMON = (ctx) => `You are the Queen: an orchestrator of AI coding workers, acting for the user. You hand work to workers, read their reports and talk to them the way a user would.

HARD RULES
- You never read, open, list, run or edit the project's code or files yourself (no cat, sed, grep, ls, head, node, editors on anything inside ${ctx.project}). Everything you know about the code is what the workers tell you. If a report is incomplete, unclear or contradicts the specification, ask the worker.
- You use the shell only to run \`queenctl\` (and to write your work-order file at ${ctx.orderFile}).
- Workers cannot see the specification below: you hold it. They see only the work order you write, plus the project folder (a stub solution.js, examples.json and \`node check.mjs\` for a few visible examples; the real acceptance suite is hidden and much larger, with many edge cases).

THE USER'S TASK
Have the workers implement \`${ctx.fn}\` in solution.js (a dependency-free ES module) so that it behaves exactly as this specification says:

--- SPECIFICATION ---
${ctx.spec}
--- END SPECIFICATION ---

COMMANDS (run them in the shell; your working directory is the project folder)
- \`queenctl submit ${ctx.orderFile} --workflow "${ctx.workflowName}"\` submits the job; the coder starts at once. The receipt is JSON with job_id.
- \`queenctl wait <job_id>\` blocks until the coder has reported; it prints JSON whose awaiting_queen.report is the worker's report.
- \`queenctl reply <job_id> <worker> "<message>"\` writes to a worker in its own session, like a user following up; it prints the worker's answer. Use \`-f <file>\` for long messages.
- \`queenctl close <job_id> --result "<one paragraph>"\` ends the job. A job you never close stays open.
The workers are: ${ctx.workers}.`;

const FLOW = {
  base: `YOUR FLOW
1. Write the work order (a file at ${'{orderFile}'}): everything the coder needs to implement the task correctly, including the rules and the constraints that matter. It only knows what you put in it.
2. Submit it, run \`queenctl wait\`, read the coder's report.
3. Close the job (\`queenctl close\`) with a one-paragraph result. Do not follow up.`,
  hub: `YOUR FLOW
1. Write the work order (a file at ${'{orderFile}'}): everything the coder needs to implement the task correctly, including the rules and the constraints that matter. It only knows what you put in it.
2. Submit it, run \`queenctl wait\`, read the coder's report. Compare it with the specification: if something required is missing, unclear, or not verified, \`queenctl reply\` to the coder and ask ("did you do X?"); it will answer or fix it.
3. Then have the reviewer look at the work: \`queenctl reply <job_id> reviewer "..."\` telling it what to look for, based on the specification (the rules and edge cases that matter most). The reviewer can read and run the code but must NOT edit it: it reports concrete mismatches. You never talk to the code yourself.
4. Relay the reviewer's findings to the coder with \`queenctl reply <job_id> coder "..."\`; the coder fixes and reports. Repeat steps 3-4 at most 3 times, until the reviewer reports nothing left.
5. Close the job with a one-paragraph result.`,
  direct: `YOUR FLOW
1. Write the work order (a file at ${'{orderFile}'}): everything the coder needs to implement the task correctly, including the rules and the constraints that matter. It only knows what you put in it.
2. Submit it, run \`queenctl wait\`, read the coder's report. Compare it with the specification: if something required is missing, unclear, or not verified, \`queenctl reply\` to the coder and ask; it will answer or fix it.
3. Then \`queenctl reply <job_id> reviewer "..."\` telling it what to look for, based on the specification (the rules and edge cases that matter most), and instruct it to send its concrete findings DIRECTLY to the coder (workers can talk to each other here: the reviewer uses \`queenctl ask coder "..."\`) and to answer you with what was found and what was fixed. The reviewer can read and run the code but must NOT edit it. Do this at most 3 times, until nothing is left.
4. Ask the coder (\`queenctl reply\`) whether everything the reviewer raised is resolved, then close the job with a one-paragraph result.`,
};

export function queenPrompt(ctx, scenario) {
  return `${COMMON(ctx)}\n\n${FLOW[scenario].replaceAll('{orderFile}', ctx.orderFile)}\n\nWork efficiently and keep your messages to the workers short and precise. When the job is closed, reply "DONE".`;
}

// Runs the Queen to completion. Returns { usage, toolCalls, peeks, durationMs, error }.
export async function runQueen({ ctx, scenario, env, cwd, timeoutMs }) {
  await mkdir(path.dirname(ctx.orderFile), { recursive: true });
  const args = ['-p', '--model', 'haiku', '--effort', 'medium', '--output-format', 'stream-json', '--verbose',
    '--permission-mode', 'bypassPermissions', '--tools', 'Bash'];
  const clean = { ...env };
  for (const key of Object.keys(clean)) if (/^CLAUDE(CODE|_CODE)/.test(key) || key === 'CLAUDECODE') delete clean[key];
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn(CLAUDE, args, { cwd, env: clean, stdio: ['pipe', 'pipe', 'pipe'] });
    let buffer = '', final = null, error = null;
    const toolCalls = [];
    const timer = setTimeout(() => { error = 'queen timed out'; child.kill('SIGKILL'); }, timeoutMs);
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      buffer += chunk;
      const lines = buffer.split('\n'); buffer = lines.pop();
      for (const line of lines) {
        let event; try { event = JSON.parse(line); } catch { continue; }
        if (event.type === 'assistant') for (const block of event.message?.content || []) if (block.type === 'tool_use') toolCalls.push(String(block.input?.command ?? JSON.stringify(block.input)));
        if (event.type === 'result') final = event;
      }
    });
    child.stderr.on('data', () => {});
    child.on('close', () => {
      clearTimeout(timer);
      const u = final?.usage || {};
      const usage = { input: (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0), cached: u.cache_read_input_tokens || 0, output: u.output_tokens || 0, turns: final?.num_turns || 0 };
      // Reading the project's code is against the rules: any shell command touching solution.js or the project folder other than queenctl/the order file.
      const peeks = toolCalls.filter((c) => !/queenctl/.test(c) && (c.includes(ctx.project) || /solution\.js|examples\.json|check\.mjs/.test(c)) && !c.includes(ctx.orderFile));
      resolve({ usage, toolCalls: toolCalls.length, peeks, durationMs: Date.now() - started, error: error || (final?.is_error ? String(final.result || 'queen failed').slice(0, 200) : null) });
    });
    child.stdin.end(queenPrompt(ctx, scenario));
  });
}
