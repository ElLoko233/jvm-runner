'use strict';
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const P = require('./parse');

const mb = n => (n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB');

/** Entries of a zip / APK, read from its central directory: [{ name, comp, raw }] */
function zipEntries(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const tailLen = Math.min(size, 65557);
    const tail = Buffer.alloc(tailLen);
    fs.readSync(fd, tail, 0, tailLen, size - tailLen);
    const i = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    if (i < 0) throw new Error('Not a zip file');
    const count = tail.readUInt16LE(i + 10), cdSize = tail.readUInt32LE(i + 12), cdOff = tail.readUInt32LE(i + 16);
    const cd = Buffer.alloc(cdSize);
    fs.readSync(fd, cd, 0, cdSize, cdOff);
    const out = [];
    for (let p = 0, n = 0; n < count && p + 46 <= cd.length; n++) {
      if (cd.readUInt32LE(p) !== 0x02014b50) break;
      const nl = cd.readUInt16LE(p + 28), el = cd.readUInt16LE(p + 30), cl = cd.readUInt16LE(p + 32);
      out.push({ name: cd.toString('utf8', p + 46, p + 46 + nl), comp: cd.readUInt32LE(p + 20), raw: cd.readUInt32LE(p + 24) });
      p += 46 + nl + el + cl;
    }
    return out;
  } finally {
    fs.closeSync(fd);
  }
}

function category(name) {
  if (/^classes\d*\.dex$/.test(name)) return 'Code (dex)';
  const lib = /^lib\/([^/]+)\//.exec(name);
  if (lib) return `Native libraries (${lib[1]})`;
  if (name.startsWith('res/') || name === 'resources.arsc') return 'Resources';
  if (name.startsWith('assets/')) return 'Assets';
  if (name.startsWith('META-INF/')) return 'Signing & metadata';
  return 'Other';
}

/** { file, size, versionName, versionCode, groups: [[name, bytes]], biggest: [entry] } for a built variant, or null. */
function analyse(c) {
  const meta = P.findApkMetadata(c.moduleDir, c.variant);
  if (!meta || !meta.apk || !fs.existsSync(meta.apk)) return null;
  const entries = zipEntries(meta.apk);
  const groups = {};
  for (const e of entries) groups[category(e.name)] = (groups[category(e.name)] || 0) + e.comp;
  let version = {};
  try {
    const j = JSON.parse(fs.readFileSync(path.join(path.dirname(meta.apk), 'output-metadata.json'), 'utf8'));
    version = (j.elements || [])[0] || {};
  } catch { /* optional */ }
  return {
    file: meta.apk, size: fs.statSync(meta.apk).size, appId: meta.applicationId, versionName: version.versionName, versionCode: version.versionCode,
    groups: Object.entries(groups).sort((a, b) => b[1] - a[1]),
    biggest: entries.slice().sort((a, b) => b.comp - a.comp).slice(0, 15),
  };
}

/** One-line size summary after a build, with the change since the previous build of the same variant. */
function sizeNote(c, state) {
  let info;
  try { info = analyse(c); } catch { return ''; }
  if (!info) return '';
  const key = 'apkSize:' + c.id + ':' + c.moduleDir;
  const before = state(key);
  state(key, info.size);
  const delta = before && before !== info.size ? ` (${info.size > before ? '+' : '−'}${mb(Math.abs(info.size - before))})` : '';
  return `APK ${mb(info.size)}${delta}`;
}

async function show(c) {
  let info;
  try { info = analyse(c); } catch (e) { vscode.window.showErrorMessage('Could not read the APK: ' + e.message); return; }
  if (!info) { vscode.window.showWarningMessage(`No APK found for ${c.variant}. Build it first.`); return; }
  const pct = n => ((n / info.size) * 100).toFixed(1).padStart(5) + ' %';
  const items = [
    { label: `$(package) ${path.basename(info.file)}`, description: mb(info.size), detail: `${info.appId || ''}  ·  version ${info.versionName || '?'} (${info.versionCode || '?'})`, reveal: true },
    { label: 'What takes up the space', kind: vscode.QuickPickItemKind.Separator },
    ...info.groups.map(([name, n]) => ({ label: name, description: `${mb(n)}   ${pct(n)}` })),
    { label: 'Largest files', kind: vscode.QuickPickItemKind.Separator },
    ...info.biggest.map(e => ({ label: e.name, description: `${mb(e.comp)}   ${pct(e.comp)}` })),
  ];
  const pick = await vscode.window.showQuickPick(items, { placeHolder: `APK contents — ${c.label}`, matchOnDescription: true });
  if (pick && pick.reveal) vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(info.file));
}

module.exports = { analyse, sizeNote, show, mb };
