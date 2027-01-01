import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { LANGUAGES, setLang, t, TEXTS } from '../src/i18n.js';
import { provider, PROVIDERS } from '../src/providers/index.js';

const root = new URL('../src/', import.meta.url);
const source = fs.readdirSync(root, { recursive: true }).filter((f) => f.endsWith('.js') && !f.includes('locales'))
  .map((f) => [f, fs.readFileSync(new URL(f.replace(/\\/g, '/'), root), 'utf8')]);
test.afterEach(() => setLang('en'));

test('every language has every text, with the same values in it', () => {
  const keys = Object.keys(TEXTS.en);
  for (const id of Object.keys(LANGUAGES)) {
    assert.deepEqual(Object.keys(TEXTS[id]).sort(), [...keys].sort(), id);
    for (const k of keys) {
      const a = TEXTS.en[k], b = TEXTS[id][k];
      assert.equal(typeof b, typeof a, `${id} ${k}`);
      if (typeof a !== 'function') { assert.ok(b.length, `${id} ${k}`); continue; }
      assert.equal(b.length, a.length, `${id} ${k}`);
      const out = b(...Array.from({ length: b.length }, (_, i) => `<${i}>?`));
      for (let i = 0; i < b.length; i++) assert.ok(out.includes(`<${i}>`), `${id} ${k} leaves out value ${i}`);
    }
  }
});

test('every text the program asks for exists', () => {
  const keys = Object.keys(TEXTS.en), used = new Set();
  for (const [file, code] of source) {
    for (const [, k] of code.matchAll(/'([a-z]+(?:\.[\w-]+)+)'/gi)) if (keys.some((x) => x.split('.')[0] === k.split('.')[0]) && !/\.(js|json|md)$/.test(k)) { if (keys.includes(k)) used.add(k); else if (/^(list|key|ask|always|mode|cmd|note|http|net|reply|cli|info|secret|server|think|theme|busy|line|out)\./.test(k)) assert.fail(`${file}: ${k}`); }
    for (const [, k] of code.matchAll(/\bt\('([^']+)'/g)) { assert.ok(keys.includes(k), `${file}: ${k}`); used.add(k); }
    for (const [, k] of code.matchAll(/\bt\(`([a-zA-Z]+\.)\$\{/g)) keys.filter((x) => x.startsWith(k)).forEach((x) => used.add(x));
  }
  assert.deepEqual(keys.filter((k) => !used.has(k)), [], 'texts nobody uses');
  for (const p of PROVIDERS) assert.ok(keys.includes(`about.${p.id}`), p.id);
});

test('no Polish is left in the code outside the translations', () => {
  for (const [file, code] of source) for (const l of code.split('\n')) if (!/Język|replace\(\/ł/.test(l)) assert.doesNotMatch(l, /[ąćęłńóśźż]/i, file);
});

test('changing the language changes what is shown, with the right plurals', () => {
  const lines = (id) => { setLang(id); return [1, 2, 5, 22].map((c) => t('note.lines', c)); };
  assert.deepEqual(lines('en'), ['1 line', '2 lines', '5 lines', '22 lines']);
  assert.deepEqual(lines('pl'), ['1 linia', '2 linie', '5 linii', '22 linie']);
  assert.deepEqual(lines('uk'), ['1 рядок', '2 рядки', '5 рядків', '22 рядки']);
  assert.equal(provider('custom').name, 'Власний сервер');
  setLang('xx');
  assert.equal(t('ask.yes'), 'Yes');
});
