'use strict';
const vscode = require('vscode');
const cp = require('child_process');
const fs = require('fs');
const path = require('path');
const env = require('./env');
const P = require('./parse');
const { EXCLUDE } = require('./projects');

const RING = 6000;
const fmt = l => `${l[0]} ${String(l[1]).padStart(5)} ${String(l[2]).padStart(5)} ${l[3]} ${l[4]}: ${l[5]}`;
const stamp = () => new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);

/**
 * Streams `adb logcat` of the selected device. The stream feeds the Logcat panel and the crash catcher,
 * so it also runs while the panel is closed (when `wanted()` says an Android app is being worked on).
 */
class LogcatView {
  constructor(ctx, devices, hooks = {}) {
    this.ctx = ctx;
    this.devices = devices;
    this.hooks = hooks;           // { wanted(), describe(), onCrash(report) }
    this.view = null;
    this.proc = null;
    this.serial = null;
    this.pending = [];
    this.ring = [];
    this.statusText = '';
    this.pkg = ctx.workspaceState.get('appId') || '';
    this.ready = false;
    this.crash = null;
    devices.onDidChange(() => this.sync());
  }

  resolveWebviewView(view) {
    this.view = view;
    this.ready = false;
    const media = vscode.Uri.joinPath(this.ctx.extensionUri, 'media');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    const uri = f => view.webview.asWebviewUri(vscode.Uri.joinPath(media, f));
    const csp = `default-src 'none'; style-src ${view.webview.cspSource}; script-src ${view.webview.cspSource};`;
    view.webview.html = `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<link rel="stylesheet" href="${uri('logcat.css')}"></head><body>
<div id="bar">
  <input id="q" spellcheck="false" placeholder="Filter — package:mine  tag:MyTag  -tag:Noise  level:W  pid:1234  some text  /regex/">
  <button id="star" title="Save this filter / remove it from the saved filters">&#9734;</button>
  <select id="saved" title="Saved filters"><option value="">Saved filters</option></select>
  <select id="lvl" title="Minimum level">
    <option value="V">Verbose</option><option value="D">Debug</option><option value="I">Info</option>
    <option value="W">Warn</option><option value="E">Error</option><option value="A">Assert</option>
  </select>
  <button id="mine" title="Toggle showing only the app you ran">My app</button>
  <button id="pause" title="Pause / resume the view">Pause</button>
  <button id="wrap" title="Soft-wrap long lines">Wrap</button>
  <button id="fold" title="Fold long stack traces (click the '… more frames' line to expand one)">Fold</button>
  <button id="end" title="Scroll to the end">&#8595; End</button>
  <button id="export" title="Save the lines currently shown to a file">Export</button>
  <button id="clear" title="Clear logcat (also clears the device buffer)">Clear</button>
</div>
<div id="log"></div><div id="status"></div>
<script src="${uri('logcat.js')}"></script></body></html>`;

    view.webview.onDidReceiveMessage(m => {
      if (m.type === 'ready') {
        this.ready = true;
        this.post({ type: 'config', maxLines: env.cfg().get('logcat.maxLines') });
        this.post({ type: 'app', pkg: this.pkg });
        this.post({ type: 'reset' });
        for (let i = 0; i < this.ring.length; i += 1000) this.post({ type: 'lines', lines: this.ring.slice(i, i + 1000) });
        this.post({ type: 'status', text: this.statusText });
        this.pollPids();
        this.sync();
      } else if (m.type === 'clear') this.clear();
      else if (m.type === 'open') this.openSource(m);
      else if (m.type === 'export') this.exportText(m.text);
    });
    view.onDidDispose(() => { this.view = null; this.ready = false; this.sync(); });
  }

  post(msg) { if (this.view && this.ready) this.view.webview.postMessage(msg); }
  status(text) { this.statusText = text; this.post({ type: 'status', text }); }
  wanted() { return (this.view && this.ready) || (this.hooks.wanted ? this.hooks.wanted() : false); }

  /** Makes sure the stream follows the currently selected device (or stops when nobody needs it). */
  sync() {
    if (!this.wanted()) { if (this.proc) this.stop(); return; }
    const d = this.devices.current();
    if (!d) {
      if (this.proc) this.stop();
      this.status(this.devices.selected ? `Waiting for device ${this.devices.selected}…` : 'No device connected');
      return;
    }
    if (this.proc && this.serial === d.serial) return;
    this.start(d);
  }

