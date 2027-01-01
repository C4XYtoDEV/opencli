// Settings, keys and sessions live in ~/.opencli (or $OPENCLI_HOME).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const HOME = process.env.OPENCLI_HOME || path.join(os.homedir(), '.opencli');
const SESSIONS = path.join(HOME, 'sessions');
const at = (name) => path.join(HOME, name);

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
    // A damaged file is kept for inspection, not silently overwritten.
    if (e.code !== 'ENOENT') try { fs.renameSync(file, `${file}.damaged`); } catch { /* nothing else to do */ }
    return fallback;
  }
}

function writeJson(file, data, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode });
  fs.renameSync(tmp, file);
}

export const config = { current: null, recent: [], effort: null, mode: 'ask', custom: null, language: null, theme: null, animation: true, ...readJson(at('config.json'), {}) };
const keys = readJson(at('keys.json'), {});

export const saveConfig = (patch = {}) => { Object.assign(config, patch); writeJson(at('config.json'), config); };
export const savedKey = (id) => keys[id] || null;
export function saveKey(id, key) {
  if (key) keys[id] = key; else delete keys[id];
  writeJson(at('keys.json'), keys);
}

export const loadHistory = () => readJson(at('history.json'), []);
export const saveHistory = (list) => writeJson(at('history.json'), list.slice(-200));

export const newSession = (cwd) => ({ id: randomUUID(), cwd, created: Date.now(), updated: Date.now(), title: '', history: [], backend: {}, usage: { input: 0, output: 0, cost: 0 } });
export function saveSession(s) {
  if (!s.history.length) return;
  s.updated = Date.now();
  writeJson(path.join(SESSIONS, `${s.id}.json`), s);
}
export function listSessions(cwd) {
  let files = [];
  try { files = fs.readdirSync(SESSIONS).filter((f) => f.endsWith('.json')); } catch { return []; }
  return files.map((f) => readJson(path.join(SESSIONS, f), null))
    .filter((s) => s?.history?.length && (!cwd || s.cwd === cwd))
    .sort((a, b) => b.updated - a.updated);
}
