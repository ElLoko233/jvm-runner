'use strict';
// Pure helpers (no vscode dependency) so they can be tested with plain node.
const fs = require('fs');
const path = require('path');

const cap = s => (s ? s[0].toUpperCase() + s.slice(1) : s);

function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:"'])\/\/.*$/gm, '$1');
}

/** Body of the first `name { ... }` block, or null. */
function findBlock(text, name) {
  const m = new RegExp('(^|[^\\w.])' + name + '\\s*(?:\\(\\s*\\))?\\s*\\{').exec(text);
  if (!m) return null;
  let i = m.index + m[0].length;
  const start = i;
  for (let depth = 1; i < text.length && depth > 0; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}') depth--;
  }
  return text.slice(start, i - 1);
}

/** Named blocks directly inside a block body: `foo { }`, `create("foo") { }` ... */
function childBlocks(body) {
  const out = [];
  let depth = 0, segStart = 0, childStart = -1, name = null;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === '{') {
      if (depth === 0) {
        const seg = body.slice(segStart, i);
        const m = seg.match(/(?:(?:create|getByName|register|maybeCreate|named)\s*\(\s*["']([\w-]+)["']\s*\)|\b(\w+))\s*(?:\(\s*\))?\s*$/);
        name = m ? (m[1] || m[2]) : null;
        childStart = i + 1;
      }
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) {
        if (name) out.push({ name, body: body.slice(childStart, i) });
        segStart = i + 1;
        name = null;
      }
    } else if (depth === 0 && ch === '\n') segStart = i + 1;
  }
  return out;
}

/** Module paths (":app", ":lib:core") declared in a settings.gradle(.kts). */
function parseIncludes(settingsText) {
  const t = stripComments(settingsText);
  const out = new Set();
  const re = /\binclude\b([^\n]*(?:,\s*\n[^\n]*)*)/g;
  let m;
  while ((m = re.exec(t))) {
    const q = /["'](:?[\w\-.:]+)["']/g;
    let s;
    while ((s = q.exec(m[1]))) out.add(s[1].startsWith(':') ? s[1] : ':' + s[1]);
  }
  return [...out];
}

/** 'android-app' | 'android-lib' | 'spring' | 'app' | 'jvm-lib' | 'other' */
function classifyGradleModule(text) {
  const t = stripComments(text).split('\n').filter(l => !/apply\s*\(?\s*false/.test(l)).join('\n');
  if (/com\.android\.application|plugins\.[\w.]*android[.\-_]?application\b/i.test(t)) return 'android-app';
  if (/com\.android\.(library|dynamic-feature)|plugins\.[\w.]*android[.\-_]?library\b/i.test(t)) return 'android-lib';
  if (/(id\s*\(?\s*|apply\s+plugin:\s*)["']org\.springframework\.boot["']|plugins\.[\w.]*spring[\w.]*boot/i.test(t)) return 'spring';
  if (/(id\s*\(?\s*|apply\s+plugin:\s*)["']application["']|^\s*application\s*$|^\s*application\s*\{|org\.jetbrains\.compose|\bmainClass(Name)?\b/m.test(t)) return 'app';
  if (/["'`]java(-library)?["'`]|^\s*java\s*$|kotlin\s*\(\s*["'](jvm|multiplatform)["']\s*\)|org\.jetbrains\.kotlin\.(jvm|multiplatform)|plugins\.[\w.]*kotlin|["']groovy["']|["']scala["']/m.test(t)) return 'jvm-lib';
  return 'other';
}

/** All build variants (flavor combinations x build types) of an Android module build file. */
function androidVariantDetails(text) {
  const t = stripComments(text);
  const android = findBlock(t, 'android') || t;
  const types = new Set(['debug', 'release']);
  const bt = findBlock(android, 'buildTypes');
  if (bt) childBlocks(bt).forEach(c => types.add(c.name));

  const flavors = [];
  const pf = findBlock(android, 'productFlavors');
  if (pf) {
    for (const c of childBlocks(pf)) {
      const d = c.body.match(/\bdimension\s*[=(]?\s*["']([\w-]+)["']/);
      flavors.push({ name: c.name, dim: d ? d[1] : '' });
    }
  }
  let dims = [];
  const fd = android.match(/\bflavorDimensions\b([^\n]*)/);
  if (fd) dims = (fd[1].match(/["']([\w-]+)["']/g) || []).map(s => s.slice(1, -1));
  for (const f of flavors) if (!dims.includes(f.dim)) dims.push(f.dim);
  const groups = dims.map(d => flavors.filter(f => f.dim === d).map(f => f.name)).filter(g => g.length);
  let combos = [[]];
  for (const g of groups) combos = combos.flatMap(c => g.map(n => [...c, n]));
  const out = [];
  for (const c of combos) {
    const flavorName = c.map((n, i) => (i ? cap(n) : n)).join('');
    for (const b of types) out.push({ name: flavorName ? flavorName + cap(b) : b, flavors: c, buildType: b });
  }
  return out;
}
const androidVariants = text => androidVariantDetails(text).map(v => v.name);

function literalValue(v) {
  const m = v.trim().replace(/\)\s*$/, '').match(/^'"(.*)"'$|^"\\"(.*)\\""$/);
  return m ? (m[1] !== undefined ? m[1] : m[2]) : undefined;
}
function configFields(body) {
  const out = {};
  const re = /buildConfigField\s*\(?\s*["'](\w+)["']\s*,\s*["'](\w+)["']\s*,\s*([^\n]+)/g;
  let m;
  while ((m = re.exec(body))) { const v = literalValue(m[3]); if (v !== undefined) out[m[2]] = v; }
  return out;
}
/** Literal buildConfigField values in effect for a variant (secrets are never returned). */
function variantFields(text, flavors, buildType) {
  const t = stripComments(text);
  const android = findBlock(t, 'android') || t;
  const res = {};
  const dc = findBlock(android, 'defaultConfig');
  if (dc) Object.assign(res, configFields(dc));
  const pf = findBlock(android, 'productFlavors');
  if (pf) for (const c of childBlocks(pf)) if (flavors.includes(c.name)) Object.assign(res, configFields(c.body));
  const bt = findBlock(android, 'buildTypes');
  if (bt) for (const c of childBlocks(bt)) if (c.name === buildType) Object.assign(res, configFields(c.body));
  for (const k of Object.keys(res)) if (/KEY|SECRET|TOKEN|PASSW|CREDENTIAL/i.test(k)) delete res[k];
  return res;
}

function androidNamespace(text) {
  const m = stripComments(text).match(/\bnamespace\s*=?\s*\(?\s*["']([\w.]+)["']/);
  return m ? m[1] : undefined;
}

/**
 * Activities declared in an AndroidManifest.xml: [{ name, exported }].
 * Only exported activities can be started from outside the app (adb, Run, deep links).
 */
function manifestActivities(xml) {
  const out = new Map();
  const re = /<activity\b([^>]*?)(\/?)>/g;
  let m;
  while ((m = re.exec(xml))) {
    const name = (/android:name\s*=\s*"([^"]+)"/.exec(m[1]) || [])[1];
    if (!name) continue;
    const flag = (/android:exported\s*=\s*"(true|false)"/.exec(m[1]) || [])[1];
    let body = '';
    if (!m[2]) { const end = xml.indexOf('</activity>', re.lastIndex); body = end < 0 ? '' : xml.slice(re.lastIndex, end); }
    // without the attribute, old targets treat an activity with an intent filter as exported
    out.set(name, { name, exported: flag ? flag === 'true' : /<intent-filter/.test(body) });
  }
  return [...out.values()];
}

/** JUnit tests in a source file: { fqcn, classLine, methods: [{ name, line }] } or null. */
function testsIn(text) {
  const cm = /^[ \t]*(?:@\w+(?:\([^)]*\))?\s*)*(?:(?:public|open|abstract|final|internal)\s+)*class\s+(\w+)/m.exec(text);
  if (!cm) return null;
  const pkgM = text.match(/^\s*package\s+([\w.]+)/m);
  const lineOf = idx => text.slice(0, idx).split('\n').length - 1;
  const methods = [];
  const re = /@(?:org\.junit\.[\w.]*\.)?(?:Test|ParameterizedTest|RepeatedTest)\b(?:\([^)]*\))?\s*(?:@\w[\w.]*(?:\([^)]*\))?\s*)*(?:(?:public|private|protected|internal|final|static|open|suspend)\s+)*(?:void\s+(\w+)\s*\(|fun\s+(?:`([^`]+)`|(\w+))\s*\()/g;
  let m;
  while ((m = re.exec(text))) methods.push({ name: m[1] || m[2] || m[3], line: lineOf(m.index + m[0].length - 1) });
  if (!methods.length) return null;
  return { fqcn: (pkgM ? pkgM[1] + '.' : '') + cm[1], classLine: lineOf(cm.index + cm[0].length - 1), methods };
}

/** `ls -la` output -> [{ name, type: 'd'|'-'|'l', size, date, target }] */
function parseLs(out) {
  const list = [];
  for (const line of out.split(/\r?\n/)) {
    const m = /^([-dlcbsp])[rwxsStT-]{9}\S*\s+\d+\s+\S+\s+\S+\s+(\d+(?:,\s*\d+)?)\s+(\d{4}-\d\d-\d\d)\s+(\d\d:\d\d)\s+(.+)$/.exec(line);
    if (!m) continue;
    let name = m[5], target;
    if (m[1] === 'l' && name.includes(' -> ')) [name, target] = name.split(' -> ');
    if (name === '.' || name === '..') continue;
    list.push({ name, type: m[1], size: parseInt(m[2], 10) || 0, date: m[3] + ' ' + m[4], target });
  }
  return list.sort((a, b) => Number(a.type === '-') - Number(b.type === '-') || a.name.localeCompare(b.name));
}

/** Runtime permissions from `dumpsys package <pkg>`: [{ name, granted }] */
function parsePermissions(dump) {
  const i = dump.indexOf('runtime permissions:');
  if (i < 0) return [];
  const out = [];
  for (const line of dump.slice(i).split(/\r?\n/).slice(1)) {
    const m = /^\s+([\w.]+): granted=(true|false)/.exec(line);
    if (!m) break;
    out.push({ name: m[1], granted: m[2] === 'true' });
  }
  return out;
}

function androidApplicationId(text) {
  const m = stripComments(text).match(/\bapplicationId\s*=?\s*\(?\s*["']([\w.]+)["']/);
  return m ? m[1] : undefined;
}

/** Reads AGP's output-metadata.json for a variant: { applicationId, apk }. */
function findApkMetadata(moduleDir, variant) {
  const base = path.join(moduleDir, 'build', 'outputs', 'apk');
  const walk = (dir, depth) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isFile() && e.name === 'output-metadata.json') {
        try {
          const j = JSON.parse(fs.readFileSync(p, 'utf8'));
          if (j.variantName === variant) {
            const el = (j.elements || [])[0];
            return { applicationId: j.applicationId, apk: el && el.outputFile ? path.join(dir, el.outputFile) : undefined };
          }
        } catch { /* ignore */ }
      }
    }
    if (depth < 4) for (const e of entries) if (e.isDirectory()) { const r = walk(path.join(dir, e.name), depth + 1); if (r) return r; }
    return null;
  };
  return walk(base, 0);
}

function parsePom(text) {
  const noParent = text.replace(/<parent>[\s\S]*?<\/parent>/, '');
  const a = noParent.match(/<artifactId>\s*([^<\s]+)\s*<\/artifactId>/);
  return {
    artifactId: a ? a[1] : undefined,
    springBoot: /spring-boot-maven-plugin|spring-boot-starter-parent/.test(text),
    execMain: /exec-maven-plugin[\s\S]*?<mainClass>/.test(text),
  };
}

/** Entry points declared in one source file. Returns fully qualified class names. */
function mainClassesIn(file, text) {
  const out = [];
  const pkgM = text.match(/^\s*package\s+([\w.]+)/m);
  const pkg = pkgM ? pkgM[1] + '.' : '';
  const base = path.basename(file).replace(/\.(java|kts?)$/, '');
  if (file.endsWith('.java')) {
    if (/\bstatic\s+void\s+main\s*\(|\bvoid\s+main\s*\(\s*\)/.test(text)) out.push(pkg + base);
  } else {
    if (/^(?:@\w+\s+)*(?:public\s+|internal\s+)?(?:suspend\s+)?fun\s+main\s*\(/m.test(text)) out.push(pkg + cap(base) + 'Kt');
    const re = /@JvmStatic\s+(?:public\s+)?fun\s+main\s*\(/g;
    let m;
    while ((m = re.exec(text))) {
      const before = text.slice(0, m.index);
      const decls = [...before.matchAll(/\b(companion\s+object|object|class)\s*(\w+)?/g)];
      for (let i = decls.length - 1; i >= 0; i--) {
        if (decls[i][1].startsWith('companion')) continue;
        if (decls[i][2]) { out.push(pkg + decls[i][2]); break; }
      }
    }
  }
  return out;
}

function parseDevices(out) {
  const list = [];
  for (const raw of out.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('*') || /^List of devices/i.test(line) || line.startsWith('adb server')) continue;
    const m = line.match(/^(\S+)\s+(device|offline|unauthorized|authorizing|connecting|recovery|sideload|bootloader|no permissions.*?)(?:\s+(.*))?$/);
    if (!m) continue;
    const props = {};
    for (const p of (m[3] || '').split(/\s+/)) { const i = p.indexOf(':'); if (i > 0) props[p.slice(0, i)] = p.slice(i + 1); }
    list.push({ serial: m[1], state: m[2], props });
  }
  return list;
}

const LOG_RE = /^(\d\d-\d\d\s+\d\d:\d\d:\d\d\.\d+)\s+(\d+)\s+(\d+)\s+([VDIWEFAS])\s+(.*?)\s*:\s?(.*)$/;
/** threadtime line -> [time, pid, tid, level, tag, message] or null */
function parseLogLine(line) {
  const m = LOG_RE.exec(line);
  return m ? [m[1], m[2], m[3], m[4], m[5], m[6]] : null;
}

/** `ps` output -> { pid: processName } */
function parsePs(out) {
  const lines = out.split(/\r?\n/).filter(l => l.trim());
  if (!lines.length) return {};
  const head = lines[0].trim().split(/\s+/);
  let pi = head.indexOf('PID');
  if (pi < 0) pi = head.length === 2 ? 0 : 1;
  const map = {};
  for (const l of lines.slice(1)) {
    const c = l.trim().split(/\s+/);
    if (c.length > pi && /^\d+$/.test(c[pi])) map[c[pi]] = c[c.length - 1];
  }
  return map;
}

module.exports = {
  cap, stripComments, findBlock, childBlocks, parseIncludes, classifyGradleModule, androidVariants, androidVariantDetails,
  variantFields, androidNamespace, manifestActivities, testsIn, parseLs, parsePermissions,
  androidApplicationId, findApkMetadata, parsePom, mainClassesIn, parseDevices, parseLogLine, parsePs,
};
