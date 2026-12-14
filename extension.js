'use strict';
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const net = require('net');
const env = require('./src/env');
const P = require('./src/parse');
const projects = require('./src/projects');
const runner = require('./src/runner');
const { DeviceManager } = require('./src/devices');
const { LogcatView } = require('./src/logcat');
const { DeviceFiles } = require('./src/files');
const { DatabaseInspector } = require('./src/db');
const createTools = require('./src/tools');
const createTests = require('./src/tests');
const apk = require('./src/apk');

/** @type {vscode.ExtensionContext} */
let ctx;
let all = [];            // discovered projects
let devices, logcat, tools, files, db, tests;
let bar = {};
const treeChanged = new vscode.EventEmitter();
const state = (key, value) => (value === undefined ? ctx.workspaceState.get(key) : ctx.workspaceState.update(key, value));

// ---------- current selection ----------
function project() {
  const root = state('project');
  return all.find(p => p.root === root) || all[0];
}
function configs(p = project()) {
  return p ? projects.configsFor(p, state('custom:' + p.root) || []) : [];
}
function config(p = project()) {
  const list = configs(p);
  if (!list.length) return undefined;
  const id = state('config:' + p.root);
  return list.find(c => c.id === id)
    || list.find(c => c.kind === 'android' && /debug$/i.test(c.variant))
    || list.find(c => c.kind !== 'gradle' || c.runTasks.length)
    || list[0];
}
function requireProject() {
  const p = project();
  if (!p) vscode.window.showWarningMessage('JVM Runner: no Gradle, Maven or Java/Kotlin project found in this workspace.');
  return p;
}

/** Backend settings baked into the selected variant: [{ name, value, host }] */
function backend(c) {
  if (!c || !c.fields) return [];
  return Object.entries(c.fields).filter(([k]) => /URL|HOST|ENDPOINT|SERVER|BASE|ENV/i.test(k))
    .map(([name, value]) => ({ name, value, host: (/^\w+:\/\/([^/]+)/.exec(value) || [])[1] || value }));
}
const describeBuild = () => {
  const p = project(), c = p && config(p);
  return c ? [c.label, ...backend(c).map(b => `${b.name}=${b.value || '(empty)'}`)].join('  ·  ') : '';
};

// ---------- UI refresh ----------
function refreshUi() {
  const p = project();
  const c = p && config(p);
  vscode.commands.executeCommand('setContext', 'jvmRunner.active', !!p);
  vscode.commands.executeCommand('setContext', 'jvmRunner.kind', c ? c.kind : '');
  const show = (item, visible) => (visible ? item.show() : item.hide());
  bar.project.text = `$(folder) ${p ? p.name : ''}`;
  show(bar.project, all.length > 1);
  const be = backend(c);
  const host = be.length ? be[0].host : '';
  bar.config.text = `$(gear) ${c ? c.label : 'No configuration'}${be.length ? `  $(globe) ${host || 'no backend URL'}` : ''}`;
  const tip = new vscode.MarkdownString(`**${c ? c.label : 'No configuration'}** — click to change`);
  for (const b of be) tip.appendMarkdown(`\n\n\`${b.name}\`  \n${b.value || '_empty for this variant_'}`);
  if (c && c.kind === 'android' && /release$/i.test(c.variant)) tip.appendMarkdown('\n\n$(warning) Release build type');
  tip.supportThemeIcons = true;
  bar.config.tooltip = tip;
  bar.config.backgroundColor = be.length && !host ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
  if (logcat) logcat.sync();
  const filesKey = `${devices.selected}|${c && c.kind === 'android' ? c.appId : ''}`;
  if (files && filesKey !== refreshUi.filesKey) { refreshUi.filesKey = filesKey; files.refresh(); }
  show(bar.config, !!p);
  const d = devices.current();
  bar.device.text = `$(device-mobile) ${d ? devices.label(d) : 'No device'}`;
  bar.device.backgroundColor = d ? undefined : new vscode.ThemeColor('statusBarItem.warningBackground');
  show(bar.device, !!c && c.kind === 'android');
  show(bar.run, !!p);
  show(bar.build, !!p);
  show(bar.logcat, (!!c && c.kind === 'android') || devices.devices.length > 0);
  show(bar.debug, !!p);
  show(bar.stop, runner.isRunning());
  treeChanged.fire();
}

async function rescan() {
  all = await projects.discoverProjects();
  env.setHintRoots(all.map(p => p.root));
  const c = project() && config();
  if (c && c.kind === 'android' && c.appId && !logcat.pkg) logcat.setApp(c.appId, false);
  refreshUi();
}

// ---------- pickers ----------
async function selectProject() {
  if (!all.length) await rescan();
  if (!requireProject()) return;
  const pick = await vscode.window.showQuickPick(
    all.map(p => ({ label: p.name, description: p.type, detail: p.root, p })), { placeHolder: 'Select the project to build and run' });
  if (pick) { await state('project', pick.p.root); refreshUi(); }
}

