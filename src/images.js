// Pictures in messages: finding them, bringing them to a size every model takes, keeping a copy.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOME } from './config.js';
import { t } from './i18n.js';
import { which } from './proc.js';

const WIN = process.platform === 'win32', MAC = process.platform === 'darwin';
const DIR = path.join(HOME, 'images');
const KEEP_DAYS = 60;
const MAX_SIDE = 2000; // the limit some models set once a conversation holds many pictures
const MAX_BYTES = 3.5e6;
const HARD_SIDE = 8000;
/** How many bytes of pictures one conversation can carry: every request sends them all again. */
export const ROOM = 18e6;
/** What attaches the clipboard. On Windows the terminal keeps Ctrl+V to itself. */
export const IMAGE_KEY = WIN ? 'Alt+V' : 'Ctrl+V';

const EXT = 'png|jpe?g|gif|webp|bmp|tiff?|heic|heif|avif|ico';
const PICTURE = new RegExp(`\\.(?:${EXT})$`, 'i');
const SUFFIX = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };

/** Type and size of a picture in a format that models take, or null. */
export function identify(b) {
  try {
    if (b.readUInt32BE(0) === 0x89504e47) return { type: 'image/png', width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
    const head = b.toString('latin1', 0, 16);
    if (head.startsWith('GIF8')) return { type: 'image/gif', width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
    if (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') {
      const type = 'image/webp';
      if (head.endsWith('VP8X')) return { type, width: b.readUIntLE(24, 3) + 1, height: b.readUIntLE(27, 3) + 1 };
      if (head.endsWith('VP8L')) { const n = b.readUInt32LE(21); return { type, width: (n & 0x3fff) + 1, height: ((n >> 14) & 0x3fff) + 1 }; }
      return { type, width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
    }
    if (b[0] === 0xff && b[1] === 0xd8) {
      for (let i = 2; i < b.length;) {
        if (b[i] !== 0xff) { i++; continue; }
        const m = b[i + 1];
        if (m === 0xff || m === 0x01 || (m >= 0xd0 && m <= 0xd9)) { i += m === 0xff ? 1 : 2; continue; }
        if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) return { type: 'image/jpeg', width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5) };
        i += 2 + b.readUInt16BE(i + 2);
      }
    }
  } catch { /* cut short or damaged */ }
  return null;
}

// ------------------------------------------------------------------ what the system can do

/** Runs a system tool. Null when it is missing or fails. */
function run(file, args, env = {}) {
  return new Promise((ok) => {
    if (!file) { ok(null); return; }
    const child = spawn(file, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], timeout: 30000, env: { ...process.env, ...env } });
    const out = [];
    child.stdout.on('data', (d) => out.push(d));
    child.on('error', () => ok(null));
    child.on('close', (code) => ok(code === 0 ? Buffer.concat(out) : null));
  });
}
// No double quotes in these scripts: they travel as one argument.
const powershell = (script, env) => run('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-Command', `$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)\n${script}`], env);

const CONVERT = `
Add-Type -AssemblyName PresentationCore, WindowsBase
$in = [IO.File]::OpenRead($env:OPENCLI_IN)
$frame = [Windows.Media.Imaging.BitmapDecoder]::Create($in, 'IgnoreColorProfile', 'OnLoad').Frames[0]
$turn = 0
try { $turn = @{ 3 = 180; 6 = 90; 8 = 270 }[[int]$frame.Metadata.GetQuery('System.Photo.Orientation')] } catch { }
$scale = [Math]::Min(1.0, ${MAX_SIDE} / [Math]::Max($frame.PixelWidth, $frame.PixelHeight))
$move = New-Object Windows.Media.TransformGroup
$move.Children.Add((New-Object Windows.Media.ScaleTransform $scale, $scale))
if ($turn) { $move.Children.Add((New-Object Windows.Media.RotateTransform $turn)) }
$made = New-Object Windows.Media.Imaging.TransformedBitmap $frame, $move
if ($env:OPENCLI_OUT.EndsWith('.jpg')) { $save = New-Object Windows.Media.Imaging.JpegBitmapEncoder; $save.QualityLevel = 85 } else { $save = New-Object Windows.Media.Imaging.PngBitmapEncoder }
$save.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create($made))
$out = [IO.File]::Create($env:OPENCLI_OUT)
$save.Save($out)
$out.Close()`;

