'use strict';
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const env = require('./env');

const ident = n => '"' + String(n).replace(/"/g, '""') + '"';
const PAGE = 200;

/** Pulls an app database off the device and shows it in a table browser (uses the SDK's sqlite3 tool). */
class DatabaseInspector {
  constructor(api) {
    this.api = api;
    this.panel = null;
    this.cur = null;   // { serial, app, name, file }
  }

  async sql(query) {
    const r = await env.run(env.sqlite3(), ['-json', this.cur.file, query], { timeout: 30000 });
    if (r.notFound) throw new Error('sqlite3 was not found in the Android SDK platform-tools folder.');
    if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || 'sqlite3 failed');
    return r.stdout.trim() ? JSON.parse(r.stdout) : [];
  }

  /** Copies the database (and its -wal / -shm companions, which hold recent Room writes) from the device. */
  async pull() {
    const { serial, app, name, file } = this.cur;
    for (const ext of ['', '-wal', '-shm', '-journal']) {
      const local = file + ext;
      try { fs.rmSync(local, { force: true }); } catch { /* ignore */ }
      const has = await env.sh(serial, `run-as ${app} ls ${env.shq('databases/' + name + ext)}`);
      if (has.code !== 0 || /No such file/.test(has.stdout + has.stderr)) continue;
      await env.pullOutput(serial, `run-as ${app} cat ${env.shq('databases/' + name + ext)}`, local);
    }
    if (!fs.existsSync(file) || fs.statSync(file).size === 0) throw new Error(`Could not copy ${name} from the device.`);
  }

  async open(name) {
    const d = this.api.devices.current();
    const app = this.api.appId();
    if (!d || !app) { vscode.window.showWarningMessage('The database inspector needs a connected device and an Android configuration.'); return; }
    if (!name || typeof name !== 'string') {
      const ls = await env.sh(d.serial, `run-as ${app} ls databases`);
      const names = ls.stdout.split(/\r?\n/).map(s => s.trim()).filter(s => s && !/-(journal|wal|shm)$/.test(s) && !/No such file|not debuggable|unknown package/i.test(s));
      if (ls.code !== 0 || !names.length) {
        vscode.window.showWarningMessage(/not debuggable|unknown package/i.test(ls.stdout + ls.stderr)
          ? `${app} must be installed as a debuggable (debug) build to read its databases.`
          : `${app} has no databases on ${this.api.devices.label(d)} yet.`);
        return;
      }
      name = names.length === 1 ? names[0] : await vscode.window.showQuickPick(names, { placeHolder: `Databases of ${app}` });
      if (!name) return;
    }
    this.cur = { serial: d.serial, app, name, file: path.join(env.captureDir('databases', app), name) };
    try {
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Copying ${name} from the device…` }, () => this.pull());
    } catch (e) { vscode.window.showErrorMessage(e.message); return; }
    this.show();
  }

  show() {
    const media = vscode.Uri.joinPath(this.api.ctx.extensionUri, 'media');
    if (!this.panel) {
      this.panel = vscode.window.createWebviewPanel('jvmRunner.db', 'Database', vscode.ViewColumn.Active, { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [media] });
      this.panel.onDidDispose(() => { this.panel = null; });
      this.panel.webview.onDidReceiveMessage(m => this.onMessage(m));
      const w = this.panel.webview;
      const uri = f => w.asWebviewUri(vscode.Uri.joinPath(media, f));
      w.html = `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${w.cspSource}; script-src ${w.cspSource};">
<link rel="stylesheet" href="${uri('db.css')}"></head><body>
<div id="side"><div id="head"><b id="dbname"></b><button id="pull" title="Copy the database from the device again">Refresh from device</button></div><div id="tables"></div></div>
<div id="main">
  <div id="query"><textarea id="sql" spellcheck="false" placeholder="SQL — e.g. SELECT * FROM my_table WHERE id = 1   (Ctrl+Enter to run; works on the local copy only)"></textarea><button id="run">Run</button></div>
  <div id="info"></div><div id="grid"></div>
  <div id="pager"><button id="prev">&lsaquo; Previous</button><span id="page"></span><button id="next">Next &rsaquo;</button></div>
</div>
<script src="${uri('db.js')}"></script></body></html>`;
    } else {
      this.panel.reveal();
      this.sendTables();
    }
    this.panel.title = `DB · ${this.cur.name}`;
  }

  post(m) { if (this.panel) this.panel.webview.postMessage(m); }

  async sendTables() {
    try {
      const tables = await this.sql("select name, type from sqlite_master where type in ('table','view') and name not like 'sqlite_%' order by name");
      let counts = [];
      if (tables.length) counts = await this.sql(tables.map(t => `select ${ident(t.name)} as name, count(*) as n from ${ident(t.name)}`).join(' union all '));
      const n = Object.fromEntries(counts.map(c => [c.name, c.n]));
      this.post({ type: 'tables', db: this.cur.name, app: this.cur.app, tables: tables.map(t => ({ name: t.name, view: t.type === 'view', rows: n[t.name] })) });
    } catch (e) {
      this.post({ type: 'error', message: /not a database|encrypted/i.test(e.message) ? 'This file is not a plain SQLite database (it may be encrypted).' : e.message });
    }
  }

  async onMessage(m) {
    try {
      if (m.type === 'ready') return this.sendTables();
      if (m.type === 'pull') {
        await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Copying ${this.cur.name} from the device…` }, () => this.pull());
        return this.sendTables();
      }
      if (m.type === 'table') {
        const cols = await this.sql(`pragma table_info(${ident(m.name)})`);
        // blobs (images, templates) are shown as a size instead of being dumped into the grid
        const list = cols.map(c => `case when typeof(${ident(c.name)}) = 'blob' then '[blob ' || length(${ident(c.name)}) || ' bytes]' else ${ident(c.name)} end as ${ident(c.name)}`).join(', ');
        const rows = await this.sql(`select ${list || '*'} from ${ident(m.name)} limit ${PAGE} offset ${Number(m.offset) || 0}`);
        return this.post({ type: 'rows', title: m.name, columns: cols.map(c => ({ name: c.name, type: c.type, pk: c.pk > 0 })), rows, offset: Number(m.offset) || 0, page: PAGE, table: m.name });
      }
      if (m.type === 'sql') {
        const rows = await this.sql(m.sql);
        const columns = rows.length ? Object.keys(rows[0]).map(name => ({ name })) : [];
        return this.post({ type: 'rows', title: 'Query result', columns, rows: rows.slice(0, 2000), offset: 0, page: 0, total: rows.length });
      }
    } catch (e) {
      this.post({ type: 'error', message: e.message });
    }
    return undefined;
  }
}

module.exports = { DatabaseInspector };