  start(d) {
    this.stop();
    this.serial = d.serial;
    this.ring = [];
    this.post({ type: 'reset' });
    const name = this.devices.label(d);
    const backlog = String(env.cfg().get('logcat.backlog') || 2000);
    const proc = cp.spawn(env.adb(), ['-s', d.serial, 'logcat', '-v', 'threadtime', '-T', backlog], { windowsHide: true });
    this.proc = proc;
    this.liveAt = Date.now() + 3000;      // crashes replayed from the backlog are old news
    proc.stdout.setEncoding('utf8');
    let buf = '';
    let last = null;
    proc.stdout.on('data', chunk => {
      buf += chunk;
      const lines = buf.split('\n');
      buf = lines.pop();
      for (let line of lines) {
        line = line.replace(/\r/g, '');
        if (!line || line.startsWith('--------- beginning of')) continue;
        let parsed = P.parseLogLine(line);
        if (parsed) last = parsed;
        else parsed = last ? [last[0], last[1], last[2], last[3], last[4], line] : ['', '', '', 'I', '', line];
        this.pending.push(parsed);
        this.ring.push(parsed);
        if (parsed[4] === 'AndroidRuntime' && parsed[3] === 'E') this.watchCrash(parsed);
      }
      if (this.ring.length > RING + 1000) this.ring.splice(0, this.ring.length - RING);
    });
    let err = '';
    proc.stderr.on('data', c => { err += c; });
    proc.on('error', e => { if (this.proc === proc) { this.proc = null; this.status(`Could not start adb: ${e.message}`); } });
    proc.on('close', () => {
      if (this.proc !== proc) return;
      this.proc = null;
      this.status(`Logcat disconnected from ${name}${err.trim() ? ' — ' + err.trim().split('\n').pop() : ''}`);
      setTimeout(() => this.sync(), 1500);
    });
    this.flushTimer = setInterval(() => {
      if (!this.pending.length) return;
      const lines = this.pending;
      this.pending = [];
      this.post({ type: 'lines', lines });
    }, 100);
    this.pollPids();
    this.pidTimer = setInterval(() => this.pollPids(), 3000);
    this.status(`${name} (${d.serial})`);
  }

  stop() {
    clearInterval(this.flushTimer);
    clearInterval(this.pidTimer);
    this.pending = [];
    if (this.proc) {
      const p = this.proc;
      this.proc = null;
      try { p.kill(); } catch { /* already gone */ }
    }
  }

  // ---- crash catcher ----
  watchCrash(l) {
    if (/^FATAL EXCEPTION/.test(l[5])) this.crash = { pid: l[1], time: l[0], lines: [], live: Date.now() >= this.liveAt };
    if (!this.crash || this.crash.pid !== l[1]) return;
    this.crash.lines.push(l[5]);
    clearTimeout(this.crashTimer);
    this.crashTimer = setTimeout(() => this.finishCrash(), 800);
  }

  finishCrash() {
    const c = this.crash;
    this.crash = null;
    if (!c || !c.live || env.cfg().get('crashCatcher') === false) return;
    const procLine = c.lines.find(s => /^Process: /.test(s)) || '';
    const proc = (/^Process: ([^,\s]+)/.exec(procLine) || [])[1] || '';
    if (this.pkg && proc && proc !== this.pkg && !proc.startsWith(this.pkg + ':')) return;   // somebody else's app
    const at = c.lines.findIndex(s => /^Process: /.test(s));
    const summary = (c.lines[at + 1] || c.lines[1] || 'Crash').trim();
    const frames = c.lines.map(s => /^\s*at ([\w$.]+)\.[\w$<>]+\(([\w$]+\.(?:java|kt)):(\d+)\)/.exec(s)).filter(Boolean)
      .map(m => ({ cls: m[1], file: m[2], line: Number(m[3]) }));
    const d = this.devices.devices.find(x => x.serial === this.serial);
    const context = this.ring.filter(l => l[1] === c.pid).slice(-400).map(fmt);
    const text = [
      `App:      ${proc || this.pkg}`,
      `Build:    ${this.hooks.describe ? this.hooks.describe() : ''}`,
      `Device:   ${d ? `${this.devices.label(d)} · ${this.devices.describe(d)}` : this.serial}`,
      `Time:     ${new Date().toLocaleString()}  (device log time ${c.time})`,
      '', '===== Stack trace =====', ...c.lines,
      '', `===== Last ${context.length} log lines of the crashed process =====`, ...context, '',
    ].join('\n');
    const file = path.join(env.captureDir('crashes'), `${(proc || 'app').replace(/[^\w.-]/g, '_')}-${stamp()}.txt`);
    try { fs.writeFileSync(file, text); } catch { /* reporting must not fail */ }
    if (this.hooks.onCrash) this.hooks.onCrash({ summary, file, frames, proc });
  }