/** Redraws `file` as `out`, no larger than MAX_SIDE and the right way up. */
async function redraw(file, out, info) {
  if (WIN) await powershell(CONVERT, { OPENCLI_IN: file, OPENCLI_OUT: out });
  else if (MAC) {
    let side = info && Math.max(info.width, info.height);
    side ||= Math.max(0, ...[...String(await run('/usr/bin/sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', file])).matchAll(/pixel\w+: (\d+)/g)].map((m) => Number(m[1])));
    await run('/usr/bin/sips', ['-s', 'format', ...(out.endsWith('.jpg') ? ['jpeg', '-s', 'formatOptions', '85'] : ['png']), ...(side > MAX_SIDE ? ['-Z', String(MAX_SIDE)] : []), file, '--out', out]);
  } else await run(which('magick') || which('convert'), [`${file}[0]`, '-auto-orient', '-resize', `${MAX_SIDE}x${MAX_SIDE}>`, '-quality', '85', out]);
}

const CLIPBOARD_WIN = `
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$data = [Windows.Forms.Clipboard]::GetDataObject()
if (-not $data) { exit }
if ($data.GetDataPresent('FileDrop')) { $data.GetData('FileDrop'); exit }
$png = $null
if ($data.GetDataPresent('PNG')) { $png = $data.GetData('PNG') }
if ($png -is [IO.Stream]) { $out = [IO.File]::Create($env:OPENCLI_OUT); $png.Position = 0; $png.CopyTo($out); $out.Close() }
elseif ($data.GetDataPresent('Bitmap')) { $data.GetData('Bitmap').Save($env:OPENCLI_OUT, [Drawing.Imaging.ImageFormat]::Png) }`;

// `picture` is a word of AppleScript's own, hence the names.
export const CLIPBOARD_MAC = `on run argv
  if (clipboard info for «class furl») is not {} then return POSIX path of (the clipboard as «class furl»)
  set pngData to the clipboard as «class PNGf»
  set outFile to open for access POSIX file (item 1 of argv) with write permission
  write pngData to outFile
  close access outFile
  return ""
end run`;

/** Saves the clipboard's picture as `out`, or returns the names of the files copied there. */
async function readClipboard(out) {
  if (WIN) return String(await powershell(CLIPBOARD_WIN, { OPENCLI_OUT: out }) || '').split(/\r?\n/).filter(Boolean);
  if (MAC) return String(await run('/usr/bin/osascript', ['-e', CLIPBOARD_MAC, out]) || '').split('\n').filter(Boolean);
  const data = process.env.WAYLAND_DISPLAY ? await run(which('wl-paste'), ['-n', '-t', 'image/png']) : await run(which('xclip'), ['-selection', 'clipboard', '-t', 'image/png', '-o']);
  if (data?.length) fs.writeFileSync(out, data);
  return [];
}

// ------------------------------------------------------------------ taking pictures in

let made = 0;
/** Gives `use` the name of a file to write to, and removes the file afterwards. */
async function withTemp(ext, use) {
  fs.mkdirSync(DIR, { recursive: true });
  const file = path.join(DIR, `new-${process.pid}-${++made}.${ext}`);
  try { return await use(file); } finally { fs.rmSync(file, { force: true }); }
}
const readBack = (file) => { try { const buf = fs.readFileSync(file), info = identify(buf); return info && { buf, info }; } catch { return null; } };

function tidy() {
  for (const f of fs.readdirSync(DIR)) {
    const file = path.join(DIR, f);
    try { if (Date.now() - fs.statSync(file).mtimeMs > KEEP_DAYS * 864e5) fs.rmSync(file); } catch { /* in use, next time */ }
  }
}

/**
 * Reads a picture and keeps a copy, so that the conversation still has it when the original is gone.
 * Returns { file, type, size, name, from }. Throws an error meant for the person.
 */
export async function load(file, { name = path.basename(file), from = file } = {}) {
  let buf;
  try { if (!fs.statSync(file).isFile()) throw new Error(); buf = fs.readFileSync(file); } catch { throw new Error(t('image.missing', name || file)); }
  let info = identify(buf);
  const side = info ? Math.max(info.width, info.height) : 0;
  if (!info || side > MAX_SIDE || buf.length > MAX_BYTES) {
    let small = null;
    // PNG keeps text sharp. JPEG is for photos, and for whatever is still too large.
    for (const ext of info?.type === 'image/jpeg' || /\.hei[cf]$/i.test(file) ? ['jpg'] : ['png', 'jpg']) {
      small = await withTemp(ext, async (out) => { await redraw(file, out, info); return readBack(out); });
      if (small && small.buf.length <= MAX_BYTES) break;
    }
    if (small && small.buf.length <= MAX_BYTES) ({ buf, info } = small);
    else if (!info) throw new Error(t('image.format', name || file));
    else if (side > HARD_SIDE || buf.length > MAX_BYTES) throw new Error(t('image.tooBig', name || file));
  }
  fs.mkdirSync(DIR, { recursive: true });
  const copy = path.join(DIR, `${createHash('sha256').update(buf).digest('hex').slice(0, 24)}.${SUFFIX[info.type]}`);
  if (fs.existsSync(copy)) fs.utimesSync(copy, new Date(), new Date()); else fs.writeFileSync(copy, buf, { mode: 0o600 });
  tidy();
  return { file: copy, type: info.type, size: buf.length, name, from };
}

