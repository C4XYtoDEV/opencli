// Listing and matching project files.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const SKIP = new Set(['node_modules', '.git', 'dist', 'build', 'out', '.next', '.venv', 'venv', '__pycache__', 'target', '.cache', 'coverage', 'AppData', '$RECYCLE.BIN']);
const MAX_FILES = 20000;

/** Files under `root`, as forward-slash paths relative to it. Honours .gitignore inside a git repository. */
export function listFiles(root) {
  const git = spawnSync('git', ['ls-files', '-co', '--exclude-standard', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64e6, windowsHide: true });
  if (git.status === 0) return [...new Set(git.stdout.split('\0').filter(Boolean))].slice(0, MAX_FILES);
  const out = [], queue = [''];
  while (queue.length && out.length < MAX_FILES) {
    const dir = queue.shift();
    let entries = [];
    try { entries = fs.readdirSync(path.join(root, dir), { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const rel = dir ? `${dir}/${e.name}` : e.name;
      if (e.isDirectory()) { if (!SKIP.has(e.name)) queue.push(rel); } else if (e.isFile()) out.push(rel);
    }
  }
  return out;
}

/** Turns a glob into a matcher. A pattern without a slash matches the file name anywhere. */
export function globMatcher(glob) {
  glob = glob.replace(/\\/g, '/').replace(/^\.\//, '');
  let re = '', depth = 0;
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') { i++; if (glob[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*'; } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '{') { depth++; re += '(?:'; } else if (c === '}' && depth) { depth--; re += ')'; } else if (c === ',' && depth) re += '|';
    else if (c === '[') { const end = glob.indexOf(']', i + 1); if (end < 0) re += '\\['; else { re += `[${glob.slice(i + 1, end).replace(/^!/, '^').replace(/\\/g, '\\\\')}]`; i = end; } } else re += c.replace(/[.+^$()|\\]/g, '\\$&');
  }
  re += ')'.repeat(depth);
  const rx = new RegExp(`^${re}$`, process.platform === 'win32' ? 'i' : '');
  return glob.includes('/') ? (f) => rx.test(f) : (f) => rx.test(f.slice(f.lastIndexOf('/') + 1));
}

export const isBinary = (buf) => buf.subarray(0, 8000).includes(0);

const real = (p) => {
  // The file may not exist yet, so resolve the closest parent that does.
  let base = p, rest = '';
  for (;;) {
    try { return path.join(fs.realpathSync.native(base), rest); } catch {
      const up = path.dirname(base);
      if (up === base) return p;
      rest = path.join(path.basename(base), rest);
      base = up;
    }
  }
};
/** True when `file` is inside `root`, with links followed. */
export const inside = (root, file) => within(path.relative(real(root), real(file)));
const within = (rel) => rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);

/** How to show `file`: relative to `root` when it is in there, in full otherwise. */
export function nameIn(root, file) {
  const full = path.resolve(root, file);
  let rel = path.relative(root, full);
  // A folder opened through a link has two names, and other programs answer with the real one.
  if (!within(rel) && inside(root, full)) rel = path.relative(real(root), real(full));
  return !rel ? '.' : within(rel) ? rel : full;
}