async function selectConfig() {
  const p = requireProject();
  if (!p) return;
  const cur = config(p);
  const items = configs(p).map(c => ({ label: (cur && c.id === cur.id ? '$(check) ' : '') + c.label, description: c.detail, c }));
  if (p.type !== 'plain') items.push({ label: p.type === 'gradle' ? '$(add) Custom Gradle task…' : '$(add) Custom Maven goals…', custom: true });
  const pick = await vscode.window.showQuickPick(items, { placeHolder: 'Run configuration / build variant', matchOnDescription: true });
  if (!pick) return;
  if (pick.custom) {
    const t = await vscode.window.showInputBox({ prompt: p.type === 'gradle' ? 'Gradle task(s), e.g. :app:test or :server:run --args="x"' : 'Maven goals, e.g. clean verify' });
    if (!t || !t.trim()) return;
    const list = state('custom:' + p.root) || [];
    if (!list.includes(t.trim())) await state('custom:' + p.root, [...list, t.trim()]);
    await state('config:' + p.root, 'custom|' + t.trim());
  } else {
    await state('config:' + p.root, pick.c.id);
    if (pick.c.kind === 'android' && pick.c.appId) logcat.setApp(pick.c.appId, false);
  }
  refreshUi();
}

async function mainClass(p, forcePick) {
  const mains = projects.findMainClasses(p.root);
  if (!mains.length) { vscode.window.showErrorMessage('No main method found (public static void main / fun main).'); return undefined; }
  const active = vscode.window.activeTextEditor && vscode.window.activeTextEditor.document.uri.fsPath;
  if (!forcePick) {
    const inEditor = mains.filter(m => m.file === active);
    if (inEditor.length === 1) return inEditor[0].fqn;       // "run the file I am looking at"
    const saved = state('main:' + p.root);
    if (saved && mains.some(m => m.fqn === saved)) return saved;
    if (mains.length === 1) return mains[0].fqn;
  }
  const pick = await vscode.window.showQuickPick(
    mains.map(m => ({ label: m.fqn, description: path.relative(p.root, m.file) })), { placeHolder: 'Select the main class to run' });
  if (!pick) return undefined;
  await state('main:' + p.root, pick.label);
  refreshUi();
  return pick.label;
}

// ---------- build / run ----------
async function stopAndWait() {
  if (!runner.stop()) return;
  for (let i = 0; i < 50 && runner.isRunning(); i++) await new Promise(r => setTimeout(r, 100));
}

const isAndroidProject = p => projects.gradleModules(p.root).some(m => m.kind.startsWith('android'));
const gradle = (p, label, tasks, extraEnv) =>
  runner.exec(label, projects.gradleExe(p.root), [...tasks, ...(env.cfg().get('gradleArgs') || [])], { cwd: p.root, env: env.buildEnv(extraEnv, isAndroidProject(p)) });
const maven = (p, label, goals, extraEnv) =>
  runner.exec(label, projects.mavenExe(p.root), [...(env.cfg().get('mavenArgs') || []), ...goals], { cwd: p.root, env: env.buildEnv(extraEnv) });

/** Compiles a build-tool-less project with kotlinc / javac. Returns the runtime classpath, or null on failure. */
async function compilePlain(p) {
  const files = projects.sourceFiles(p.root);
  const kt = files.filter(f => f.endsWith('.kt'));
  const java = files.filter(f => f.endsWith('.java'));
  if (!files.length) { vscode.window.showErrorMessage('No .java or .kt sources found.'); return null; }
  const out = path.join(p.root, 'out', 'jvm-runner');
  const classes = path.join(out, 'classes');
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(classes, { recursive: true });
  const fwd = f => f.replace(/\\/g, '/');
  const argFile = (name, list) => {
    const f = path.join(out, name);
    fs.writeFileSync(f, list.map(s => `"${fwd(s)}"`).join('\n'));
    return '@' + fwd(f);
  };
  const libs = ['lib', 'libs'].flatMap(d => {
    try { return fs.readdirSync(path.join(p.root, d)).filter(n => n.endsWith('.jar')).map(n => path.join(p.root, d, n)); } catch { return []; }
  });
  const cp = [classes, ...libs];
  const opts = { cwd: p.root, env: env.buildEnv() };
  if (kt.length) {
    const jar = path.join(out, 'kotlin.jar');
    const args = [argFile('kotlin.args', [...kt, ...java]), '-include-runtime', '-d', jar];
    if (libs.length) args.push('-cp', libs.join(path.delimiter));
    const code = await runner.exec('kotlinc', 'kotlinc', args, opts);
    if (code !== 0) {
      if (code !== undefined) vscode.window.showErrorMessage('Kotlin compilation failed. Without a build tool this needs "kotlinc" on your PATH.');
      return null;
    }
    cp.push(jar);
  }
  if (java.length) {
    const code = await runner.exec('javac', env.jdkTool('javac'), ['-encoding', 'UTF-8', '-d', classes, '-cp', cp.join(path.delimiter), argFile('java.args', java)], opts);
    if (code !== 0) return null;
  }
  return cp;
}