export const loadAll = async (files) => { const out = []; for (const f of files) out.push(await load(f)); return out; };

/** The pictures on the clipboard: a copied picture, a screenshot or copied files. */
export const fromClipboard = () => withTemp('png', async (out) => {
  const files = (await readClipboard(out)).filter((f) => PICTURE.test(f));
  if (files.length) return loadAll(files);
  return fs.existsSync(out) ? [await load(out, { name: null, from: null })] : [];
});

/** The full path of an existing picture, or null. Network places are left alone: a pasted name must not contact them. */
function picture(name, cwd) {
  if (!PICTURE.test(name) || /^[\\/]{2}/.test(name)) return null;
  const file = path.resolve(cwd, name.replace(/^~(?=[\\/])/, os.homedir()));
  try { return fs.statSync(file).isFile() ? file : null; } catch { return null; }
}

/** Splits what a terminal types when files are dropped on it: quoted, escaped or as addresses. */
function dropped(text) {
  const out = [];
  for (const [, a, b, c] of text.matchAll(WIN ? /"([^"]*)"|'([^']*)'|(\S+)/g : /"([^"]*)"|'([^']*)'|((?:\\.|[^\s\\])+)/g)) {
    let name = a ?? b ?? (WIN ? c : c.replace(/\\(.)/g, '$1'));
    if (/^file:\/\/\//i.test(name)) try { name = fileURLToPath(name); } catch { /* not an address after all */ }
    out.push(name);
  }
  return out;
}

/** The pictures `text` names, when it is nothing but full paths of pictures. Null for any other text. */
export function picturesIn(text, cwd, { relative = false } = {}) {
  const s = text.trim();
  if (!s || s.length > 8000) return null;
  const full = (f) => relative || path.isAbsolute(f) || /^~[\\/]/.test(f);
  for (const names of [[s], dropped(s)]) {
    const files = names.map((f) => full(f) && picture(f, cwd));
    if (files.length && files.every(Boolean)) return files;
  }
  return null;
}

/** The pictures a message points at with @path. A name may have spaces in it. */
export function mentioned(text, cwd) {
  const found = [];
  for (const m of text.matchAll(/(?<=^|[\s("'])@/g)) {
    const name = new RegExp(`^[^\\n@]*?\\.(?:${EXT})(?![\\w.])`, 'i').exec(text.slice(m.index + 1, m.index + 600))?.[0];
    const file = name && picture(name.replace(/^["']/, ''), cwd);
    if (file && !found.includes(file)) found.push(file);
  }
  return found;
}

/** Adds the pictures a user's message points at. `warn` hears about the ones that could not be read. */
export async function attachMentioned(message, cwd, warn) {
  for (const file of mentioned(message.text, cwd)) {
    try {
      const image = { ...await load(file), tag: `@${path.basename(file)}` };
      if (!message.images?.some((i) => i.file === image.file)) (message.images ||= []).push(image);
    } catch (e) { warn(e.message); }
  }
}

// ------------------------------------------------------------------ handing them on

const cache = new Map();
/** The picture's content in base64. */
export function base64({ file }) {
  if (!cache.has(file)) cache.set(file, fs.readFileSync(file).toString('base64'));
  return cache.get(file);
}

export const weight = (history) => history.reduce((n, h) => n + (h.images || []).reduce((s, i) => s + i.size, 0), 0);

/**
 * The parts of a message with pictures: each picture after its name, then the text.
 * `show` and `say` wrap a picture and a text the way the receiving API wants them.
 */
export function parts({ text, images }, show, say) {
  return [...images.flatMap((i) => {
    if (!fs.existsSync(i.file)) return [say(`${i.tag} is no longer available.`)];
    const name = i.from ? `${i.tag} (file: ${i.from})` : images.length > 1 ? i.tag : null;
    return [...(name ? [say(name)] : []), show(i)];
  }), say(text)];
}

/** The same message for a model that takes only text. */
export const withoutPictures = ({ text, images }) => `${text}\n\n[Attached but not visible to you, because you take only text: ${images.map((i) => i.tag).join(', ')}. Tell the user if it matters.]`;
