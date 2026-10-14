// Operating-system differences in one place. Supported: Linux and Windows.
import { accessSync, constants as fsConstants, statSync } from 'node:fs';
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
