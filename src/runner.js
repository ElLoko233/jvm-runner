'use strict';
const vscode = require('vscode');
const cp = require('child_process');
const { WIN, cfg } = require('./env');

const MATCHERS = [
  '$jvmRunner-kotlin-error', '$jvmRunner-kotlin-warning', '$jvmRunner-kotlin-legacy', '$jvmRunner-javac-error',
  '$jvmRunner-javac-warning', '$jvmRunner-maven-error', '$jvmRunner-maven-warning', '$jvmRunner-aapt',
];

// Only the 16 named ANSI colours are used. The terminal maps them to the active colour theme
// (terminal.ansiRed, terminal.ansiGreen, ...), so the output always matches the editor theme.
const RESET = '\x1b[0m';
const STYLE = {
  error: '\x1b[1;31m',   // bold red
  trace: '\x1b[31m',     // red
  warn: '\x1b[33m',      // yellow
  ok: '\x1b[1;32m',      // bold green
  task: '\x1b[36m',      // cyan
  skip: '\x1b[90m',      // grey
  info: '\x1b[90m',
  head: '\x1b[1;34m',    // bold blue
};

/** What kind of line this is, for colouring and for the error / warning counts. */
function classify(line) {
  if (/BUILD SUCCESS(FUL)?\b|^Installed on \d+ device|^Success$|^OK \(\d+ tests?\)/.test(line)) return 'ok';
  if (/^\s+at [\w.$<>]+\(.*\)\s*$|^\s+\.\.\. \d+ (more|common frames)/.test(line)) return 'trace';
  if (/^e: |^\[ERROR\]|: error:|^error:|^ERROR:|^FAILURE:|BUILD FAIL(ED|URE)|^\* What went wrong|^Execution failed| FAILED$|^Exception in thread|^Caused by:|^[\w.$]+(Exception|Error)(: |$)|INSTALL_FAILED|^FAILURES!!!/.test(line)) return 'error';
  if (/^w: |^\[WARNING\]|: warning:|^warning:|^WARNING:|^Note: |\bdeprecat(ed|ion)\b/i.test(line)) return 'warn';
  if (/^> Task .* (UP-TO-DATE|NO-SOURCE|FROM-CACHE|SKIPPED)$/.test(line)) return 'skip';
  if (/^> Task |^> Configure project|^\[INFO\] --- |^\[INFO\] Building /.test(line)) return 'task';
  if (/^\[INFO\]|^Starting a Gradle Daemon|^\d+ actionable tasks?:|^To honour the JVM settings|^Configuration cache|^Daemon will be stopped|^\* (Try|Get more help)|^> (Run with|Get more help)/.test(line)) return 'info';
  if (/^\* Where:|^\* Exception is:/.test(line)) return 'head';
  return null;
}

let current = null;
let seq = 0;
let lastTail = [];
const changed = new vscode.EventEmitter();