function failed(what, code, extra = []) {
  if (code === undefined) return; // terminated by the user
  const out = runner.lastOutput();
  let why = 'See the terminal and the Problems panel.';
  if (/INSTALL_FAILED_UPDATE_INCOMPATIBLE|signatures do not match/.test(out)) why = 'The app on the device was signed with a different key. Uninstall it first.';
  else if (/INSTALL_FAILED_VERSION_DOWNGRADE/.test(out)) why = 'The device has a newer version of the app. Uninstall it first.';
  else if (/INSTALL_FAILED_INSUFFICIENT_STORAGE/.test(out)) why = 'The device is out of storage space.';
  else if (/INSTALL_FAILED_USER_RESTRICTED|INSTALL_CANCELED_BY_USER/.test(out)) why = 'The install was blocked on the phone. Accept the install prompt (or enable "Install via USB").';
  else if (/No connected devices|device offline|device unauthorized/i.test(out)) why = 'The device went away during the install.';
  vscode.window.showErrorMessage(`${what} failed (exit code ${code}). ${why}`, 'Show Problems', ...extra)
    .then(a => {
      if (a === 'Show Problems') vscode.commands.executeCommand('workbench.actions.view.problems');
      else if (a === 'Uninstall app & retry') uninstallApp().then(ok => ok && run());
    });
}

async function build() {
  const p = requireProject();
  if (!p) return false;
  const c = config(p);
  await vscode.workspace.saveAll(false);
  await stopAndWait();
  let code;
  if (c.kind === 'plain') code = (await compilePlain(p)) ? 0 : 1;
  else if (c.kind === 'maven') code = await maven(p, `Build · ${p.name}`, c.buildGoals);
  else code = await gradle(p, `Build · ${c.label}`, c.buildTasks);
  if (code === 0) {
    const size = c.kind === 'android' ? apk.sizeNote(c, state) : '';
    vscode.window.setStatusBarMessage(`$(check) Build successful${size ? ' · ' + size : ''}`, 8000);
  }
  else if (c.kind !== 'plain') failed('Build', code);
  return code === 0;
}

async function run() {
  const p = requireProject();
  if (!p) return;
  const c = config(p);
  await vscode.workspace.saveAll(false);
  await stopAndWait();

  if (c.kind === 'android') return runAndroid(p, c);
  if (c.kind === 'gradle') {
    if (!c.runTasks.length) {
      if (await build()) vscode.window.showInformationMessage(`"${c.label}" is a library, so there is nothing to launch. Pick a runnable configuration to run an app.`, 'Select Configuration')
        .then(a => a && selectConfig());
      return;
    }
    const code = await gradle(p, `Run · ${c.label}`, c.runTasks);
    if (code) failed('Run', code);
    return;
  }
  if (c.kind === 'maven') {
    const goals = [...c.runGoals];
    if (c.needsMain) {
      const main = await mainClass(p);
      if (!main) return;
      goals.push('-Dexec.mainClass=' + main);
    }
    const code = await maven(p, `Run · ${c.label}`, goals);
    if (code) failed('Run', code);
    return;
  }
  const main = await mainClass(p);
  if (!main) return;
  const cp = await compilePlain(p);
  if (!cp) return;
  await runner.exec(`Run · ${main}`, env.jdkTool('java'), ['-cp', cp.join(path.delimiter), main], { cwd: p.root, env: env.buildEnv(), focus: true });
}

/** Switches to the project that contains the file in the active editor (for the editor run button). */
async function useEditorProject() {
  const ed = vscode.window.activeTextEditor;
  if (!ed) return;
  const f = ed.document.uri.fsPath;
  const owner = all.filter(p => f.startsWith(p.root + path.sep)).sort((a, b) => b.root.length - a.root.length)[0];
  if (owner && owner !== project()) { await state('project', owner.root); refreshUi(); }
}

/** A device to deploy to: the selected phone, another connected one, or an emulator started on demand. */
async function ensureDevice() {
  await devices.refresh(true);
  let d = devices.current();
  if (d) return d;
  const online = devices.devices.filter(x => x.state === 'device');
  if (online.length === 1) { devices.select(online[0].serial); return online[0]; }
  if (online.length > 1) return devices.pick();
  const blocked = devices.devices.find(x => x.state === 'unauthorized');
  if (blocked) {
    vscode.window.showWarningMessage(`${devices.label(blocked)} is connected but not authorised. Accept the "Allow USB debugging" prompt on the phone, then run again.`);
    return undefined;
  }
  if (!devices.avds.length) {
    vscode.window.showWarningMessage(devices.adbMissing
      ? 'adb was not found. Set "jvmRunner.sdkPath" to your Android SDK.'
      : 'No phone is connected and no emulator exists. Plug in a phone with USB debugging on, or create a virtual device in Android Studio (Device Manager).');
    return undefined;
  }
  let avd = devices.avds[0];
  if (devices.avds.length > 1) {
    const pick = await vscode.window.showQuickPick(devices.avds.map(a => ({ label: a.replace(/_/g, ' '), a })), { placeHolder: 'No phone connected — pick an emulator to start' });
    if (!pick) return undefined;
    avd = pick.a;
  }
  return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `No phone connected. Starting emulator ${avd.replace(/_/g, ' ')}…`, cancellable: true }, async (_, token) => {
    devices.launchAvd(avd);
    const t0 = Date.now();
    while (!token.isCancellationRequested && Date.now() - t0 < 5 * 60000) {
      await sleep(2000);
      await devices.refresh(false);
      const e = devices.devices.find(x => x.state === 'device' && (devices.info.get(x.serial) || {}).avd === avd);
      if (!e) continue;
      const r = await env.run(env.adb(), ['-s', e.serial, 'shell', 'getprop', 'sys.boot_completed']);
      if (r.stdout.trim() === '1') { devices.select(e.serial); return e; }
    }
    if (!token.isCancellationRequested) vscode.window.showErrorMessage(`Emulator ${avd} did not finish booting in time.`);
    return undefined;
  });
}

