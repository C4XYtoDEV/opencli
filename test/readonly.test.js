import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { onlyReads } from '../src/readonly.js';

const WIN = process.platform === 'win32';
const top = fs.mkdtempSync(path.join(os.tmpdir(), 'opencli-look-'));
test.after(() => fs.rmSync(top, { recursive: true, force: true }));
const cwd = path.join(top, 'project');
const put = (f, text = 'x\n') => { const p = path.join(cwd, f); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };
const repo = (dir, config = '') => { execFileSync('git', ['init', '-q', path.join(cwd, dir)]); fs.appendFileSync(path.join(cwd, dir, '.git', 'config'), config); };

put('a.txt'); put('src/one.js'); put('src/two.js'); put('docs/it is.md');
fs.writeFileSync(path.join(top, 'secret.txt'), 'secret');
fs.mkdirSync(path.join(top, 'away')); fs.writeFileSync(path.join(top, 'away', 'key.txt'), 'key');
fs.symlinkSync(path.join(top, 'away'), path.join(cwd, 'link'), 'junction');
put('app/lib/x.js'); repo('app');
put('odd/-o', ''); put('odd/y.txt');

const each = (list, want, o) => assert.deepEqual(list.filter((c) => onlyReads(c, cwd, o) !== want), [], `${o.ps ? 'PowerShell' : 'sh'}, expected ${want}`);

test('commands that only look run without a question', () => {
  const both = [
    'ls', 'ls -la src', 'cat a.txt', 'git log -3 --oneline', 'git status --short; git diff --stat', 'git diff HEAD -- src/one.js', 'git branch -a', 'git show HEAD:src/one.js',
    "git log --format='%h %an %s'", 'echo ok', 'node --version', 'cd src', 'cd app; git status', 'git -C app log --oneline -5', 'git --no-pager diff main..feature', 'git stash list', 'git remote -v',
    'echo "it is fine"', 'ls | head -5', 'git log 2>&1 | head -20', 'cat src/*.js', 'ls # a note',
  ];
  each(both, true, { ps: false });
  each(both, true, { ps: true });
  each([
    "cd app; git log -3 --format='%h %an %ad %s' origin/main; ls -la --time-style=full-iso lib | cut -c20-; echo; git diff --stat origin/main -- .; echo =====; git grep -n \"one\\|two\" origin/main -- .",
    'cd app && git status', 'grep -rn "/api/users" src', "rg -n 'foo|bar' src", "find . -name '*.js' -not -path './node_modules/*'", 'wc -l src/*.js', "sed -n '1,20p' a.txt", "sed -n '/one/,/two/p' a.txt", 'cat a.txt 2>/dev/null || true',
    'ls \\\n  -la', 'cat docs/it\\ is.md', "cat 'docs/it is.md'", 'sort a.txt | uniq -c | sort -rn | head', 'command -v node', 'date +%F', 'ls src &>/dev/null && echo yes', 'cat a.txt > /dev/null', "cut -d'/' -f2 a.txt", "tr '/' '_'", 'cat -- a.txt',
    'ls; # git push\necho done',
  ], true, { ps: false });
  each(['Get-Content a.txt | Select-Object -First 5', 'Get-ChildItem -Recurse -Filter *.js | Measure-Object', "Select-String -Path src\\*.js -Pattern 'one'", 'gci src -Name', 'git status 2>$null', 'type a.txt'], true, { ps: true });
  each([`cat "${cwd.replace(/\\/g, '/')}/a.txt"`], true, { ps: false });
  if (WIN) each([`cat "${cwd}\\a.txt"`], true, { ps: true });
});

