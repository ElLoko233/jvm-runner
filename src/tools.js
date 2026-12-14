'use strict';
const vscode = require('vscode');
const cp = require('child_process');
const fs = require('fs');
const path = require('path');
const env = require('./env');
const P = require('./parse');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const stamp = () => new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
const is = v => o => o === v;
const put = (ns, key) => ({ get: `settings get ${ns} ${key}`, isOn: is('1'), on: `settings put ${ns} ${key} 1`, off: `settings put ${ns} ${key} 0` });
const ANIM = v => ['window_animation_scale', 'transition_animation_scale', 'animator_duration_scale'].map(k => `settings put global ${k} ${v}`).join('; ');

const TOGGLES = [
  { label: 'Dark mode', get: 'cmd uimode night', isOn: o => /yes/i.test(o), on: 'cmd uimode night yes', off: 'cmd uimode night no' },
  { label: 'Airplane mode', get: 'settings get global airplane_mode_on', isOn: is('1'), on: 'cmd connectivity airplane-mode enable', off: 'cmd connectivity airplane-mode disable', note: 'Quick way to test offline behaviour' },
  { label: 'Wi-Fi', get: 'settings get global wifi_on', isOn: o => o !== '0', on: 'svc wifi enable', off: 'svc wifi disable', wifi: true },
  { label: 'Mobile data', get: 'settings get global mobile_data', isOn: is('1'), on: 'svc data enable', off: 'svc data disable' },
  { label: 'Animations', get: 'settings get global animator_duration_scale', isOn: o => parseFloat(o) !== 0, on: ANIM(1), off: ANIM(0), note: 'Turn off for faster UI and stable UI tests' },
  { label: 'Show taps', ...put('system', 'show_touches'), note: 'Useful when recording the screen' },
  { label: 'Show layout bounds', get: 'getprop debug.layout', isOn: is('true'), on: 'setprop debug.layout true; service call activity 1599295570', off: 'setprop debug.layout false; service call activity 1599295570' },
  { label: "Don't keep activities", ...put('global', 'always_finish_activities'), note: 'Destroys every activity when you leave it. May need the app restarted to take effect' },
  { label: 'Stay awake while charging', get: 'settings get global stay_on_while_plugged_in', isOn: o => !['0', 'null', ''].includes(o), on: 'svc power stayon true', off: 'svc power stayon false' },
];