/** (Re)starts the app on a device, honouring the launch options (activity, deep link, extras). */
async function startApp(d, appId, dbg = false) {
  const p = project(), c = p && config(p);
  const opt = (p && state('launch:' + p.root)) || {};
  const sh = cmd => env.sh(d.serial, cmd);
  const flags = (dbg ? ' -D' : '') + (opt.extras ? ' ' + opt.extras : '');
  await sh(`am force-stop ${appId}`);
  let start;
  if (opt.uri) {
    start = await sh(`am start${flags} -a android.intent.action.VIEW -d ${env.shq(opt.uri)} -p ${appId}`);
  } else if (opt.activity) {
    const ns = (c && c.namespace) || appId;
    const cls = opt.activity.startsWith('.') ? ns + opt.activity : opt.activity.includes('.') ? opt.activity : ns + '.' + opt.activity;
    start = await sh(`am start${flags} -n ${env.shq(appId + '/' + cls)}`);
  } else {
    const res = await sh(`cmd package resolve-activity --brief -c android.intent.category.LAUNCHER ${appId}`);
    const comp = res.stdout.trim().split(/\r?\n/).pop().trim();
    start = comp.includes('/') && !/\s/.test(comp)
      ? await sh(`am start${flags} -n ${env.shq(comp)} -a android.intent.action.MAIN -c android.intent.category.LAUNCHER`)
      : await sh(`monkey -p ${appId} -c android.intent.category.LAUNCHER 1`);
  }
  let out = (start.stdout + start.stderr).trim();
  const bad = o => /Error|Exception|No activities found|does not exist|unable to resolve/i.test(o);
  if ((opt.activity || opt.uri) && (start.code !== 0 || bad(out))) {
    const what = opt.activity || opt.uri;
    const why = /Permission Denial|not exported/i.test(out) ? 'it is not exported, so Android refuses to start it from outside the app' : 'Android could not start it';
    start = await sh(`monkey -p ${appId} -c android.intent.category.LAUNCHER 1`);
    out = (start.stdout + start.stderr).trim();
    vscode.window.showWarningMessage(`Could not open ${what} directly: ${why}. Opened the normal launcher instead.`, 'Reset Launch Options', 'Change…').then(a => {
      if (a === 'Reset Launch Options') { state('launch:' + p.root, Object.assign({}, opt, { activity: undefined, uri: undefined })); refreshUi(); }
      else if (a) vscode.commands.executeCommand('jvmRunner.launchOptions');
    });
    if (dbg) vscode.window.showWarningMessage('The fallback launch does not wait for the debugger, so breakpoints during startup may be missed.');
  }
  if (start.code !== 0 || bad(out)) {
    const hint = /Permission Denial|not exported/i.test(out) ? ' That activity is not exported, so it cannot be started directly.' : '';
    vscode.window.showErrorMessage(`Launching ${appId} failed: ${out.split('\n').filter(l => /Error|Exception|Denial/i.test(l))[0] || out.split('\n').pop()}${hint}`);
    return false;
  }
  return true;
}

async function onCrash(report) {
  const loc = await logcat.locate(report.frames);
  const a = await vscode.window.showErrorMessage(`App crashed: ${report.summary.slice(0, 180)}`, ...(loc ? ['Go to Code'] : []), 'Open Report', 'Show Logcat');
  if (a === 'Go to Code') {
    const pos = new vscode.Position(Math.max(0, loc.line - 1), 0);
    await vscode.window.showTextDocument(loc.uri, { selection: new vscode.Range(pos, pos) });
  } else if (a === 'Open Report') await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(report.file));
  else if (a === 'Show Logcat') await logcat.show();
}

async function crashReports() {
  const dir = env.captureDir('crashes');
  const list = fs.readdirSync(dir).filter(f => f.endsWith('.txt')).map(f => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs })).sort((a, b) => b.t - a.t);
  if (!list.length) { vscode.window.showInformationMessage('No crashes have been caught yet. Reports are saved automatically when your app crashes on the selected device.'); return; }
  const pick = await vscode.window.showQuickPick(list.map(x => {
    let first = '';
    try { first = (/===== Stack trace =====\n(?:.*\n){0,3}?([\w.$]+(?:Exception|Error)[^\n]*)/.exec(fs.readFileSync(path.join(dir, x.f), 'utf8')) || [])[1] || ''; } catch { /* unreadable */ }
    return { label: new Date(x.t).toLocaleString(), description: x.f.replace(/-\d{4}-.*$/, ''), detail: first, file: path.join(dir, x.f) };
  }), { placeHolder: 'Crash reports, newest first', matchOnDetail: true });
  if (pick) await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(pick.file));
}

function projectFor(file) {
  return all.filter(p => file.startsWith(p.root + path.sep)).sort((a, b) => b.root.length - a.root.length)[0];
}

