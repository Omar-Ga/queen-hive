// Operating-system differences in one place. Supported: Linux and Windows.
import { execFile, spawn } from 'node:child_process';
import { accessSync, constants as fsConstants, statSync } from 'node:fs';
import os from 'node:os';
import { promisify } from 'node:util';
import path from 'node:path';

export const isWindows = process.platform === 'win32';

// The full path of an executable on PATH, or of a given path, or null. On
// Windows the PATHEXT extensions are tried, so `codex` finds `codex.cmd`
// (how npm installs CLIs there).
export function findExecutable(command, env = process.env) {
  if (!command) return null;
  const extensions = isWindows
    ? ['', ...String(env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map((ext) => ext.toLowerCase())]
    : [''];
  const usable = (file) => {
    try {
      if (!statSync(file).isFile()) return false;
      if (!isWindows) accessSync(file, fsConstants.X_OK);
      return true;
    } catch { return false; }
  };
  const candidates = (base) => extensions.map((ext) => base + ext);
  if (path.isAbsolute(command) || command.includes('/') || (isWindows && command.includes('\\'))) {
    return candidates(path.resolve(command)).find(usable) || null;
  }
  for (const dir of String(env.PATH || env.Path || '').split(path.delimiter).filter(Boolean)) {
    const found = candidates(path.join(dir, command)).find(usable);
    if (found) return found;
  }
  return null;
}

// spawn()/execFile() arguments for a CLI. Windows runs .cmd and .bat files
// (how npm installs CLIs there) only through cmd.exe, which joins arguments
// unquoted, so each one is quoted here. Everything else is spawned directly.
export function commandInvocation(command, args, env = process.env) {
  const file = isWindows ? findExecutable(command, env) || command : command;
  if (!isWindows || !/\.(cmd|bat)$/i.test(file)) return { file, args, shell: false };
  const quote = (value) => `"${String(value).replace(/"/g, '""')}"`;
  return { file: quote(file), args: args.map(quote), shell: true };
}

// spawn()/execFile() for a worker CLI: the invocation above, and no console
// window on Windows.
export function spawnCli(command, args, options = {}) {
  const call = commandInvocation(command, args, options.env || process.env);
  return spawn(call.file, call.args, { ...options, shell: call.shell, windowsHide: true });
}
const execFileAsync = promisify(execFile);
export function execCli(command, args, options = {}) {
  const call = commandInvocation(command, args, options.env || process.env);
  return execFileAsync(call.file, call.args, { ...options, shell: call.shell, windowsHide: true });
}

// A copy of env with dir first on PATH. Windows spells the variable `Path`.
export function prependPath(env, dir) {
  const key = Object.keys(env).find((name) => name.toUpperCase() === 'PATH') || 'PATH';
  return { ...env, [key]: env[key] ? `${dir}${path.delimiter}${env[key]}` : dir };
}

// Where jobs, workflows and the token live unless QUEEN_DATA_DIR says
// otherwise: ~/.local/state/queen-worker on Linux, %LOCALAPPDATA%\queen-worker
// on Windows.
export function defaultDataDir(env = process.env) {
  return isWindows
    ? path.join(env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'queen-worker')
    : path.join(os.homedir(), '.local', 'state', 'queen-worker');
}