const cmdQuote = a => (/[\s&|<>^()=,;"]/.test(a) ? '"' + a.replace(/"/g, '\\"') + '"' : a);

/**
 * Runs a command in a task terminal with coloured output and Problems panel integration.
 * Resolves with the exit code (undefined when the user stopped it).
 */
function exec(label, exe, args, opts = {}) {
  return new Promise(resolve => {
    const id = `run-${Date.now()}-${++seq}`;
    const write = new vscode.EventEmitter();
    const close = new vscode.EventEmitter();
    const color = cfg().get('colorOutput') !== false;
    const paint = (kind, text) => (color && kind ? STYLE[kind] + text + RESET : text);
    const tail = [];
    const t0 = Date.now();
    let proc = null, killed = false, finished = false, errors = 0, warns = 0;
    let buf = '', shown = 0, timer = null, input = '';

    const emit = line => {
      const kind = classify(line);
      if (kind === 'error') errors++; else if (kind === 'warn') warns++;
      tail.push(line);
      if (tail.length > 300) tail.shift();
      if (shown) { write.fire(line.slice(shown) + '\r\n'); shown = 0; }   // start of this line was already flushed
      else write.fire(paint(kind, line) + '\r\n');
    };
    const onData = chunk => {
      clearTimeout(timer);
      buf += chunk;
      const parts = buf.split(/\r?\n/);
      buf = parts.pop();
      parts.forEach(emit);
      // a prompt without a newline must still appear, so flush leftovers after a short pause
      if (buf.length > shown) timer = setTimeout(() => { write.fire(buf.slice(shown)); shown = buf.length; }, 80);
    };

    const finish = code => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (buf.length > shown) write.fire(buf.slice(shown));
      if (buf) write.fire('\r\n');
      const secs = ((Date.now() - t0) / 1000).toFixed(1);
      const counts = (errors ? ` · ${errors} error${errors > 1 ? 's' : ''}` : '') + (warns ? ` · ${warns} warning${warns > 1 ? 's' : ''}` : '');
      let summary;
      if (killed) summary = paint('skip', `■ ${label} — stopped after ${secs}s`);
      else if (code === 0) summary = paint('ok', `✔ ${label} — finished in ${secs}s`) + (warns ? paint('warn', ` · ${warns} warning${warns > 1 ? 's' : ''}`) : '');
      else summary = paint('error', `✖ ${label} — failed with exit code ${code} after ${secs}s${counts}`);
      write.fire('\r\n' + summary + '\r\n');
      lastTail = tail;
      if (current && current.id === id) { current = null; changed.fire(false); }
      close.fire(typeof code === 'number' ? code : 1);
      resolve(killed ? undefined : code);
    };

    const kill = () => {
      killed = true;
      if (!proc || proc.exitCode !== null) { finish(undefined); return; }
      if (WIN) cp.exec(`taskkill /pid ${proc.pid} /T /F`, () => {});
      else { try { proc.kill('SIGTERM'); } catch { /* gone */ } }
    };

    const start = () => {
      write.fire(paint('skip', `> ${[exe, ...args].join(' ')}`) + '\r\n\r\n');
      const env = Object.assign({}, process.env, opts.env || {});
      try {
        // .bat / .cmd launchers (gradlew, mvn, kotlinc) must go through cmd.exe on Windows
        const viaShell = WIN && !/\.exe$/i.test(exe) && !['java', 'javac'].includes(exe);
        proc = viaShell
          ? cp.spawn([exe, ...args].map(cmdQuote).join(' '), { cwd: opts.cwd, env, shell: true, windowsHide: true })
          : cp.spawn(exe, args, { cwd: opts.cwd, env, windowsHide: true });
      } catch (e) {
        emit(`error: could not start ${exe}: ${e.message}`);
        finish(-1);
        return;
      }
      proc.stdout.setEncoding('utf8');
      proc.stderr.setEncoding('utf8');
      proc.stdout.on('data', onData);
      proc.stderr.on('data', onData);
      proc.on('error', e => { emit(`error: could not start ${exe}: ${e.message}`); finish(-1); });
      proc.on('close', code => finish(code === null ? 1 : code));
    };

    const pty = {
      onDidWrite: write.event,
      onDidClose: close.event,
      open: start,
      close: () => { if (!finished) kill(); },
      handleInput: data => {                       // lets console programs read from stdin
        if (finished || !proc) return;
        for (const ch of data) {
          if (ch === '\x03') { kill(); return; }
          if (ch === '\r') { write.fire('\r\n'); try { proc.stdin.write(input + '\n'); } catch { /* closed */ } input = ''; }
          else if (ch === '\x7f') { if (input) { input = input.slice(0, -1); write.fire('\b \b'); } }
          else if (ch >= ' ') { input += ch; write.fire(ch); }
        }
      },
    };

    const task = new vscode.Task({ type: 'jvmRunner', id }, vscode.TaskScope.Workspace, label, 'JVM Runner', new vscode.CustomExecution(async () => pty), MATCHERS);
    task.presentationOptions = {
      reveal: vscode.TaskRevealKind.Always, panel: vscode.TaskPanelKind.Dedicated, clear: true, showReuseMessage: false, focus: !!opts.focus,
    };
    current = { id, kill };
    changed.fire(true);
    vscode.tasks.executeTask(task).then(undefined, e => { emit(`error: ${e.message}`); finish(-1); });
  });
}

const isRunning = () => !!current;
function stop() {
  if (!current) return false;
  current.kill();
  return true;
}

module.exports = { exec, stop, isRunning, classify, onDidChange: changed.event, lastOutput: () => lastTail.join('\n') };