/** Attaches the debugger as soon as `port` is listening, unless the run (`done`) ends first. */
async function attachWhenListening(p, name, host, port, done) {
  let ended = false;
  done.then(() => { ended = true; });
  while (!ended && !(await portListening(port))) await sleep(300);
  if (!ended) await attach(p, name, host, port);
}

async function runAndroid(p, c, dbg = false) {
  const d = await ensureDevice();
  if (!d) return;
  const code = await gradle(p, `Install · ${c.label} → ${devices.label(d)}`, c.installTasks, { ANDROID_SERIAL: d.serial });
  if (code !== 0) return failed('Install', code, ['Uninstall app & retry']);

  const meta = P.findApkMetadata(c.moduleDir, c.variant);
  const appId = (meta && meta.applicationId) || c.appId;
  if (!appId) { vscode.window.showWarningMessage('Installed, but could not work out the application id to launch.'); return; }

  const size = apk.sizeNote(c, state);
  if (env.cfg().get('logcat.clearOnRun')) await logcat.clear();
  await tools.forwardOnRun(d.serial);
  if (await startApp(d, appId, dbg)) vscode.window.setStatusBarMessage(`$(check) ${appId} launched on ${devices.label(d)}${size ? ' · ' + size : ''}`, 8000);
  logcat.setApp(appId, true);
  if (env.cfg().get('logcat.showOnRun')) await logcat.show();
  if (dbg) await attachAndroid(p, d, appId);
}

// ---------- debugging ----------
const sleep = ms => new Promise(r => setTimeout(r, ms));
const jdwpAgent = port => `-agentlib:jdwp=transport=dt_socket,server=y,suspend=y,address=127.0.0.1:${port}`;
const forwards = [];

function bindFails(port, host) {
  return new Promise(res => {
    const s = net.createServer();
    s.once('error', e => res(e.code === 'EADDRINUSE'));
    s.once('listening', () => s.close(() => res(false)));
    s.listen(port, host);
  });
}
/** True when something is already listening on the port (checked without connecting, so the JVM is not disturbed). */
async function portListening(port) { return (await bindFails(port, '127.0.0.1')) || (await bindFails(port, '::1')); }
function freePort() {
  return new Promise((res, rej) => {
    const s = net.createServer();
    s.once('error', rej);
    s.listen(0, '127.0.0.1', () => { const port = s.address().port; s.close(() => res(port)); });
  });
}

async function debugEngine() {
  const has = id => !!vscode.extensions.getExtension(id);
  const java = has('vscjava.vscode-java-debug'), kotlin = has('jetbrains.kotlin-server');
  const want = env.cfg().get('debugger') || 'auto';
  const ed = vscode.window.activeTextEditor;
  const inKotlin = !!ed && /\.kts?$/.test(ed.document.fileName);
  if (want === 'java' && java) return 'java';
  if (want === 'intellij_jvm' && kotlin) return 'intellij_jvm';
  if (kotlin && (inKotlin || !java)) return 'intellij_jvm';
  if (java) return 'java';
  const a = await vscode.window.showErrorMessage('Debugging needs the "Debugger for Java" extension.', 'Install');
  if (a === 'Install') {
    await vscode.commands.executeCommand('workbench.extensions.installExtension', 'vscjava.vscode-java-debug');
    return 'java';
  }
  return undefined;
}

async function attach(p, name, host, port) {
  const type = await debugEngine();
  if (!type) return false;
  const conf = { type, request: 'attach', name, hostName: host, port, timeout: 30000 };
  if (type === 'java') conf.sourcePaths = projects.sourceRoots(p.root);
  const ok = await vscode.debug.startDebugging(vscode.workspace.getWorkspaceFolder(vscode.Uri.file(p.root)), conf);
  if (!ok) vscode.window.showErrorMessage(`Could not attach the debugger to ${host}:${port}.`);
  return ok;
}

/** Starts a JVM that waits for a debugger on `port`, then attaches once it is listening. */
async function launchAndAttach(p, name, host, port, start) {
  if (await portListening(port)) throw new Error(`Port ${port} is already in use. Is another debug session still running?`);
  let ended = false;
  const done = start().then(code => { ended = true; return code; });
  const msg = vscode.window.setStatusBarMessage(`$(sync~spin) Building. The debugger attaches on port ${port} when the JVM starts…`);
  try {
    const t0 = Date.now();
    while (!ended && !(await portListening(port))) {
      if (Date.now() - t0 > 15 * 60000) return;
      await sleep(300);
    }
  } finally { msg.dispose(); }
  if (ended) { const code = await done; if (code) failed('Debug run', code); return; }
  await attach(p, name, host, port);
}

async function attachAndroid(p, d, appId) {
  const adb = env.adb();
  let pid = '';
  for (let i = 0; i < 40 && !pid; i++) {
    pid = (await env.run(adb, ['-s', d.serial, 'shell', 'pidof', appId])).stdout.trim().split(/\s+/)[0] || '';
    if (!pid) await sleep(250);
  }
  if (!pid) throw new Error(`${appId} is not running on ${devices.label(d)}.`);
  let debuggable = false;
  for (let i = 0; i < 8 && !debuggable; i++) {   // `adb jdwp` streams forever, so it is cut off by the timeout
    const r = await env.run(adb, ['-s', d.serial, 'jdwp'], { timeout: 1200 });
    debuggable = r.stdout.split(/\s+/).includes(pid);
  }
  if (!debuggable) throw new Error(`${appId} (pid ${pid}) is not accepting a debugger. Use a debuggable (debug) build variant, and close Android Studio if it is attached to this device.`);
  const fwd = await env.run(adb, ['-s', d.serial, 'forward', 'tcp:0', 'jdwp:' + pid]);
  const port = parseInt(fwd.stdout.trim(), 10);
  if (!port) throw new Error('adb forward failed: ' + (fwd.stderr || fwd.stdout).trim());
  forwards.push({ serial: d.serial, port });
  await attach(p, `Debug ${appId} on ${devices.label(d)}`, '127.0.0.1', port);
}