/** Device toolbox: capture, app control, permissions, settings toggles, Wi-Fi debugging and port forwarding. */
module.exports = function createTools(api) {
  const { devices } = api;
  const warn = m => { vscode.window.showWarningMessage(m); return null; };
  const note = m => vscode.window.setStatusBarMessage(m, 6000);
  const need = el => {
    const d = (el && el.d) || devices.current();
    return d && d.state === 'device' ? d : warn('No Android device is connected.');
  };
  const needApp = () => api.appId() || warn('No Android app is selected. Pick an Android configuration first.');
  const safeName = d => devices.label(d).replace(/[^\w-]+/g, '_');

  async function screenshot(el) {
    const d = need(el);
    if (!d) return;
    const file = path.join(env.captureDir('screenshots'), `${safeName(d)}-${stamp()}.png`);
    await env.pullOutput(d.serial, 'screencap -p', file);
    if (!fs.existsSync(file) || fs.statSync(file).size < 100) return warn('Taking the screenshot failed. Is the screen showing protected content?');
    await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(file));
    note(`$(device-camera) Saved ${file}`);
  }

  let rec = null;
  async function record(el) {
    if (rec) { await env.sh(rec.serial, 'pkill -INT screenrecord'); return; }   // second click stops it
    const d = need(el);
    if (!d) return;
    const remote = '/sdcard/jvm-runner-recording.mp4';
    const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 60);
    item.text = '$(record) Recording screen — click to stop';
    item.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
    item.command = 'jvmRunner.screenRecord';
    item.show();
    const proc = cp.spawn(env.adb(), ['-s', d.serial, 'shell', 'screenrecord', '--time-limit', '180', remote], { windowsHide: true });
    rec = { serial: d.serial };
    proc.on('close', async () => {
      rec = null;
      item.dispose();
      await sleep(1000);   // let the device finish writing the file
      const file = path.join(env.captureDir('recordings'), `${safeName(d)}-${stamp()}.mp4`);
      const r = await env.run(env.adb(), ['-s', d.serial, 'pull', remote, file], { timeout: 120000 });
      await env.sh(d.serial, `rm -f ${remote}`);
      if (r.code !== 0 || !fs.existsSync(file)) { warn('Could not fetch the recording: ' + (r.stderr || r.stdout).trim()); return; }
      const a = await vscode.window.showInformationMessage(`Screen recording saved: ${file}`, 'Play', 'Show in Folder');
      if (a === 'Play') vscode.env.openExternal(vscode.Uri.file(file));
      else if (a) vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(file));
    });
    note('$(record) Recording (max 3 minutes). Click the red status bar item to stop.');
  }

  async function clearData(el) {
    const d = need(el), app = d && needApp();
    if (!app) return;
    const ok = await vscode.window.showWarningMessage(`Clear all data of ${app} on ${devices.label(d)}? Databases, preferences and files of the app are deleted.`, { modal: true }, 'Clear Data');
    if (ok !== 'Clear Data') return;
    const r = await env.sh(d.serial, `pm clear ${app}`);
    note(`$(trash) ${app}: ${(r.stdout || r.stderr).trim()}`);
  }

  async function forceStop(el) {
    const d = need(el), app = d && needApp();
    if (!app) return;
    await env.sh(d.serial, `am force-stop ${app}`);
    note(`$(debug-stop) Stopped ${app}`);
  }

  async function restart(el) {
    const d = need(el), app = d && needApp();
    if (app) await api.startApp(d, app);
  }

  async function permissions(el) {
    const d = need(el), app = d && needApp();
    if (!app) return;
    const dump = await env.sh(d.serial, `dumpsys package ${app}`, { timeout: 20000 });
    const perms = P.parsePermissions(dump.stdout);
    if (!perms.length) return warn(`${app} has no runtime permissions (or is not installed on this device).`);
    const picks = await vscode.window.showQuickPick(
      perms.map(p => ({ label: p.name.replace(/^android\.permission\./, ''), description: p.name.startsWith('android.permission.') ? '' : p.name, picked: p.granted, p })),
      { canPickMany: true, placeHolder: `Runtime permissions of ${app} — ticked = granted` });
    if (!picks) return;
    const want = new Set(picks.map(i => i.p.name));
    const problems = [];
    let changed = 0;
    for (const p of perms) {
      if (want.has(p.name) === p.granted) continue;
      const r = await env.sh(d.serial, `pm ${p.granted ? 'revoke' : 'grant'} ${app} ${p.name}`);
      if (r.code !== 0 || /Exception|Error/.test(r.stdout + r.stderr)) problems.push(p.name.split('.').pop());
      else changed++;
    }
    if (problems.length) warn(`Could not change: ${problems.join(', ')} (some permissions can only be changed by the system).`);
    note(`$(shield) ${changed} permission${changed === 1 ? '' : 's'} changed`);
  }

  async function toggles(el) {
    const d = need(el);
    if (!d) return;
    for (;;) {
      const [states, font] = await Promise.all([
        Promise.all(TOGGLES.map(t => env.sh(d.serial, t.get).then(r => t.isOn(r.stdout.trim())))),
        env.sh(d.serial, 'settings get system font_scale').then(r => r.stdout.trim()),
      ]);
      const items = TOGGLES.map((t, i) => ({ label: `${states[i] ? '$(pass-filled)' : '$(circle-large-outline)'} ${t.label}`, description: states[i] ? 'on' : 'off', detail: t.note, t, on: states[i] }));
      items.push({ label: '$(text-size) Font scale…', description: font === 'null' ? '1.0' : font, font: true });
      items.push({ label: '$(globe) App language…', description: 'per-app locale, Android 13+', lang: true });
      const pick = await vscode.window.showQuickPick(items, { placeHolder: `Device settings on ${devices.label(d)} — pick to flip, Esc to close` });
      if (!pick) return;
      if (pick.t) {
        if (pick.t.wifi && pick.on && d.serial.includes(':')) {
          const ok = await vscode.window.showWarningMessage('This device is connected over Wi-Fi. Turning Wi-Fi off disconnects it.', { modal: true }, 'Turn Off');
          if (ok !== 'Turn Off') continue;
        }
        await env.sh(d.serial, pick.on ? pick.t.off : pick.t.on);
        await sleep(400);
      } else if (pick.font) {
        const s = await vscode.window.showQuickPick(['0.85', '1.0', '1.15', '1.3', '1.5', '2.0'], { placeHolder: 'Font scale (1.0 is the default)' });
        if (s) await env.sh(d.serial, `settings put system font_scale ${s}`);
      } else if (pick.lang) {
        const app = needApp();
        if (!app) continue;
        const tag = await vscode.window.showInputBox({ prompt: `Language for ${app}, e.g. en, fr, mg, am, pt-BR. Leave empty to follow the system language.` });
        if (tag === undefined) continue;
        const r = await env.sh(d.serial, `cmd locale set-app-locales ${app} --locales ${env.shq(tag.trim())}`);
        if (r.code !== 0 || /Exception|Unknown/.test(r.stdout + r.stderr)) warn('Setting the app language failed (needs Android 13 or newer).');
      }
    }
  }

  async function wifi(el) {
    const cur = (el && el.d) || devices.current();
    const items = [];
    if (cur && cur.state === 'device' && !cur.serial.includes(':')) items.push({ label: `$(broadcast) Switch ${devices.label(cur)} to Wi-Fi`, detail: 'Phone and PC must be on the same network. After this you can unplug the cable.', mode: 'usb' });
    items.push({ label: '$(key) Pair with pairing code', detail: 'Phone: Developer options → Wireless debugging → Pair device with pairing code', mode: 'pair' });
    items.push({ label: '$(plug) Connect to IP address', detail: 'For a device that is already paired or listening', mode: 'connect' });
    const pick = await vscode.window.showQuickPick(items, { placeHolder: 'Wireless debugging' });
    if (!pick) return;
    const adb = env.adb();
    const report = r => {
      const out = (r.stdout + r.stderr).trim();
      if (/connected to|Successfully paired/i.test(out)) vscode.window.showInformationMessage(out); else warn(out || 'adb did not answer.');
      devices.refresh(false);
      return /connected to|Successfully paired/i.test(out);
    };
    if (pick.mode === 'usb') {
      const ip = ((await env.sh(cur.serial, 'ip -f inet addr show wlan0')).stdout.match(/inet (\d+\.\d+\.\d+\.\d+)/) || [])[1];
      if (!ip) return warn('The phone is not on Wi-Fi, so it has no address to connect to.');
      await env.run(adb, ['-s', cur.serial, 'tcpip', '5555']);
      await sleep(2500);
      if (report(await env.run(adb, ['connect', `${ip}:5555`], { timeout: 20000 }))) devices.select(`${ip}:5555`);
      return;
    }
    if (pick.mode === 'pair') {
      const addr = await vscode.window.showInputBox({ prompt: 'IP address and port shown under "Pair device with pairing code"', placeHolder: '192.168.1.20:37123' });
      if (!addr) return;
      const code = await vscode.window.showInputBox({ prompt: 'Six digit pairing code', placeHolder: '123456' });
      if (!code) return;
      if (!report(await env.run(adb, ['pair', addr.trim(), code.trim()], { timeout: 30000 }))) return;
    }
    const addr = await vscode.window.showInputBox({ prompt: 'IP address and port shown on the Wireless debugging screen (not the pairing port)', placeHolder: '192.168.1.20:41235' });
    if (addr) report(await env.run(adb, ['connect', addr.trim()], { timeout: 20000 }));
  }

  const presetPorts = () => [...new Set([...(env.cfg().get('reversePorts') || []), ...(api.state('ports') || [])].map(String))];

  async function ports(el) {
    const d = need(el);
    if (!d) return;
    const adb = env.adb();
    const list = await env.run(adb, ['-s', d.serial, 'reverse', '--list']);
    const active = new Set([...list.stdout.matchAll(/tcp:(\d+)\s+tcp:\d+/g)].map(m => m[1]));
    const all = [...new Set([...presetPorts(), ...active])].sort((a, b) => a - b);
    const items = all.map(p => ({ label: `localhost:${p}`, description: `the phone reaches port ${p} on this PC`, picked: active.has(p), port: p }));
    items.push({ label: '$(add) Other port…', custom: true });
    const picks = await vscode.window.showQuickPick(items, { canPickMany: true, placeHolder: `Ports on ${devices.label(d)} that reach servers on this PC — ticked = forwarded` });
    if (!picks) return;
    const want = new Set(picks.filter(i => i.port).map(i => i.port));
    if (picks.some(i => i.custom)) {
      const p = await vscode.window.showInputBox({ prompt: 'Port of the server running on this PC', validateInput: v => (/^\d{2,5}$/.test(v.trim()) ? null : 'Enter a port number') });
      if (p) { want.add(p.trim()); await api.state('ports', [...new Set([...(api.state('ports') || []), p.trim()])]); }
    }
    for (const p of want) if (!active.has(p)) await env.run(adb, ['-s', d.serial, 'reverse', `tcp:${p}`, `tcp:${p}`]);
    for (const p of active) if (!want.has(p)) await env.run(adb, ['-s', d.serial, 'reverse', '--remove', `tcp:${p}`]);
    note(want.size ? `$(plug) Forwarding ${[...want].join(', ')} — use http://localhost:<port> in the app` : '$(plug) No ports forwarded');
  }

  /** Ports from the "reverseOnRun" setting are forwarded automatically before every launch. */
  async function forwardOnRun(serial) {
    for (const p of env.cfg().get('reverseOnRun') || []) await env.run(env.adb(), ['-s', serial, 'reverse', `tcp:${p}`, `tcp:${p}`]);
  }

  async function launchOptions() {
    const p = api.project(), c = p && api.config(p);
    if (!c || c.kind !== 'android') return warn('Launch options apply to Android configurations.');
    const key = 'launch:' + p.root;
    const cur = api.state(key) || {};
    const pick = await vscode.window.showQuickPick([
      { label: '$(home) Default launcher activity', description: !cur.activity && !cur.uri ? 'current' : '', mode: 'default' },
      { label: '$(symbol-class) Specific activity…', description: cur.activity || '', detail: 'Start straight on one screen. The activity must be exported.', mode: 'activity' },
      { label: '$(link) Deep link…', description: cur.uri || '', detail: 'Open the app through a URL', mode: 'uri' },
      { label: '$(list-flat) Intent extras…', description: cur.extras || 'none', detail: 'Extra "am start" arguments, e.g. --es user demo --ez offline true', mode: 'extras' },
    ], { placeHolder: 'How Run launches the app' });
    if (!pick) return;
    const next = Object.assign({}, cur);
    if (pick.mode === 'default') { delete next.activity; delete next.uri; }
    else if (pick.mode === 'activity') {
      let xml = '';
      try { xml = fs.readFileSync(path.join(c.moduleDir, 'src', 'main', 'AndroidManifest.xml'), 'utf8'); } catch { /* none */ }
      const acts = P.manifestActivities(xml);
      if (!acts.length) return warn('No activities found in src/main/AndroidManifest.xml.');
      acts.sort((x, y) => Number(y.exported) - Number(x.exported));
      const a = await vscode.window.showQuickPick(
        acts.map(x => ({ label: (x.exported ? '$(pass) ' : '$(lock) ') + x.name, description: x.exported ? 'can be launched' : 'not exported — Android refuses to start it from outside the app', x })),
        { placeHolder: 'Activity to start (only exported activities can be launched directly)', matchOnDescription: true });
      if (!a) return;
      if (!a.x.exported) {
        const ok = await vscode.window.showWarningMessage(
          `${a.x.name} is not exported, so Android will refuse to start it and Run will open the normal launcher instead. To launch it directly it needs android:exported="true" in the manifest.`,
          { modal: true }, 'Use It Anyway');
        if (ok !== 'Use It Anyway') return;
      }
      next.activity = a.x.name; delete next.uri;
    } else if (pick.mode === 'uri') {
      const u = await vscode.window.showInputBox({ prompt: 'Deep link URL', value: cur.uri || '', placeHolder: 'myapp://voucher/123' });
      if (!u) return;
      next.uri = u.trim(); delete next.activity;
    } else {
      const x = await vscode.window.showInputBox({ prompt: 'Extra "am start" arguments (empty to clear)', value: cur.extras || '', placeHolder: '--es key value --ez flag true --ei count 3' });
      if (x === undefined) return;
      if (x.trim()) next.extras = x.trim(); else delete next.extras;
    }
    await api.state(key, next);
    api.refreshUi();
  }

  async function actions(el) {
    const d = need(el);
    if (!d) return;
    const list = [
      ['$(device-camera) Take screenshot', screenshot], [`$(record) ${rec ? 'Stop screen recording' : 'Record screen'}`, record],
      ['$(debug-restart) Restart app', restart], ['$(debug-stop) Force-stop app', forceStop], ['$(trash) Clear app data', clearData],
      ['$(shield) App permissions…', permissions], ['$(settings) Device settings (dark mode, airplane, animations…)', toggles],
      ['$(plug) Port forwarding to this PC…', ports], ['$(broadcast) Wireless debugging…', wifi],
      ['$(database) Open app database', () => vscode.commands.executeCommand('jvmRunner.openDatabase')],
      ['$(close) Uninstall app', () => vscode.commands.executeCommand('jvmRunner.uninstallApp')],
    ];
    const pick = await vscode.window.showQuickPick(list.map(([label, fn]) => ({ label, fn })), { placeHolder: `Actions for ${devices.label(d)}` });
    if (pick) await pick.fn({ d });
  }

  return { screenshot, record, clearData, forceStop, restart, permissions, toggles, wifi, ports, forwardOnRun, launchOptions, actions };
};
