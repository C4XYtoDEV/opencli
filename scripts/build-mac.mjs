// Builds dist/opencli-mac.sh: the whole program in one file that installs itself on a Mac.
// Needs `npm install` first, runs on any system: node scripts/build-mac.mjs [file]
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// To update Node.js, take the checksums from https://nodejs.org/dist/<version>/SHASUMS256.txt
const NODE = {
  version: 'v26.15.1',
  arm64: '61736b6519adcc3142aba5a7cffe0763cd750f96b58a27ea4c95f109d9fe6515',
  x64: 'e03baed9ebdf74d98987bff133984d3546458ace517fe6669c6e995ff0c61a32',
};
// What the Claude SDK loads when it runs. Its other dependencies hold only types.
const MODULES = ['@anthropic-ai/sdk', '@opentelemetry/api', 'standardwebhooks', '@stablelib/base64', 'fast-sha256'];

const root = fileURLToPath(new URL('..', import.meta.url));
const at = (...p) => path.join(root, ...p);
const pkg = JSON.parse(fs.readFileSync(at('package.json'), 'utf8'));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-build-'));

try {
  const stage = path.join(tmp, 'app');
  for (const p of ['bin', 'src', 'package.json', 'README.md']) fs.cpSync(at(p), path.join(stage, p), { recursive: true });
  for (const m of MODULES) {
    const from = at('node_modules', m);
    fs.cpSync(from, path.join(stage, 'node_modules', m), { recursive: true, filter: (f) => {
      if (fs.statSync(f).isDirectory()) return f === from || path.basename(f) !== 'node_modules';
      // The SDK ships every file twice; only the ES modules are used.
      if (m === '@anthropic-ai/sdk' && /\.js$/.test(f)) return false;
      return /\.(js|mjs|cjs|json)$|LICENSE/i.test(f);
    } });
  }
  // Relative names: on Windows some versions of tar take "C:" for the name of another computer.
  // Without the owner options the archive would carry the name of whoever builds it.
  const bsd = /bsdtar/.test(spawnSync('tar', ['--version'], { encoding: 'utf8' }).stdout || '');
  const nobody = bsd ? ['--uid', '0', '--gid', '0', '--uname', '', '--gname', ''] : ['--owner=0', '--group=0', '--numeric-owner'];
  const tar = spawnSync('tar', [...nobody, '-czf', 'app.tar.gz', '-C', 'app', '.'], { cwd: tmp, stdio: 'inherit' });
  if (tar.status !== 0) throw new Error('tar failed');
  const app = fs.readFileSync(path.join(tmp, 'app.tar.gz'));

  const values = {
    VERSION: pkg.version, NODE: NODE.version, SHA_ARM64: NODE.arm64, SHA_X64: NODE.x64,
    SHA_APP: createHash('sha256').update(app).digest('hex'), PAYLOAD: app.toString('base64').match(/.{1,76}/g).join('\n'),
  };
  const script = fs.readFileSync(at('scripts', 'install-mac.sh'), 'utf8').replace(/\r\n/g, '\n').replace(/@([A-Z_\d]+)@/g, (all, k) => values[k] ?? all);
  const out = process.argv[2] || at('dist', 'opencli-mac.sh');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, script, { mode: 0o755 });
  console.log(`${path.relative(process.cwd(), out)}  ${Math.round(script.length / 1024)} KB, OpenCLI ${pkg.version}, Node.js ${NODE.version}`);
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
