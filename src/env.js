'use strict';
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const os = require('os');

const WIN = process.platform === 'win32';
const EXE = WIN ? '.exe' : '';
const cfg = () => vscode.workspace.getConfiguration('jvmRunner');

let hintRoots = [];
/** Project roots whose local.properties may point at the Android SDK. */
function setHintRoots(roots) { hintRoots = roots; }

function sdkFromLocalProperties(root) {
  try {
    const m = fs.readFileSync(path.join(root, 'local.properties'), 'utf8').match(/^sdk\.dir\s*=\s*(.+)$/m);
    if (m) return m[1].trim().replace(/\\\\/g, '\\').replace(/\\:/g, ':');
  } catch { /* none */ }
  return undefined;
}

function sdkPath() {
  const home = process.env.HOME || process.env.USERPROFILE || '';
  const candidates = [
    cfg().get('sdkPath'),
    ...hintRoots.map(sdkFromLocalProperties),
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk'),
    path.join(home, 'Library', 'Android', 'sdk'),
    path.join(home, 'Android', 'Sdk'),
  ];
  return candidates.find(p => p && fs.existsSync(p));
}

function sdkTool(dir, name) {
  const sdk = sdkPath();
  if (sdk) {
    const p = path.join(sdk, dir, name + EXE);
    if (fs.existsSync(p)) return p;
  }
  return name;
}
const adb = () => sdkTool('platform-tools', 'adb');
const emulator = () => sdkTool('emulator', 'emulator');
const sqlite3 = () => sdkTool('platform-tools', 'sqlite3');

/** Folder where screenshots, recordings, crash reports and pulled databases are kept. */
function captureDir(...sub) {
  const dir = path.join(cfg().get('captureDir') || path.join(os.homedir(), 'jvm-runner'), ...sub);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** Quotes a value for the device's shell. */
const shq = s => "'" + String(s).replace(/'/g, "'\\''") + "'";

/** Runs one shell command line on a device. */
const sh = (serial, command, opts) => run(adb(), ['-s', serial, 'shell', command], opts);

/** Streams the binary output of a device command (adb exec-out) into a local file. */
function pullOutput(serial, command, dest) {
  return new Promise(resolve => {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const out = fs.createWriteStream(dest);
    const p = cp.spawn(adb(), ['-s', serial, 'exec-out', command], { windowsHide: true });
    let err = '';
    p.stderr.on('data', c => { err += c; });
    p.stdout.pipe(out);
    p.on('error', e => resolve({ ok: false, error: e.message }));
    out.on('close', () => resolve({ ok: p.exitCode === 0 || p.exitCode === null, error: err.trim() }));
  });
}

/** JAVA_HOME to force for builds, or undefined to leave the environment alone. */
function javaHome(preferStudio) {
  const c = cfg().get('javaHome');
  if (c) return c;
  if (!preferStudio && process.env.JAVA_HOME && fs.existsSync(process.env.JAVA_HOME)) return undefined;
  const candidates = [
    'C:\\Program Files\\Android\\Android Studio\\jbr',
    '/Applications/Android Studio.app/Contents/jbr/Contents/Home',
    '/opt/android-studio/jbr',
    path.join(process.env.HOME || '', 'android-studio', 'jbr'),
  ];
  return candidates.find(p => fs.existsSync(path.join(p, 'bin', 'java' + EXE)));
}

/** Path of a JDK tool (java, javac), honouring the configured JDK. */
function jdkTool(name) {
  const home = cfg().get('javaHome') || process.env.JAVA_HOME;
  if (home) {
    const p = path.join(home, 'bin', name + EXE);
    if (fs.existsSync(p)) return p;
  }
  return name;
}

function buildEnv(extra, preferStudio) {
  const env = Object.assign({}, extra);
  const jh = javaHome(preferStudio);
  if (jh) env.JAVA_HOME = jh;
  return env;
}

/** Runs a program without a shell. Never rejects. */
function run(cmd, args, opts = {}) {
  return new Promise(resolve => {
    cp.execFile(cmd, args, { timeout: opts.timeout || 15000, maxBuffer: 32 * 1024 * 1024, windowsHide: true, cwd: opts.cwd },
      (error, stdout, stderr) => resolve({
        code: error ? (typeof error.code === 'number' ? error.code : -1) : 0,
        notFound: !!error && error.code === 'ENOENT',
        stdout: String(stdout || ''), stderr: String(stderr || ''),
      }));
  });
}

module.exports = { sqlite3, captureDir, shq, sh, pullOutput, WIN, EXE, cfg, setHintRoots, sdkPath, adb, emulator, javaHome, jdkTool, buildEnv, run };
