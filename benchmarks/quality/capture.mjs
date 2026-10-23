import { spawn } from 'node:child_process';
import { appendFileSync, chmodSync, cpSync, createWriteStream, lstatSync, mkdirSync, readdirSync } from 'node:fs';
import path from 'node:path';

const real = process.env.QUALITY_REAL;
const name = process.env.QUALITY_NAME;
const args = process.argv.slice(2);
const measured = (name === 'agy' && (args[0] === '--model' || args[0] === '--conversation' || args[0] === '--new-project')) || (name === 'codex' && args[0] === 'exec') || (name === 'opencode' && args[0] === 'run');
let input = '';
if (measured) for await (const part of process.stdin) input += part;

const secretValues = Object.entries(process.env)
  .filter(([key]) => /secret|password|api[_-]?key|authorization|^queen_token$/i.test(key))
  .map(([, value]) => value)
  .filter((value) => typeof value === 'string' && value.length > 8);
function scrub(text) {
  return secretValues.reduce((output, secret) => output.split(secret).join('[redacted]'), text)
    .replace(/(sk-[A-Za-z0-9_-]{12,}|Bearer\s+\S+)/g, '[redacted]');
}

function setReadOnly(root) {
  const modes = [];
  function walk(entry) {
    const info = lstatSync(entry);
    if (info.isDirectory()) for (const name of readdirSync(entry)) walk(path.join(entry, name));
    modes.push([entry, info.mode & 0o777]);
    chmodSync(entry, info.mode & 0o555);
  }
  walk(root);
  return () => { for (const [entry, mode] of modes.reverse()) try { chmodSync(entry, mode); } catch {} };
}

if (!measured) {
  const child = spawn(real, args, { stdio: ['inherit', 'pipe', 'pipe'], shell: false });
  child.stdout.pipe(process.stdout);
  child.stderr.pipe(process.stderr);
  child.on('close', (code) => { process.exitCode = code === null ? 1 : code; });
} else {
  const stage = process.env.QUEEN_NODE_ID || '';
  const stageDir = process.env.QUALITY_STAGE_DIR;
  const file = `${process.env.QUALITY_LOG}/${Date.now()}-${process.pid}.log`;
  if (name === 'agy') args.splice(1, 0, '--disable-slash-commands');
  if (name === 'opencode') args.splice(1, 0, '--pure');
  if (name === 'codex') {
    const insertion = args.at(-1) === '-' ? args.length - 1 : args.length;
    args.splice(insertion, 0, '--ignore-user-config', '--config', 'features.multi_agent=false', '--config', 'web_search=disabled', '--config', 'mcp_servers={}');
  }
  appendFileSync(process.env.QUALITY_PROMPTS, `${JSON.stringify({ name, args, prompt: scrub(input) })}\n`);
  if (stageDir && name === 'codex' && stage === 'planner') {
    mkdirSync(stageDir, { recursive: true });
    cpSync(process.cwd(), path.join(stageDir, 'before-planner'), { recursive: true });
  }
  if (stageDir && name === 'opencode') {
    mkdirSync(stageDir, { recursive: true });
    cpSync(process.cwd(), path.join(stageDir, 'before-review'), { recursive: true });
  }
  const restorePermissions = (stage === 'planner' || stage === 'reviewer') ? setReadOnly(process.cwd()) : () => {};
  const child = spawn(real, args, { stdio: ['pipe', 'pipe', 'pipe'], shell: false });
  const log = createWriteStream(file);
  child.stdout.on('data', (chunk) => { process.stdout.write(chunk); log.write(scrub(chunk.toString())); });
  child.stderr.on('data', (chunk) => { process.stderr.write(chunk); log.write(scrub(chunk.toString())); });
  child.stdin.on('error', () => {});
  child.stdin.end(input);
  child.on('close', (code) => {
    if (stageDir && name === 'codex' && stage === 'planner') cpSync(process.cwd(), path.join(stageDir, 'after-planner'), { recursive: true });
    if (stageDir && name === 'opencode') cpSync(process.cwd(), path.join(stageDir, 'after-review'), { recursive: true });
    restorePermissions();
    log.end();
    process.exitCode = code === null ? 1 : code;
  });
}
