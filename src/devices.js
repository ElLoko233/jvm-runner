'use strict';
const vscode = require('vscode');
const cp = require('child_process');
const env = require('./env');
const P = require('./parse');

const PROPS = ['ro.product.manufacturer', 'ro.product.model', 'ro.build.version.release', 'ro.build.version.sdk', 'ro.boot.qemu.avd_name'];

/** Tracks connected Android devices / emulators and backs the Devices tree view. */
class DeviceManager {
  constructor(ctx) {
    this.ctx = ctx;
    this.devices = [];
    this.avds = [];
    this.info = new Map();
    this.selected = ctx.workspaceState.get('device');
    this.adbMissing = false;
    this._sig = '';
    this._tree = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._tree.event;
    this._chg = new vscode.EventEmitter();
    this.onDidChange = this._chg.event;
  }

  start() {
    this.refresh(true);
    const ms = Math.max(500, env.cfg().get('devicePollInterval') || 2000);
    this.timer = setInterval(() => this.refresh(false), ms);
  }
  dispose() { clearInterval(this.timer); }

  async refresh(full) {
    if (this._busy) return;
    this._busy = true;
    try {
      const adb = env.adb();
      const r = await env.run(adb, ['devices', '-l'], { timeout: 10000 });
      this.adbMissing = r.notFound;
      const list = r.code === 0 ? P.parseDevices(r.stdout) : [];
      for (const d of list) {
        if (d.state !== 'device' || this.info.has(d.serial)) continue;
        const p = await env.run(adb, ['-s', d.serial, 'shell', PROPS.map(k => 'getprop ' + k).join(';')], { timeout: 6000 });
        if (p.code !== 0) continue;
        const v = p.stdout.split(/\r?\n/).map(s => s.trim());
        this.info.set(d.serial, { manufacturer: v[0], model: v[1], release: v[2], sdk: v[3], avd: v[4] });
      }
      for (const s of [...this.info.keys()]) if (!list.some(d => d.serial === s)) this.info.delete(s);
      if (full) {
        const a = await env.run(env.emulator(), ['-list-avds'], { timeout: 10000 });
        this.avds = a.code === 0 ? a.stdout.split(/\r?\n/).map(s => s.trim()).filter(s => s && !/\s/.test(s)) : [];
      }
      const online = list.filter(d => d.state === 'device');
      if (this._pendingAvd) {
        const d = online.find(x => (this.info.get(x.serial) || {}).avd === this._pendingAvd);
        if (d) { this._pendingAvd = null; this._setSelected(d.serial); }
      }
      if (online.length && !online.some(d => d.serial === this.selected) && !list.some(d => d.serial === this.selected)) {
        this._setSelected(online[0].serial);
      }
      const sig = JSON.stringify([list.map(d => [d.serial, d.state, this.info.get(d.serial)]), this.avds, this.selected, this.adbMissing]);
      this.devices = list;
      if (sig !== this._sig) { this._sig = sig; this._tree.fire(); this._chg.fire(); }
    } finally {
      this._busy = false;
    }
  }

  _setSelected(serial) {
    this.selected = serial;
    this.ctx.workspaceState.update('device', serial);
  }
  select(serial) { this._setSelected(serial); this._sig = ''; this.refresh(false); }

  /** The selected device if it is online, else undefined. */
  current() { return this.devices.find(d => d.serial === this.selected && d.state === 'device'); }

  label(d) {
    const i = this.info.get(d.serial);
    if (i && i.avd) return i.avd.replace(/_/g, ' ');
    if (i && i.model) return `${P.cap(i.manufacturer || '')} ${i.model}`.trim();
    return (d.props.model || d.serial).replace(/_/g, ' ');
  }
  describe(d) {
    const i = this.info.get(d.serial);
    if (d.state !== 'device') return `${d.state} · ${d.serial}`;
    return `${i && i.release ? `Android ${i.release} (API ${i.sdk}) · ` : ''}${d.serial}`;
  }
  runningAvds() { return new Set(this.devices.map(d => (this.info.get(d.serial) || {}).avd).filter(Boolean)); }