async function attachDebugger() {
  const p = requireProject();
  const d = devices.current();
  const appId = androidAppId();
  if (!p) return;
  if (!d || !appId) { vscode.window.showWarningMessage('Attach needs a connected device and an Android configuration.'); return; }
  await attachAndroid(p, d, appId);
}

async function debug() {
  const p = requireProject();
  if (!p) return;
  const c = config(p);
  await vscode.workspace.saveAll(false);
  await stopAndWait();
  if (c.kind === 'android') return runAndroid(p, c, true);
  if (c.kind === 'gradle') {
    if (!c.runTasks.length || c.custom) {
      vscode.window.showInformationMessage(`"${c.label}" cannot be debugged directly. Pick an application configuration (run / bootRun / Android variant).`, 'Select Configuration').then(a => a && selectConfig());
      return;
    }
    return launchAndAttach(p, `Debug ${c.label}`, 'localhost', 5005, () => gradle(p, `Debug · ${c.label}`, [...c.runTasks, '--debug-jvm']));
  }
  const port = await freePort();
  if (c.kind === 'maven') {
    if (c.id === 'maven|spring') {
      return launchAndAttach(p, `Debug ${p.name}`, '127.0.0.1', port, () => maven(p, `Debug · ${c.label}`, [...c.runGoals, '-Dspring-boot.run.jvmArguments=' + jdwpAgent(port)]));
    }
    if (c.id !== 'maven|exec') { vscode.window.showInformationMessage('Pick the "exec:java" or "spring-boot:run" configuration to debug.'); return; }
    const goals = [...c.runGoals];
    if (c.needsMain) {
      const main = await mainClass(p);
      if (!main) return;
      goals.push('-Dexec.mainClass=' + main);
    }
    return launchAndAttach(p, `Debug ${p.name}`, '127.0.0.1', port, () => maven(p, `Debug · ${c.label}`, goals, { MAVEN_OPTS: jdwpAgent(port) }));
  }
  const main = await mainClass(p);
  if (!main) return;
  const cp = await compilePlain(p);
  if (!cp) return;
  return launchAndAttach(p, `Debug ${main}`, '127.0.0.1', port, () =>
    runner.exec(`Debug · ${main}`, env.jdkTool('java'), [jdwpAgent(port), '-cp', cp.join(path.delimiter), main], { cwd: p.root, env: env.buildEnv() }));
}

async function clean() {
  const p = requireProject();
  if (!p) return;
  await stopAndWait();
  if (p.type === 'gradle') await gradle(p, `Clean · ${p.name}`, ['clean']);
  else if (p.type === 'maven') await maven(p, `Clean · ${p.name}`, ['clean']);
  else { fs.rmSync(path.join(p.root, 'out', 'jvm-runner'), { recursive: true, force: true }); vscode.window.setStatusBarMessage('$(check) Cleaned', 4000); }
}

function androidAppId() {
  const p = project();
  const c = p && config(p);
  if (!c || c.kind !== 'android') return logcat.pkg || undefined;
  const meta = P.findApkMetadata(c.moduleDir, c.variant);
  return (meta && meta.applicationId) || c.appId || logcat.pkg;
}

async function stop() {
  if (runner.stop()) return;
  const d = devices.current();
  const appId = androidAppId();
  if (d && appId) {
    await env.run(env.adb(), ['-s', d.serial, 'shell', 'am', 'force-stop', appId]);
    vscode.window.setStatusBarMessage(`$(debug-stop) Stopped ${appId}`, 4000);
  }
}

async function uninstallApp() {
  const d = devices.current();
  const appId = androidAppId();
  if (!d || !appId) { vscode.window.showWarningMessage('Need a connected device and an Android configuration to uninstall.'); return false; }
  const ok = await vscode.window.showWarningMessage(`Uninstall ${appId} from ${devices.label(d)}? This deletes the app's data on the device.`, { modal: true }, 'Uninstall');
  if (ok !== 'Uninstall') return false;
  const r = await env.run(env.adb(), ['-s', d.serial, 'uninstall', appId], { timeout: 60000 });
  vscode.window.showInformationMessage(`Uninstall ${appId}: ${(r.stdout || r.stderr).trim() || 'done'}`);
  return r.code === 0;
}

