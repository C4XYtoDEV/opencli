// Recognises shell commands that only look at the project, so that nobody has to approve them.
// It works from a list of what is known to be harmless. Whatever it does not fully understand
// is not on the list, and then the person is asked, as before.
import fs from 'node:fs';
import path from 'node:path';
import { inside } from './files.js';

const WIN = process.platform === 'win32';
const GLOB = /[*?[]/;
const TO_NOWHERE = /^(?:(?:[12]|&)?>>?[ \t]*\/dev\/null|[12]?>&[12])(?=[\s;|&]|$)/;
const TO_NOWHERE_PS = /^(?:[12*]?>[ \t]*\$null|2>&1)(?=[\s;|&]|$)/i;

/**
 * Splits a command into steps: [{ words: [{ text, quoted, glob }], then }], where `then` is what
 * joins a step to the next. Null for anything beyond plain words, quotes, pipes and sequences.
 */
function parse(src, ps) {
  if (/[^\P{Cc}\n\t]/u.test(src)) return null;
  // PowerShell takes typographic quotes, dashes and spaces for the plain ones.
  if (ps && /[\u2010-\u201f\u00a0\u0085\u2000-\u200b\u3000]/.test(src)) return null;
  const steps = [];
  let words = [], word = null, i = 0;
  const add = (text, quoted) => {
    word ??= { text: '', quoted: false, glob: false };
    word.text += text;
    if (quoted) word.quoted = true;
    if (GLOB.test(text)) { if (quoted && !ps) word.literal = true; else word.glob = true; }
  };
  const endWord = () => { if (word) words.push(word); word = null; };
  const endStep = (then) => { endWord(); if (words.length) steps.push({ words, then }); words = []; };

  while (i < src.length) {
    const c = src[i];
    if (c === "'" || c === '"') {
      let text = '', j = i + 1;
      for (; j < src.length && src[j] !== c; j++) {
        if (src[j] === '\n') return null;
        if (c === '"') {
          if (src[j] === '$' || src[j] === '`') return null;
          if (src[j] === '\\' && !ps && /[$`"\\]/.test(src[j + 1] || '')) j++;
        }
        text += src[j];
      }
      if (j >= src.length) return null;
      i = j + 1;
      // PowerShell ends a word at a closing quote in some places, doubles quotes to escape them,
      // and hands these on to programs in a way that can turn one argument into several.
      if (ps && (/[^\s;|&]/.test(src[i] || ' ') || !text || text.includes('"') || text.endsWith('\\'))) return null;
      add(text, true);
      continue;
    }
    if (!word) {
      const m = (ps ? TO_NOWHERE_PS : TO_NOWHERE).exec(src.slice(i));
      if (m) { i += m[0].length; continue; }
      if (c === '#') { while (i < src.length && src[i] !== '\n') i++; continue; }
      if (c === '~' || (ps && c === '@')) return null;
    }
    if (c === '\\' && !ps) {
      if (i + 1 >= src.length) return null;
      if (src[i + 1] !== '\n') add(src[i + 1], true);
      i += 2;
    } else if (c === ' ' || c === '\t') { endWord(); i++; } else if (c === '\n' || c === ';') { endStep(';'); i++; } else if (c === '&' || c === '|') {
      if (src[i + 1] === c) { endStep(c + c); i += 2; } else if (c === '|' && src[i + 1] !== '&') { endStep('|'); i++; } else return null;
    } else if ('$`(){}<>'.includes(c)) return null;
    else { add(c, false); i++; }
  }
  endStep(null);
  // `--%` makes PowerShell hand over the rest of the line as it is.
  if (ps && steps.some((s) => s.words.some((w) => w.text.startsWith('--%')))) return null;
  return steps;
}

// ------------------------------------------------------------------ places

/** Where a word points to. Null for network addresses, which must not even be looked up. */
function locate(text, dir, ps) {
  if (/^[\\/]{2}/.test(text)) return null;
  if (ps) return path.resolve(dir, text.replace(/\\/g, '/')); // PowerShell takes both slashes on every system
  const drive = WIN && /^\/([a-z])(\/.*)?$/i.exec(text); // Git Bash writes C:\x as /c/x
  return path.resolve(dir, drive ? `${drive[1]}:${drive[2] || '/'}` : text);
}

/** True when nothing in this argument leads out of the project. */
function stays(text, { cwd, dir, ps }, provider) {
  // Short options can carry a value without a space: too many ways to read it.
  if (/^-[^-]/.test(text) && /[\\/~]|\.\./.test(text)) return false;
  // PowerShell reads `env:` and the registry like folders.
  if (provider && text.includes(':') && !/^[a-z]:[\\/][^:]*$/i.test(text)) return false;
  const eq = text.indexOf('=');
  const places = [text, eq > 0 ? text.slice(eq + 1) : ''].flatMap((p) => (ps ? p.split(',') : p));
  return places.every((p) => {
    if (!p || p === '/dev/null') return true;
    if (ps && p.trim().startsWith('~')) return false;
    const at = locate(p, dir, ps);
    return !!at && inside(cwd, at);
  });
}

/** What the shell turns a word with wildcards into. Null when that cannot be told. */
function expand(text, { dir, ps }) {
  const parts = text.split(ps || WIN ? /[\\/]/ : '/'), first = parts.findIndex((p) => GLOB.test(p));
  if (parts.slice(first).includes('..')) return null;
  const base = first ? locate(parts.slice(0, first).join('/') || '/', dir, ps) : dir;
  if (!base) return null;
  let found = [base];
  for (const part of parts.slice(first)) {
    if (!GLOB.test(part)) { found = found.map((d) => path.join(d, part)); continue; }
    const rx = new RegExp(`^${part.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\[.*\]|\*/g, '.*').replace(/\[/g, '\\[').replace(/\?/g, '.')}$`, 'is');
    found = found.flatMap((d) => { try { return fs.readdirSync(d).filter((f) => rx.test(f)).map((f) => path.join(d, f)); } catch { return []; } });
    if (found.length > 2000) return null;
  }
  const names = found.map((f) => path.relative(dir, f) || '.');
  // A file called `-o` would arrive as an option.
  return names.some((n) => n.startsWith('-')) ? null : names;
}

// ------------------------------------------------------------------ git

const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };

/** True when the settings of the repository around `start` make git run no other program. */
function plainRepository(start) {
  for (let d = fs.realpathSync.native(start); ; d = path.dirname(d)) {
    const has = (f) => fs.existsSync(path.join(d, f));
    // Ordinary project files can be laid out like a repository, settings included.
    if (has('HEAD') && has('objects') && has('refs')) return false;
    let git = path.join(d, '.git');
    const link = /^gitdir: (.+)$/m.exec(read(git))?.[1].trim();
    if (link) git = path.resolve(d, link);
    if (fs.existsSync(path.join(git, 'HEAD'))) {
      const common = path.resolve(git, read(path.join(git, 'commondir')).trim());
      const config = read(path.join(common, 'config')) + read(path.join(git, 'config.worktree'));
      if (/(?:^|\])[ \t]*(?:fsmonitor[ \t]*=(?![ \t]*(?:true|false)[ \t]*$)|(?:sshcommand|external|command|textconv|clean|smudge|process|program|askpass|helper|uploadpack|vcs|path)[ \t]*=)/im.test(config)) return false;
      const hooks = [...config.matchAll(/(?:^|\])[ \t]*hookspath[ \t]*=[ \t]*(.*)$/gim)].map((m) => m[1].trim());
      if (hooks.some((h) => !/^[\w./-]+$/.test(h))) return false;
      // The only hook that looking around can set off.
      return ![path.join(common, 'hooks'), ...hooks.map((h) => path.resolve(d, h))]
        .some((h) => { try { return fs.readdirSync(h).some((f) => /^post-index-change(?!\.sample$)/i.test(f)); } catch { return false; } });
    }
    if (path.dirname(d) === d) return true;
  }
}

const GIT = new Set('annotate blame cat-file check-ignore cherry count-objects describe diff diff-files diff-index diff-tree for-each-ref grep log ls-files ls-tree merge-base name-rev range-diff rev-list rev-parse shortlog show show-ref status whatchanged'.split(' '));
const GIT_LISTS = {
  branch: (a) => a.every((x) => /^(-[arv]+|--(all|remotes|list|show-current|verbose|no-color|merged|no-merged|sort=.*|format=.*))$/.test(x)),
  tag: (a) => !a.length || (/^(-l|--list)$/.test(a[0]) && a.slice(1).every((x) => !x.startsWith('-') || /^(-n\d*|--sort=.*)$/.test(x))),
  remote: (a) => a.every((x) => /^(-v|--verbose)$/.test(x)) || (a[0] === 'get-url' && a.length === 2 && !a[1].startsWith('-')),
  stash: (a) => a[0] === 'list' || a[0] === 'show',
  worktree: (a) => a[0] === 'list',
  reflog: (a) => !a.length || a[0] === 'show',
};
// Git accepts long options cut short, so these name what is fine, not what is dangerous
// (--output writes a file, --open-files-in-pager and --ext-diff run programs).
const gitOption = (x) => !/^--(o|e)/.test(x) || /^--(oneline|others|ours|or|exit-code|exclude.*|extended-regexp|encoding=.*|expand-tabs.*|error-unmatch)$/.test(x);

function git(args, at) {
  let a = args, { dir } = at;
  for (;;) {
    if (a[0] === '--no-pager' || a[0] === '-P') a = a.slice(1);
    else if (a[0] === '-C' && a[1]) {
      dir = locate(a[1], dir, at.ps);
      if (!dir || !inside(at.cwd, dir)) return false;
      a = a.slice(2);
    } else break;
  }
  const [sub, ...rest] = a;
  if (sub === '--version') return !rest.length;
  if (!GIT.has(sub) && !(Object.hasOwn(GIT_LISTS, sub) && GIT_LISTS[sub](rest))) return false;
  if (!rest.every(gitOption) || (sub === 'grep' && rest.some((x) => /^-[^-]*O/.test(x)))) return false;
  const checked = sub === 'grep' ? withoutPattern(rest) : rest;
  return checked.every((x) => stays(x, { ...at, dir })) && plainRepository(dir);
}

// ------------------------------------------------------------------ everything else

/** Leaves out the search pattern, which may look like a path, when it is clear which word it is. */
function withoutPattern(a) {
  const clear = a.every((x) => !x.startsWith('-') || /^(-[nriIlLcwvEFGPoshHaq]+|-[ABCm]\d+|--|--(include|exclude|exclude-dir|color)=.*)$/.test(x));
  const at = clear ? a.findIndex((x) => !x.startsWith('-')) : -1;
  return a.filter((x, i) => i !== at);
}
const ADDRESS = '(?:\\d+|\\$|/[^/\\\\\\n]*/)', PRINT = `${ADDRESS}(?:,(?:\\+\\d+|${ADDRESS}))?p`;
const SED = new RegExp(`^${PRINT}(?:; ?${PRINT})*$`);
const without = (rx) => ({ ok: (a) => !a.some((x) => rx.test(x)) });
const exactly = (rx) => ({ ok: (a) => a.length === 1 && rx.test(a[0]) });
const all = (names, rule) => Object.fromEntries(names.split(' ').map((n) => [n, rule]));
const search = (rx) => ({ ...without(rx), paths: withoutPattern });

// ok: are these arguments harmless? paths: which of them may name files? free: none of them do.
const COMMANDS = new Map(Object.entries({
  ...all('ls cat head wc nl tac rev paste comm join fold expand od strings stat du df readlink realpath md5sum sha1sum sha256sum sha512sum shasum cksum diff cmp which type', {}),
  ...all('echo printf true false pwd basename dirname tr seq', { free: true }),
  ...all('whoami id uname', { ok: (a) => a.every((x) => /^-[a-z]+$/i.test(x)) }),
  ...all('node npm python python3', exactly(/^(--version|-v|-V)$/)),
  ...all('grep egrep fgrep', search(/^-[^-]*R|^--der/)),
  git,
  rg: search(/^-[^-]*[zL]|^--(pre|hostname-bin|search-zip|follow)/),
  cut: { paths: (a) => a.filter((x) => !/^-d.$/.test(x)) },
  tail: without(/^-[^-]*[fF]|^--(f|r)/),
  tree: without(/^-[^-]*[oRl]|^--(o|from)/),
  file: without(/^-[^-]*[CmzZ]|^--(c|m|u)/),
  find: without(/^-(exec|ok|delete|fprint|fls|follow|files0|L)/),
  sort: { ok: (a) => a.every((x) => !x.startsWith('-') || /^(-[bdfghinruVz]+|-k[\d.,a-z]+|-k|-t.?)$/.test(x)) },
  uniq: { ok: (a) => a.every((x) => /^-[cdiu]+$/.test(x)) },
  date: { ok: (a) => a.every((x) => /^(\+.*|-u|-R|-I\w*|--utc|--iso-8601.*)$/.test(x)), free: true },
  jq: without(/env|import|include|__prog|^-[^-]*L|^--(l|a|r|s)[a-z]*file/i),
  command: { ok: (a) => a[0] === '-v' },
  sed: {
    ok: (a) => a[0] === '-n' && SED.test(a[1] || '') && a.slice(2).every((x) => !x.startsWith('-')),
    paths: (a) => a.slice(2),
  },
}));
const CMDLETS = new Map(Object.entries({
  ...all('get-childitem gci dir get-item gi get-filehash select-string sls select-object select measure-object measure sort-object get-unique test-path resolve-path split-path out-string format-table ft format-list fl format-wide compare-object convertfrom-json convertto-json', {}),
  ...all('write-output write write-host get-date get-location gl out-null', { free: true }),
  ...all('get-content gc cat type', without(/^-w/i)), // -Wait never ends
}));

function harmless({ words: [name, ...words] }, at) {
  if (name.quoted || !/^[a-z][\w-]*$/i.test(name.text)) return false;
  const key = at.ps ? name.text.toLowerCase() : name.text;
  const rule = (at.ps && CMDLETS.get(key)) || COMMANDS.get(key);
  if (!rule) return false;
  const args = [];
  for (const w of words) {
    if (w.glob && w.literal) return false;
    const names = w.glob ? expand(w.text, at) : [];
    if (!names) return false;
    args.push(...(names.length ? names : [w.text]));
  }
  if (rule === git) return git(args, at);
  if (rule.ok && !rule.ok(args)) return false;
  // `echo *` still names files, so wildcards are looked at even where plain words are not.
  const checked = rule.free ? args.filter((x, i) => words.some((w) => w.glob) && !x.startsWith('-')) : rule.paths ? rule.paths(args) : args;
  return checked.every((x) => stays(x, at, at.ps));
}

/** True when `command`, run in `cwd`, does nothing but read what is in there. */
export function onlyReads(command, cwd, { ps = WIN } = {}) {
  try {
    const steps = parse(String(command).replace(/\r\n/g, '\n'), ps);
    if (!steps?.length || steps.length > 60) return false;
    let dir = cwd;
    // `cd` only at the very start: later on it may or may not have happened.
    const [{ words, then }] = steps;
    if (words[0].text === 'cd' && !words[0].quoted) {
      if (words.length !== 2 || words[1].glob || words[1].text.startsWith('-') || !['&&', ';', null].includes(then)) return false;
      if (!stays(words[1].text, { cwd, dir, ps }, ps)) return false;
      dir = fs.realpathSync.native(locate(words[1].text, dir, ps));
      if (!fs.statSync(dir).isDirectory()) return false;
      steps.shift();
    }
    return steps.every((s) => harmless(s, { cwd, dir, ps }));
  } catch { return false; }
}
