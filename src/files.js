'use strict';
const vscode = require('vscode');
const fs = require('fs');
const os = require('os');
const path = require('path');
const env = require('./env');
const P = require('./parse');
const { mb } = require('./apk');

/**
 * Device file explorer tree: the app's private data folder (through run-as, debuggable builds only)
 * and the shared storage of the selected device.
 */
class DeviceFiles {
  constructor(api) {
    this.api = api;
    this._chg = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._chg.event;
    api.devices.onDidChange(() => this.refresh());
  }

  refresh() { this._chg.fire(); }
  serial() { const d = this.api.devices.current(); return d && d.serial; }

  /** Device shell command for a node: app files go through run-as and are relative to the app's data folder. */
  cmd(node, command) {
    return node.app ? `run-as ${node.app} ${command} ${env.shq(node.path)}` : `${command} ${env.shq(node.path)}`;
  }

  async getChildren(node) {
    const serial = this.serial();
    if (!serial) return [{ message: 'No device connected' }];
    if (!node) {
      const app = this.api.appId();
      const roots = [];
      if (app) roots.push({ label: 'App data', description: app, app, path: '.', dir: true, root: true });
      roots.push({ label: 'Shared storage', description: '/sdcard', path: '/sdcard/', dir: true, root: true });
      return roots;
    }
    const r = await env.sh(serial, this.cmd(node, 'ls -la'), { timeout: 20000 });
    const entries = P.parseLs(r.stdout);
    if (!entries.length) {
      const err = (r.stderr || r.stdout).trim().split('\n')[0];
      if (/not debuggable|unknown package|run-as/i.test(err)) return [{ message: 'Needs a debuggable (debug) build installed on the device' }];
      return [{ message: err && !/^total/.test(err) ? err : '(empty)' }];
    }
    const base = node.path.endsWith('/') ? node.path : node.path + '/';
    return entries.map(e => ({
      label: e.name, app: node.app, path: (base === './' ? '' : base) + e.name + (e.type === 'l' ? '/' : ''),
      dir: e.type !== '-', size: e.size, date: e.date,
    }));
  }

  getTreeItem(n) {
    if (n.message) {
      const i = new vscode.TreeItem(n.message);
      i.iconPath = new vscode.ThemeIcon('info');
      return i;
    }
    const item = new vscode.TreeItem(n.label, n.dir ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
    item.description = n.root ? n.description : n.dir ? '' : mb(n.size);
    item.tooltip = n.root ? n.description : `${n.path}\n${n.dir ? '' : mb(n.size) + ' · '}${n.date || ''}`;
    item.contextValue = n.root ? 'droot' : n.dir ? 'ddir' : 'dfile';
    if (n.root) item.iconPath = new vscode.ThemeIcon(n.app ? 'package' : 'device-mobile');
    else item.resourceUri = vscode.Uri.file('/' + n.label);            // gives theme file icons
    if (!n.dir) item.command = { command: 'jvmRunner.files.open', title: 'Open', arguments: [n] };
    return item;
  }

  async pull(node, dest) {
    const serial = this.serial();
    if (!serial) return false;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (node.app) await env.pullOutput(serial, `run-as ${node.app} cat ${env.shq(node.path)}`, dest);
    else {
      const r = await env.run(env.adb(), ['-s', serial, 'pull', node.path, dest], { timeout: 300000 });
      if (r.code !== 0) { vscode.window.showErrorMessage('Pull failed: ' + (r.stderr || r.stdout).trim()); return false; }
    }
    return fs.existsSync(dest);
  }

  /** Copies the file to a temp folder and opens it (databases open in the database inspector). */
  async open(node) {
    if (/\.(db|sqlite3?)$/i.test(node.label) && node.app && /^databases\//.test(node.path)) {
      return vscode.commands.executeCommand('jvmRunner.openDatabase', node.label);
    }
    if (node.size > 50 * 1048576) {
      const ok = await vscode.window.showWarningMessage(`${node.label} is ${mb(node.size)}. Download and open it?`, 'Open');
      if (ok !== 'Open') return;
    }
    const dest = path.join(os.tmpdir(), 'jvm-runner-files', this.serial().replace(/[^\w.-]/g, '_'), node.app || 'sdcard', node.path.replace(/^\/+/, ''));
    if (await this.pull(node, dest)) await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(dest));
  }

  async save(node) {
    if (node.dir) {
      if (node.app) { vscode.window.showWarningMessage('Folders inside the app data can only be saved file by file.'); return; }
      const dir = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, openLabel: 'Save Folder Here' });
      if (!dir) return;
      const r = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Downloading ${node.label}…` },
        () => env.run(env.adb(), ['-s', this.serial(), 'pull', node.path.replace(/\/$/, ''), dir[0].fsPath], { timeout: 600000 }));
      if (r.code !== 0) vscode.window.showErrorMessage('Pull failed: ' + (r.stderr || r.stdout).trim());
      else vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(path.join(dir[0].fsPath, node.label)));
      return;
    }
    const target = await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.file(path.join(os.homedir(), 'Downloads', node.label)) });
    if (target && await this.pull(node, target.fsPath)) vscode.window.setStatusBarMessage(`$(cloud-download) Saved ${target.fsPath}`, 5000);
  }

  async upload(node) {
    const serial = this.serial();
    const picked = await vscode.window.showOpenDialog({ canSelectMany: true, openLabel: 'Upload to Device' });
    if (!serial || !picked) return;
    const base = node.path.endsWith('/') ? node.path : node.path + '/';
    for (const f of picked) {
      const name = path.basename(f.fsPath);
      let r;
      if (node.app) {
        // push to a world-readable temp spot, then let the app's own user copy it in
        const tmp = '/data/local/tmp/jvm-runner-upload';
        r = await env.run(env.adb(), ['-s', serial, 'push', f.fsPath, tmp], { timeout: 300000 });
        if (r.code === 0) r = await env.sh(serial, `cat ${tmp} | run-as ${node.app} sh -c ${env.shq('cat > ' + env.shq(base + name))}; rm -f ${tmp}`, { timeout: 120000 });
      } else {
        r = await env.run(env.adb(), ['-s', serial, 'push', f.fsPath, base + name], { timeout: 300000 });
      }
      if (r.code !== 0) { vscode.window.showErrorMessage(`Upload of ${name} failed: ${(r.stderr || r.stdout).trim()}`); return; }
    }
    this.refresh();
  }

  async remove(node) {
    const ok = await vscode.window.showWarningMessage(`Delete ${node.path} from the device? This cannot be undone.`, { modal: true }, 'Delete');
    if (ok !== 'Delete') return;
    const r = await env.sh(this.serial(), this.cmd({ app: node.app, path: node.path.replace(/\/$/, '') }, node.dir ? 'rm -r' : 'rm'));
    if (r.code !== 0 || r.stderr.trim()) vscode.window.showErrorMessage('Delete failed: ' + (r.stderr || r.stdout).trim());
    this.refresh();
  }
}

module.exports = { DeviceFiles };