  /** First stack frame that belongs to a source file in the workspace. */
  async locate(frames) {
    for (const f of frames.slice(0, 40)) {
      const pkgPath = f.cls.split('.').filter(s => /^[a-z_]/.test(s)).join('/');
      if (!pkgPath) continue;
      const found = await vscode.workspace.findFiles(`**/${pkgPath}/${f.file}`, EXCLUDE, 1);
      if (found.length) return { uri: found[0], line: f.line };
    }
    return undefined;
  }

  async pollPids() {
    if (!this.serial || this._polling || !this.view || !this.view.visible) return;
    this._polling = true;
    try {
      const adb = env.adb();
      let r = await env.run(adb, ['-s', this.serial, 'shell', 'ps', '-A', '-o', 'PID,NAME'], { timeout: 8000 });
      if (r.code !== 0 || r.stdout.split('\n').length < 5) r = await env.run(adb, ['-s', this.serial, 'shell', 'ps'], { timeout: 8000 });
      if (r.code === 0) this.post({ type: 'pids', map: P.parsePs(r.stdout) });
    } finally {
      this._polling = false;
    }
  }

  async clear() {
    this.pending = [];
    this.ring = [];
    this.post({ type: 'clear' });
    if (this.serial) await env.run(env.adb(), ['-s', this.serial, 'logcat', '-c'], { timeout: 8000 });
  }

  restart() { this.stop(); this.sync(); }

  /** Remembers which app is "mine"; with focus the filter switches to it. */
  setApp(pkg, focus) {
    this.pkg = pkg || '';
    this.ctx.workspaceState.update('appId', this.pkg);
    this.post({ type: 'app', pkg: this.pkg, focus: !!focus });
    this.pollPids();
    this.sync();
  }

  async show() { await vscode.commands.executeCommand('jvmRunner.logcat.focus'); }

  async exportText(text) {
    const target = await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.file(path.join(env.captureDir('logs'), `logcat-${stamp()}.txt`)), filters: { 'Log files': ['txt', 'log'] } });
    if (!target) return;
    fs.writeFileSync(target.fsPath, text);
    const a = await vscode.window.showInformationMessage(`Logcat saved to ${target.fsPath}`, 'Open');
    if (a) vscode.commands.executeCommand('vscode.open', target);
  }

  /** Opens the source file of a clicked stack frame. */
  async openSource({ file, line, cls }) {
    const pkgPath = (cls || '').split('.').filter(s => /^[a-z_]/.test(s)).join('/');
    let found = pkgPath ? await vscode.workspace.findFiles(`**/${pkgPath}/${file}`, EXCLUDE, 5) : [];
    if (!found.length) found = await vscode.workspace.findFiles(`**/${file}`, EXCLUDE, 20);
    if (!found.length) { vscode.window.setStatusBarMessage(`${file} is not in this workspace`, 4000); return; }
    let target = found[0];
    if (found.length > 1) {
      const pick = await vscode.window.showQuickPick(found.map(u => ({ label: path.basename(u.fsPath), description: vscode.workspace.asRelativePath(u), u })), { placeHolder: `Several files are named ${file}` });
      if (!pick) return;
      target = pick.u;
    }
    const pos = new vscode.Position(Math.max(0, line - 1), 0);
    await vscode.window.showTextDocument(target, { selection: new vscode.Range(pos, pos), preview: true });
  }
}

module.exports = { LogcatView };
