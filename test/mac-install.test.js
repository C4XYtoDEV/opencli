// Runs the Mac installer against stand-ins for the Mac's own commands and for the Node.js download.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const skip = spawnSync('sh', ['-c', 'command -v shasum && command -v base64']).status !== 0 && 'needs a Unix shell';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-mac-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
const slash = (p) => p.replace(/\\/g, '/');
const put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text, { mode: 0o755 }); };
const read = (file) => fs.readFileSync(file, 'utf8');

let installer = '';
const stubs = path.join(dir, 'stubs'), log = path.join(dir, 'log');
if (!skip) {
  execFileSync(process.execPath, [fileURLToPath(new URL('../scripts/build-mac.mjs', import.meta.url)), path.join(dir, 'built.sh')]);
  const built = read(path.join(dir, 'built.sh')), version = /^NODE=(.+)$/m.exec(built)[1], name = `node-${version}-darwin-arm64`;
  put(path.join(dir, 'node', name, 'bin', 'node'), `#!/bin/sh\nif [ "$1" = --version ]; then echo ${version}; else exec "${slash(process.execPath)}" "$@"; fi\n`);
  put(path.join(dir, 'node', name, 'LICENSE'), 'license');
  execFileSync('tar', ['-czf', 'node.tar.gz', '-C', 'node', name], { cwd: dir });
  const sha = createHash('sha256').update(fs.readFileSync(path.join(dir, 'node.tar.gz'))).digest('hex');
  installer = path.join(dir, 'opencli-mac.sh');
  put(installer, built.replace(/^SHA_arm64=.*$/m, `SHA_arm64=${sha}`));

  put(path.join(stubs, 'uname'), '#!/bin/sh\ncase $1 in -m) echo x86_64 ;; *) echo Darwin ;; esac\n');
  put(path.join(stubs, 'sysctl'), '#!/bin/sh\necho 1\n'); // a Terminal under Rosetta: still Apple silicon
  put(path.join(stubs, 'sw_vers'), '#!/bin/sh\necho "${MAC:-15.2}"\n');
  put(path.join(stubs, 'defaults'), '#!/bin/sh\necho "${MAC_LANG:-en_GB}"\n');
  put(path.join(stubs, 'id'), '#!/bin/sh\necho "${MAC_UID:-501}"\n');
  put(path.join(stubs, 'open'), `#!/bin/sh\necho "mac open: $*"\n`);
  put(path.join(stubs, 'curl'), `#!/bin/sh\nfor a; do last=$a; if [ "$prev" = -o ]; then out=$a; fi; prev=$a; done\necho "$last" >> "${slash(log)}"\ncp "\${MAC_NODE:-${slash(path.join(dir, 'node.tar.gz'))}}" "$out"\n`);
}