test('anything that changes, runs or leaves the project still asks', () => {
  const both = [
    '', ';', 'rm a.txt', 'git push', 'git commit -m x', 'git checkout .', 'git reset --hard', 'git fetch', 'git config user.name x', 'git branch new', 'git branch -D main', 'git tag v1', 'git tag -l -d v1', 'git stash', 'git stash drop', 'git remote add x y',
    'git reflog expire --all', 'git worktree add ../x', 'git -c core.pager=x log', 'git --git-dir=x log', 'git --exec-path=x log',
    'git diff --output=a.txt', 'git diff --outpu=a.txt', 'git log --output a.txt', 'git grep --open-files-in-pager=sh x', 'git grep -O x', 'git grep -nOsh x', 'git diff --ext-diff', 'git diff --ext',
    'ls > a.txt', 'ls >> a.txt', 'echo x>a.txt', 'echo x 1>a.txt', 'cat < a.txt', 'ls & rm a.txt', 'ls &', 'ls && rm a.txt', 'ls | sh', 'ls\nrm a.txt', 'echo $(rm a.txt)', 'echo `rm a.txt`', 'echo "$(rm a.txt)"', 'echo $HOME', 'echo "$HOME"', '(rm a.txt)', '{ rm a.txt; }',
    'cat ../secret.txt', 'cat src/../../secret.txt', 'cat ~/x', 'cat link/key.txt', 'cat li*/key.txt', 'cat link/*', 'ls ../*', 'cat */key.txt', 'cat /etc/passwd', 'cat //server/share/x', 'git -C .. log', 'git diff --no-index a.txt ../secret.txt', 'cat --x=../secret.txt',
    'cd ..; ls', 'cd link; ls', 'cd nowhere; ls', 'cd src; cat ../../secret.txt', 'ls; cd src; cat a.txt', 'cd src | ls', 'cd src || ls', 'cd -', 'cd', 'cd a.txt; ls', 'cd src; cd ..; ls',
    './ls', 'src/one.js', '"ls"', 'l*', 'env', 'printenv', 'node a.js', 'node -v a.js', 'npm test', 'npx x', 'curl x', 'xargs rm', 'sudo ls', 'constructor', '__proto__', 'sed -i s/a/b/ a.txt', 'awk 1 a.txt', 'tail -f a.txt', 'tee a.txt', 'ls | tee a.txt',
    "echo 'x", 'echo "x', 'ls \u0007',
  ];
  each(both, false, { ps: false });
  each(both, false, { ps: true });
  each([
    'FOO=1 ls', "sed -n '1w a.txt' a.txt", "sed -n '1e rm a.txt' a.txt", "sed -n 's/a/b/w x' a.txt", "sed -n '1p;w x' a.txt", "sed -n 1p -i a.txt", "sed '1p' a.txt", 'find . -delete', 'find . -exec rm {} +', "find . -exec rm '{}' \\;", 'find . -fprintf x y', 'find -L . -name x',
    'sort -o a.txt a.txt', 'sort -uo a.txt a.txt', 'sort --output=a.txt a.txt', 'sort --compress-program=sh a.txt', 'uniq a.txt b.txt', 'uniq src/*', 'cat odd/y.txt; cd odd', 'cd odd; cat *', 'cd odd; sort *', 'grep -f ../secret.txt a.txt', 'grep -nf../secret.txt a.txt', 'grep -R x .', 'grep -A 3 x ../secret.txt', 'rg --pre sh x', 'rg -L x', 'rg --files ..',
    'ls {a,../secret.txt}', 'cat <(ls)', 'cat <<EOF\nx\nEOF', 'if true; then ls; fi', 'for f in a b; do ls; done', '! ls', 'ls |& sh', "$'ls'", 'cat a\\', 'date -s 2020-01-01', 'date 010100002020', 'hostname x', 'jq -n env', "jq -n '$ENV'", 'tree -o a.txt', 'file -C -m x', '"c"at ../secret.txt', "cat '..'/secret.txt", 'cat .\\./secret.txt', "cat '*'*",
  ], false, { ps: false });
  each([
    'cat "\\\\server\\share\\x"', 'cat ..\\secret.txt', 'cat src\\..\\..\\secret.txt', 'cd ..\\away; ls', 'git -C ..\\away log', 'cat link\\key.txt', 'ls env:', 'cat env:PATH', 'Get-ChildItem Env:', 'ls hklm:\\software', 'Get-Content a.txt -Wait', 'Get-Content a.txt, ../secret.txt', 'cat a.txt,../secret.txt', "cat 'l*/key.txt'", "cat '~/x'", '& ls', '. ls', 'ls | % { rm a.txt }', 'ls | ForEach-Object Delete', 'Remove-Item a.txt', 'iex x', "git log '--format=a\" --output=x'", "echo 'a''b'", 'git log --% x', '@(ls)', 'ls @x', 'echo \u2018x\u2019; rm a.txt', 'cat a.txt:stream', 'Get-Content -Path:../secret.txt', 'Set-Content a.txt x', 'ls > $null; rm a.txt', 'git\u00a0push', "'x' | sh", 'ls `\nrm',
  ], false, { ps: true });
  // Elsewhere a backslash is an ordinary letter of a file name.
  if (WIN) each(['cat "\\\\server\\share\\x"', 'cat "..\\secret.txt"', "cat '..\\secret.txt'"], false, { ps: false });
  assert.equal(onlyReads(undefined, cwd), false);
});

test('git asks where the repository could make it run something', () => {
  const ask = (dir, config, want) => { repo(dir, config); assert.equal(onlyReads(`cd ${dir}; git status`, cwd, { ps: false }), want, config || dir); assert.equal(onlyReads(`git -C ${dir} diff`, cwd, { ps: true }), want, config || dir); };
  ask('r0', '', true);
  ask('r1', '[core]\n\tfsmonitor = ./run.sh\n', false);
  ask('r2', '[core] fsMonitor=./run.sh\n', false);
  ask('r3', '[core]\n\tfsmonitor = true\n', true);
  ask('r4', '[diff "x"]\n\ttextconv = ./run.sh\n', false);
  ask('r5', '[include]\n\tpath = ../evil\n', false);
  ask('r6', '[filter "x"]\n\tclean = ./run.sh\n', false);
  ask('r7', '[core]\n\thooksPath = hooks\n', true);
  put('r7/hooks/post-index-change');
  assert.equal(onlyReads('cd r7; git status', cwd, { ps: false }), false);
  // Files that look like a repository: git would take its settings from them.
  for (const f of ['HEAD', 'config', 'objects/x', 'refs/x']) put(`bare/${f}`);
  for (const c of ['cd bare; git status', 'git -C bare log', 'cd app/.git; git log']) assert.equal(onlyReads(c, cwd, { ps: false }), false, c);
});