// ---------- Project tree ----------
const projectTree = {
  onDidChangeTreeData: treeChanged.event,
  getTreeItem: el => {
    const item = new vscode.TreeItem(el.label);
    item.description = el.description;
    item.iconPath = new vscode.ThemeIcon(el.icon, el.color && new vscode.ThemeColor(el.color));
    item.command = { command: el.command, title: el.label };
    item.tooltip = el.tooltip;
    return item;
  },
  getChildren: () => {
    const p = project();
    if (!p) return [{ label: 'No Java / Kotlin project found', icon: 'info', command: 'jvmRunner.rescan', description: 'click to rescan' }];
    const c = config(p);
    const rows = [
      { label: 'Project', description: `${p.name}  (${p.type})`, icon: 'folder', command: 'jvmRunner.selectProject', tooltip: p.root },
      { label: 'Configuration', description: c ? c.label : 'none', icon: 'gear', command: 'jvmRunner.selectConfig', tooltip: c && c.detail },
    ];
    if (c && c.kind === 'android') {
      const d = devices.current();
      rows.push({ label: 'Device', description: d ? devices.label(d) : 'none connected', icon: 'device-mobile', command: 'jvmRunner.selectDevice' });
    }
    if (c && (c.kind === 'plain' || c.needsMain)) {
      rows.push({ label: 'Main class', description: state('main:' + p.root) || 'auto (current file)', icon: 'symbol-class', command: 'jvmRunner.selectMainClass' });
    }
    for (const b of backend(c)) rows.push({ label: 'Backend', description: b.host || 'not set for this variant', icon: 'globe', color: b.host ? undefined : 'charts.yellow', command: 'jvmRunner.selectConfig', tooltip: `${b.name}\n${b.value || '(empty)'}` });
    if (c && c.kind === 'android') {
      const o = state('launch:' + p.root) || {};
      rows.push({ label: 'Launch', description: [o.uri || o.activity || 'default activity', o.extras].filter(Boolean).join('  '), icon: 'rocket', command: 'jvmRunner.launchOptions' });
    }
    rows.push(
      { label: 'Run', description: 'Shift+F10', icon: 'play', color: 'charts.green', command: 'jvmRunner.run' },
      { label: 'Debug', description: 'Shift+F9', icon: 'debug-alt', color: 'charts.orange', command: 'jvmRunner.debug' },
      { label: 'Build', description: 'Ctrl+F9', icon: 'tools', command: 'jvmRunner.build' },
      { label: 'Stop', description: 'Ctrl+F2', icon: 'debug-stop', color: runner.isRunning() ? 'charts.red' : undefined, command: 'jvmRunner.stop' },
      { label: 'Clean', icon: 'trash', command: 'jvmRunner.clean' });
    if (c && c.kind === 'android') rows.push(
      { label: 'Device actions…', description: 'screenshot, permissions, settings, ports', icon: 'tools', command: 'jvmRunner.deviceActions' },
      { label: 'App database', description: 'browse tables', icon: 'database', command: 'jvmRunner.openDatabase' },
      { label: 'APK size & contents', icon: 'package', command: 'jvmRunner.apkInfo' },
      { label: 'Crash reports', icon: 'bug', command: 'jvmRunner.crashReports' });
    return rows;
  },
};

