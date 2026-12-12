// Codex runs a hook passed with `-c` (a "session flags" hook) only after its exact
// content is trusted in ~/.codex/config.toml. Team-room live delivery passes one such
// hook to every Codex turn, so Queen asks Codex itself for the hook's key and hash
// (`codex app-server` hooks/list) and records that trust once.
import { spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { codexHookConfig, liveHookCommand } from './room.js';

export function codexConfigPath(env = process.env) {
  return path.join(env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'config.toml');
}

// The room hook as Codex sees it: { key, hash, status } ('trusted' | 'untrusted' | 'modified').
export function inspectCodexRoomHook({ codexPath, queenctlPath, cwd = os.tmpdir(), timeoutMs = 20_000 }) {
  const command = liveHookCommand(queenctlPath, 'codex');
  return new Promise((resolve, reject) => {
    const child = spawn(codexPath, ['app-server', '-c', codexHookConfig(command)], { cwd, stdio: ['pipe', 'pipe', 'ignore'] });
    const timer = setTimeout(() => { child.kill(); reject(new Error('Codex app-server did not answer hooks/list in time.')); }, timeoutMs);
    const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
    let buffer = '';
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      buffer += chunk;
      for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
        const line = buffer.slice(0, i); buffer = buffer.slice(i + 1);
        let message; try { message = JSON.parse(line); } catch { continue; }
        if (message.id === 1) { send({ method: 'initialized' }); send({ id: 2, method: 'hooks/list', params: { cwds: [cwd] } }); }
        if (message.id === 2) {
          clearTimeout(timer); child.kill();
          if (message.error) return reject(new Error(message.error.message || 'hooks/list failed.'));
          const hook = (message.result?.data?.[0]?.hooks || []).find((h) => h.source === 'sessionFlags' && h.command === command);
          if (!hook) return reject(new Error('Codex did not list Queen\'s room hook.'));
          resolve({ key: hook.key, hash: hook.currentHash, status: hook.trustStatus, command });
        }
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'queen', version: '1' } } });
  });
}

// Add or update the one [hooks.state."<key>"] table; anything else in the file stays.
export function withHookTrust(configText, key, hash) {
  const header = `[hooks.state.${JSON.stringify(key)}]`;
  const at = configText.indexOf(header);
  if (at < 0) return `${configText.replace(/\n*$/, '\n')}\n# Queen team-room live delivery (queenctl room trust-codex)\n${header}\ntrusted_hash = "${hash}"\n`;
  const next = configText.indexOf('\n[', at + header.length);
  const end = next < 0 ? configText.length : next;
  const table = configText.slice(at, end);
  const updated = /^trusted_hash\s*=.*$/m.test(table) ? table.replace(/^trusted_hash\s*=.*$/m, `trusted_hash = "${hash}"`) : `${header}\ntrusted_hash = "${hash}"${table.slice(header.length)}`;
  return configText.slice(0, at) + updated + configText.slice(end);
}

export async function trustCodexRoomHook(options) {
  const hook = await inspectCodexRoomHook(options);
  if (hook.status === 'trusted') return { ...hook, changed: false };
  const file = codexConfigPath(options.env);
  const current = await readFile(file, 'utf8').catch((error) => { if (error.code === 'ENOENT') return ''; throw error; });
  await writeFile(file, withHookTrust(current, hook.key, hook.hash));
  return { ...hook, status: 'trusted', changed: true, file };
}
