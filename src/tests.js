'use strict';
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const env = require('./env');
const P = require('./parse');
const projects = require('./projects');
const runner = require('./runner');

const isTestFile = f => /[\\/]src[\\/](test|androidTest)\w*[\\/]/.test(f);
const isDeviceTest = f => /[\\/]src[\\/]androidTest\w*[\\/]/.test(f);

/** "Run test" / "Debug test" links above JUnit classes and methods, plus the code that runs them. */
module.exports = function createTests(api) {
  const lensProvider = {
    provideCodeLenses(doc) {
      if (!isTestFile(doc.uri.fsPath)) return [];
      const t = P.testsIn(doc.getText());
      if (!t) return [];
      const device = isDeviceTest(doc.uri.fsPath);
      const out = [];
      const add = (line, method) => {
        const range = new vscode.Range(line, 0, line, 0);
        const what = method ? 'test' : 'all tests in class';
        const arg = { file: doc.uri.fsPath, fqcn: t.fqcn, method };
        out.push(new vscode.CodeLens(range, { title: `$(play) Run ${what}${device ? ' on device' : ''}`, command: 'jvmRunner.runTest', arguments: [arg] }));
        if (!device) out.push(new vscode.CodeLens(range, { title: '$(debug-alt) Debug', command: 'jvmRunner.runTest', arguments: [{ ...arg, debug: true }] }));
      };
      add(t.classLine);
      for (const m of t.methods) add(m.line, m.name);
      return out;
    },
  };

  /** Totals from the JUnit XML reports written since `since`. */
  function summarise(dirs, since) {
    const sum = { tests: 0, failures: 0, errors: 0, skipped: 0, files: 0 };
    const walk = (dir, depth) => {
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) { if (depth < 6) walk(p, depth + 1); continue; }
        if (!/\.xml$/.test(e.name) || fs.statSync(p).mtimeMs < since) continue;
        const head = /<testsuite\b[^>]*>/.exec(fs.readFileSync(p, 'utf8'));
        if (!head) continue;
        sum.files++;
        for (const k of ['tests', 'failures', 'errors', 'skipped']) sum[k] += Number((new RegExp(`\\b${k}="(\\d+)"`).exec(head[0]) || [])[1] || 0);
      }
    };
    dirs.forEach(d => walk(d, 0));
    return sum;
  }

  async function run({ file, fqcn, method, debug }) {
    const p = api.projectFor(file);
    if (!p || p.type === 'plain') { vscode.window.showWarningMessage('Running tests needs a Gradle or Maven project.'); return; }
    await vscode.workspace.saveAll(false);
    const since = Date.now() - 1000;
    const label = `${debug ? 'Debug' : 'Test'} · ${fqcn.split('.').pop()}${method ? '.' + method : ''}`;
    let start, resultDirs;

    if (p.type === 'maven') {
      const args = ['test', `-Dtest=${fqcn.split('.').pop()}${method ? '#' + method : ''}`, '-DfailIfNoTests=false', '-Dsurefire.failIfNoSpecifiedTests=false'];
      if (debug) args.push('-Dmaven.surefire.debug');
      start = () => api.maven(p, label, args);
      resultDirs = [path.join(p.root, 'target', 'surefire-reports')];
    } else {
      const mods = projects.gradleModules(p.root).filter(m => file.startsWith(m.dir + path.sep)).sort((a, b) => b.dir.length - a.dir.length);
      const mod = mods[0];
      if (!mod) { vscode.window.showWarningMessage('Could not work out which Gradle module this test belongs to.'); return; }
      const prefix = mod.path === ':' ? '' : mod.path + ':';
      const android = mod.kind === 'android-app' || mod.kind === 'android-lib';
      const filter = fqcn + (method ? '.' + method : '');
      let tasks, extraEnv;
      if (android) {
        const c = api.config(p);
        let variant = c && c.kind === 'android' && c.module === mod.path ? c.variant
          : (mod.kind === 'android-app' ? P.androidVariants(mod.text).find(v => /debug$/i.test(v)) : 'debug') || 'debug';
        if (isDeviceTest(file)) {
          variant = variant.replace(/release$/i, m => (m[0] === 'R' ? 'Debug' : 'debug'));   // device tests exist for the debug build type
          const d = await api.ensureDevice();
          if (!d) return;
          extraEnv = { ANDROID_SERIAL: d.serial };
          tasks = [`${prefix}connected${P.cap(variant)}AndroidTest`, `-Pandroid.testInstrumentationRunnerArguments.class=${fqcn}${method ? '#' + method : ''}`];
        } else {
          tasks = [`${prefix}test${P.cap(variant)}UnitTest`, '--tests', filter];
        }
      } else {
        tasks = [`${prefix}test`, '--tests', filter];
      }
      if (debug) tasks.push('--debug-jvm');
      start = () => api.gradle(p, label, tasks, extraEnv);
      resultDirs = [path.join(mod.dir, 'build', 'test-results'), path.join(mod.dir, 'build', 'outputs', 'androidTest-results')];
    }

    if (runner.isRunning()) { runner.stop(); await new Promise(r => setTimeout(r, 1500)); }
    let code;
    if (debug) {
      const done = start();
      api.attachWhenListening(p, label, 'localhost', 5005, done);
      code = await done;
    } else {
      code = await start();
    }
    if (code === undefined) return;
    const s = summarise(resultDirs, since);
    const bad = s.failures + s.errors;
    if (!s.files) {
      if (code !== 0) vscode.window.showErrorMessage('The test run failed before any test executed (usually a compile error). See the terminal and the Problems panel.');
      return;
    }
    const text = `${s.tests - bad - s.skipped} passed${bad ? `, ${bad} failed` : ''}${s.skipped ? `, ${s.skipped} skipped` : ''}`;
    if (bad || code !== 0) vscode.window.showErrorMessage(`Tests: ${text}. Details are in the terminal.`);
    else vscode.window.showInformationMessage(`Tests: ${text}.`);
  }

  return { lensProvider, run };
};