// ---------- activation ----------
async function activate(context) {
  ctx = context;
  devices = new DeviceManager(ctx);
  logcat = new LogcatView(ctx, devices, {
    wanted: () => { const p = project(), c = p && config(p); return env.cfg().get('crashCatcher') !== false && !!c && c.kind === 'android'; },
    describe: describeBuild,
    onCrash,
  });
  const api = { ctx, devices, state, project, config, appId: androidAppId, startApp, ensureDevice, refreshUi, gradle, maven, projectFor, attachWhenListening };
  tools = createTools(api);
  files = new DeviceFiles(api);
  db = new DatabaseInspector(api);
  tests = createTests(api);

  const mkBar = (prio, command, tooltip, text) => {
    const i = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, prio);
    i.command = command; i.tooltip = tooltip; if (text) i.text = text;
    ctx.subscriptions.push(i);
    return i;
  };
  bar = {
    project: mkBar(55, 'jvmRunner.selectProject', 'JVM Runner: project'),
    config: mkBar(54, 'jvmRunner.selectConfig', 'JVM Runner: run configuration / build variant'),
    device: mkBar(53, 'jvmRunner.selectDevice', 'JVM Runner: target Android device'),
    run: mkBar(52, 'jvmRunner.run', 'Run (Shift+F10)', '$(play) Run'),
    debug: mkBar(51.5, 'jvmRunner.debug', 'Debug (Shift+F9)', '$(debug-alt) Debug'),
    build: mkBar(51, 'jvmRunner.build', 'Build (Ctrl+F9)', '$(tools) Build'),
    logcat: mkBar(49, 'jvmRunner.showLogcat', 'Show the Logcat panel', '$(output) Logcat'),
    stop: mkBar(50, 'jvmRunner.stop', 'Stop (Ctrl+F2)', '$(debug-stop) Stop'),
  };

  const guard = fn => async (...a) => {
    try { return await fn(...a); } catch (e) { vscode.window.showErrorMessage(`JVM Runner: ${e && e.message ? e.message : e}`); }
  };
  const cmd = (id, fn) => ctx.subscriptions.push(vscode.commands.registerCommand(id, guard(fn)));
  cmd('jvmRunner.run', run);
  cmd('jvmRunner.build', build);
  cmd('jvmRunner.debug', debug);
  for (const id of ['runApp', 'runProject']) cmd('jvmRunner.' + id, async () => { await useEditorProject(); await run(); });
  for (const id of ['debugApp', 'debugProject']) cmd('jvmRunner.' + id, async () => { await useEditorProject(); await debug(); });
  cmd('jvmRunner.attachDebugger', attachDebugger);
  cmd('jvmRunner.clean', clean);
  cmd('jvmRunner.stop', stop);
  cmd('jvmRunner.selectProject', selectProject);
  cmd('jvmRunner.selectConfig', selectConfig);
  cmd('jvmRunner.selectMainClass', async () => { const p = requireProject(); if (p) await mainClass(p, true); });
  cmd('jvmRunner.rescan', rescan);
  cmd('jvmRunner.selectDevice', async el => { if (el && el.d) devices.select(el.d.serial); else await devices.pick(); });
  cmd('jvmRunner.refreshDevices', () => devices.refresh(true));
  cmd('jvmRunner.launchAvd', el => el && el.name && devices.launchAvd(el.name));
  cmd('jvmRunner.deviceShell', el => {
    const d = (el && el.d) || devices.current();
    if (d) vscode.window.createTerminal({ name: `adb · ${devices.label(d)}`, shellPath: env.adb(), shellArgs: ['-s', d.serial, 'shell'] }).show();
  });
  cmd('jvmRunner.uninstallApp', uninstallApp);
  cmd('jvmRunner.deviceActions', tools.actions);
  cmd('jvmRunner.screenshot', tools.screenshot);
  cmd('jvmRunner.screenRecord', tools.record);
  cmd('jvmRunner.restartApp', tools.restart);
  cmd('jvmRunner.forceStopApp', tools.forceStop);
  cmd('jvmRunner.clearAppData', tools.clearData);
  cmd('jvmRunner.permissions', tools.permissions);
  cmd('jvmRunner.deviceSettings', tools.toggles);
  cmd('jvmRunner.ports', tools.ports);
  cmd('jvmRunner.wifi', tools.wifi);
  cmd('jvmRunner.launchOptions', tools.launchOptions);
  cmd('jvmRunner.openDatabase', name => db.open(name));
  cmd('jvmRunner.apkInfo', () => { const p = requireProject(), c = p && config(p); if (c && c.kind === 'android') return apk.show(c); if (p) vscode.window.showWarningMessage('APK info applies to Android configurations.'); return undefined; });
  cmd('jvmRunner.crashReports', crashReports);
  cmd('jvmRunner.runTest', arg => tests.run(arg));
  cmd('jvmRunner.files.open', n => files.open(n));
  cmd('jvmRunner.files.save', n => files.save(n));
  cmd('jvmRunner.files.upload', n => files.upload(n));
  cmd('jvmRunner.files.delete', n => files.remove(n));
  cmd('jvmRunner.files.refresh', () => files.refresh());
  cmd('jvmRunner.showLogcat', () => logcat.show());
  cmd('jvmRunner.clearLogcat', () => logcat.clear());
  cmd('jvmRunner.restartLogcat', () => logcat.restart());

  ctx.subscriptions.push(
    vscode.window.registerTreeDataProvider('jvmRunner.project', projectTree),
    vscode.window.registerTreeDataProvider('jvmRunner.devices', devices),
    vscode.window.registerTreeDataProvider('jvmRunner.files', files),
    vscode.languages.registerCodeLensProvider([{ language: 'java' }, { language: 'kotlin' }], tests.lensProvider),
    vscode.window.registerWebviewViewProvider('jvmRunner.logcat', logcat, { webviewOptions: { retainContextWhenHidden: true } }),
    devices.onDidChange(refreshUi),
    runner.onDidChange(refreshUi),
    vscode.debug.onDidTerminateDebugSession(s => {
      const i = forwards.findIndex(f => f.port === s.configuration.port);
      if (i < 0) return;
      const [f] = forwards.splice(i, 1);
      env.run(env.adb(), ['-s', f.serial, 'forward', '--remove', 'tcp:' + f.port]);
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => rescan()),
    { dispose: () => { devices.dispose(); logcat.stop(); } });

  let timer;
  const watcher = vscode.workspace.createFileSystemWatcher('**/{settings.gradle,settings.gradle.kts,build.gradle,build.gradle.kts,pom.xml}');
  const later = () => { clearTimeout(timer); timer = setTimeout(rescan, 800); };
  watcher.onDidCreate(later); watcher.onDidDelete(later); watcher.onDidChange(() => refreshUi());
  ctx.subscriptions.push(watcher);

  await rescan();
  devices.start();

  if (project() && !ctx.globalState.get('tipShown')) {
    ctx.globalState.update('tipShown', true);
    vscode.window.showInformationMessage(
      'JVM Runner is on. Build / Run / Debug, the build variant and the device are in the status bar (bottom left). Logcat is a tab in the bottom panel.',
      'Open JVM Runner', 'Open Logcat').then(a => {
      if (a === 'Open JVM Runner') vscode.commands.executeCommand('workbench.view.extension.jvmRunner');
      else if (a === 'Open Logcat') logcat.show();
    });
  }
}

function deactivate() {
  if (devices) devices.dispose();
  if (logcat) logcat.stop();
}

module.exports = { activate, deactivate };