  launchAvd(name) {
    try {
      const p = cp.spawn(env.emulator(), ['-avd', name], { detached: true, stdio: 'ignore', windowsHide: true });
      p.on('error', e => vscode.window.showErrorMessage(`Could not start emulator: ${e.message}`));
      p.unref();
      this._pendingAvd = name;
      vscode.window.setStatusBarMessage(`$(vm) Starting emulator ${name}…`, 8000);
    } catch (e) {
      vscode.window.showErrorMessage(`Could not start emulator: ${e.message}`);
    }
  }

  /** Quick pick over connected devices and launchable emulators. Returns the chosen online device, if any. */
  async pick() {
    await this.refresh(true);
    const running = this.runningAvds();
    const items = [
      ...this.devices.map(d => ({
        label: `$(${d.serial.startsWith('emulator-') ? 'vm' : 'device-mobile'}) ${this.label(d)}`,
        description: this.describe(d), picked: d.serial === this.selected, device: d,
      })),
      ...this.avds.filter(a => !running.has(a)).map(a => ({ label: `$(play) Launch emulator: ${a.replace(/_/g, ' ')}`, description: 'virtual device', avd: a })),
    ];
    if (!items.length) {
      vscode.window.showWarningMessage(this.adbMissing
        ? 'adb was not found. Set "jvmRunner.sdkPath" to your Android SDK.'
        : 'No Android devices detected. Plug one in (USB debugging on) or create an emulator.');
      return undefined;
    }
    const sel = await vscode.window.showQuickPick(items, { placeHolder: 'Select the device to deploy to' });
    if (!sel) return undefined;
    if (sel.avd) { this.launchAvd(sel.avd); return undefined; }
    if (sel.device.state !== 'device') {
      vscode.window.showWarningMessage(`${this.label(sel.device)} is ${sel.device.state}. ${sel.device.state === 'unauthorized' ? 'Accept the USB debugging prompt on the device.' : ''}`);
      return undefined;
    }
    this.select(sel.device.serial);
    return sel.device;
  }

  // ---- TreeDataProvider ----
  getChildren(el) {
    if (el && el.type === 'avds') return el.items.map(name => ({ type: 'avd', name }));
    if (el) return [];
    const out = this.devices.map(d => ({ type: 'device', d }));
    const running = this.runningAvds();
    const idle = this.avds.filter(a => !running.has(a));
    if (!out.length) out.push({ type: 'msg', text: this.adbMissing ? 'adb not found — set jvmRunner.sdkPath' : 'No devices connected' });
    if (idle.length) out.push({ type: 'avds', items: idle });
    return out;
  }

  getTreeItem(el) {
    if (el.type === 'device') {
      const d = el.d;
      const online = d.state === 'device';
      const selected = d.serial === this.selected;
      const item = new vscode.TreeItem(this.label(d));
      item.id = d.serial;
      item.description = (selected ? '● target · ' : '') + this.describe(d);
      item.tooltip = `${this.label(d)}\n${d.serial}\nstate: ${d.state}`;
      item.contextValue = online ? 'device' : 'deviceOffline';
      const icon = d.serial.startsWith('emulator-') ? 'vm' : 'device-mobile';
      item.iconPath = new vscode.ThemeIcon(online ? icon : 'warning', selected && online ? new vscode.ThemeColor('charts.green') : undefined);
      if (online) item.command = { command: 'jvmRunner.selectDevice', title: 'Select', arguments: [el] };
      return item;
    }
    if (el.type === 'avds') {
      const item = new vscode.TreeItem('Virtual devices', vscode.TreeItemCollapsibleState.Expanded);
      item.description = 'not running';
      return item;
    }
    if (el.type === 'avd') {
      const item = new vscode.TreeItem(el.name.replace(/_/g, ' '));
      item.iconPath = new vscode.ThemeIcon('vm-outline');
      item.contextValue = 'avd';
      item.tooltip = 'Click ▶ to launch this emulator';
      return item;
    }
    const item = new vscode.TreeItem(el.text);
    item.iconPath = new vscode.ThemeIcon('info');
    return item;
  }
}

module.exports = { DeviceManager };