function mac(name) {
  const home = path.join(dir, name);
  fs.mkdirSync(home, { recursive: true });
  const run = (args, env = {}) => {
    const r = spawnSync('sh', args, { encoding: 'utf8', env: { ...process.env, HOME: home, SHELL: '/bin/zsh', ZDOTDIR: '', OPENCLI_HOME: path.join(home, '.opencli'), PATH: stubs + path.delimiter + process.env.PATH, ...env } });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  return { home, file: (...p) => path.join(home, ...p), install: (env, ...args) => run([slash(installer), ...args], env), run };
}
const downloads = () => (fs.existsSync(log) ? read(log).trim().split('\n').length : 0);

test('installs, updates without downloading again, and removes itself', { skip }, () => {
  const m = mac('full');
  put(m.file('.zshrc'), 'alias ll="ls -l"'); // no newline at the end
  put(m.file('.opencli', 'config.json'), '{"language":"en"}');
  const first = m.install();
  assert.equal(first.code, 0, first.err);
  assert.match(first.out, /is ready\. Open a new Terminal window and type: open/);
  assert.match(read(log), /^https:\/\/nodejs\.org\/dist\/(v[\d.]+)\/node-\1-darwin-arm64\.tar\.gz$/m);
  const rc = read(m.file('.zshrc'));
  assert.match(rc, /^alias ll="ls -l"\n# >>> OpenCLI >>>\n[\s\S]*function open \{[\s\S]*# <<< OpenCLI <<<\n$/);
  assert.match(m.run([slash(m.file('.local', 'bin', 'opencli')), '--version']).out, /^\d+\.\d+\.\d+\n$/);

  const before = downloads(), again = m.install();
  assert.equal(again.code, 0, again.err);
  assert.equal(downloads(), before);
  assert.equal(read(m.file('.zshrc')), rc);

  const gone = m.install({}, '--uninstall');
  assert.equal(gone.code, 0, gone.err);
  assert.equal(read(m.file('.zshrc')), 'alias ll="ls -l"\n');
  assert.ok(!fs.existsSync(m.file('.local', 'share', 'opencli')) && !fs.existsSync(m.file('.local', 'bin', 'opencli')));
  assert.ok(fs.existsSync(m.file('.opencli', 'config.json')));
});

test('the installer does not name whoever built it', { skip }, () => {
  const tar = gunzipSync(Buffer.from(read(path.join(dir, 'built.sh')).split("<<'PAYLOAD'\n")[1].split('\nPAYLOAD')[0], 'base64'));
  const text = (at, n) => tar.toString('latin1', at, at + n).replace(/\0.*$/s, '').trim();
  let files = 0;
  for (let at = 0; text(at, 100); at += 512 * (1 + Math.ceil(parseInt(text(at + 124, 12), 8) / 512))) {
    files += 1;
    assert.match(text(at + 265, 32), /^(root)?$/, text(at, 100));
    assert.match(text(at + 297, 32), /^(root|wheel)?$/, text(at, 100));
  }
  assert.ok(files > 100, `${files} files`);
  assert.ok(!tar.includes(os.homedir()) && !tar.includes(slash(os.homedir())));
});

test('a bare `open` starts OpenCLI, with arguments it stays the Mac’s own', { skip }, () => {
  const m = mac('bash');
  put(m.file('.profile'), 'export MINE=1\n');
  assert.equal(m.install({ SHELL: '/bin/bash', MAC_LANG: 'pl_PL' }).code, 0);
  assert.ok(!fs.existsSync(m.file('.bash_profile')), 'a new .bash_profile would hide .profile');
  put(m.file('.opencli', 'config.json'), '{"language":"en"}');
  const r = m.run(['-c', '. "$HOME/.profile"; open notes.txt "two words"; open < /dev/null; echo "MINE=$MINE"']);
  assert.match(r.out, /^mac open: notes\.txt two words$/m);
  assert.match(r.err, /Connect a model first/);
  assert.match(r.out, /^MINE=1$/m);
});

test('refuses without changing anything', { skip }, () => {
  const bad = path.join(dir, 'bad.tar.gz');
  fs.writeFileSync(bad, 'not node');
  const cases = [
    [{ MAC: '12.7.6' }, /macOS 13\.5 or newer/], [{ MAC: '13.4' }, /macOS 13\.5 or newer/], [{ MAC_UID: '0' }, /without sudo/],
    [{ MAC_NODE: slash(bad) }, /wrong checksum/], [{ MAC_NODE: slash(bad), MAC_LANG: 'pl_PL' }, /złą sumę kontrolną/], [{ MAC_NODE: slash(bad), MAC_LANG: 'uk_UA' }, /хибну контрольну суму/],
  ];
  cases.forEach(([env, why], i) => {
    const m = mac(`no${i}`), r = m.install(env);
    assert.equal(r.code, 1, String(why));
    assert.match(r.err, why);
    assert.deepEqual(fs.readdirSync(m.home), [], String(why));
  });
  const m = mac('other');
  put(m.file('.local', 'bin', 'opencli'), 'someone else’s');
  assert.match(m.install().err, /another program/);
  m.install({}, '--uninstall');
  assert.equal(read(m.file('.local', 'bin', 'opencli')), 'someone else’s');
});
