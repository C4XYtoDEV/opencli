// Finding, starting and stopping other programs, with the Windows details in one place.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { t } from './i18n.js';

const WIN = process.platform === 'win32';
/** The command with options, as shown in hints. On a Mac `open` with anything after it belongs to the system. */
export const CMD = WIN ? 'open' : 'opencli';
const found = new Map();

export function which(cmd) {
  if (found.has(cmd)) return found.get(cmd);
  const exts = WIN ? ['.exe', '.cmd', '.bat'] : [''];
  // Where the installers of Claude Code and Codex put them, which an older window may not have in PATH yet.
  const extra = WIN ? [] : [path.join(os.homedir(), '.local', 'bin')];
  for (const dir of [...(process.env.PATH || '').split(path.delimiter), ...extra]) {
    for (const ext of exts) {
      const file = path.join(dir.replace(/^"|"$/g, ''), cmd + ext);
      try { if (dir && fs.statSync(file).isFile()) { found.set(cmd, file); return file; } } catch { /* keep looking */ }
    }
  }
  return null;
}
export const forget = () => found.clear();

/** Starts a program found by `which`. Arguments must already be safe for cmd.exe when it is a .cmd shim. */
export function launch(file, args, opts = {}) {
  if (WIN && /\.(cmd|bat)$/i.test(file)) {
    const unsafe = args.find((a) => /["%^&|<>!\r\n]/.test(a));
    if (unsafe !== undefined) throw new Error(t('proc.badArgument', unsafe));
    return spawn([`"${file}"`, ...args.map((a) => (/\s/.test(a) ? `"${a}"` : a))].join(' '), { ...opts, shell: true, windowsHide: true });
  }
  return spawn(file, args, { ...opts, windowsHide: true });
}

/** Ends a program together with everything it started. */
export function killTree(child) {
  if (!child?.pid || child.exitCode !== null) return;
  if (WIN) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  else try { process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch { /* already gone */ } }
}

export function openUrl(url) {
  const [cmd, args] = WIN ? ['rundll32', ['url.dll,FileProtocolHandler', url]] : process.platform === 'darwin' ? ['/usr/bin/open', [url]] : ['xdg-open', [url]];
  try { spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true }).on('error', () => {}).unref(); } catch { /* the address is on screen anyway */ }
}

/** Calls `onLine` for every complete line of a stream. */
export function readLines(stream, onLine) {
  let buf = '';
  stream.setEncoding('utf8');
  stream.on('data', (d) => {
    buf += d;
    const lines = buf.split('\n');
    buf = lines.pop();
    for (const l of lines) if (l.trim()) onLine(l);
  });
  stream.on('end', () => { if (buf.trim()) onLine(buf); });
}
