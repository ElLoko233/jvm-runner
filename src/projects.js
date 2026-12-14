'use strict';
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const P = require('./parse');
const { WIN } = require('./env');

const EXCLUDE = '**/{node_modules,build,out,target,bin,.gradle,.git,.idea,.kotlin}/**';
const read = f => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
const firstExisting = (dir, names) => names.map(n => path.join(dir, n)).find(f => fs.existsSync(f));
const isInside = (child, parent) => { const r = path.relative(parent, child); return !!r && !r.startsWith('..') && !path.isAbsolute(r); };

function relName(root) {
  const f = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(root));
  if (!f) return path.basename(root);
  const rel = path.relative(f.uri.fsPath, root);
  return rel ? rel.split(path.sep).join('/') : f.name;
}

/** Finds every buildable project in the workspace: [{ type: 'gradle'|'maven'|'plain', root, name }] */
async function discoverProjects() {
  const find = (glob, max) => vscode.workspace.findFiles(glob, EXCLUDE, max);
  const [settings, builds, wrappers, poms] = await Promise.all([
    find('**/settings.gradle{,.kts}', 100), find('**/build.gradle{,.kts}', 500), find('**/gradlew', 100), find('**/pom.xml', 200),
  ]);
  const dirs = uris => [...new Set(uris.map(u => path.dirname(u.fsPath)))];

  let gradleRoots = [...new Set([...dirs(settings), ...dirs(wrappers)])].filter(d => path.basename(d) !== 'buildSrc');
  // build files that belong to no settings/wrapper root are standalone single-module projects
  const orphanBuilds = dirs(builds).filter(d => !gradleRoots.some(r => r === d || isInside(d, r)));
  gradleRoots.push(...orphanBuilds.filter(d => !orphanBuilds.some(o => isInside(d, o))));

  const pomDirs = dirs(poms).filter(d => !gradleRoots.includes(d));
  const mavenRoots = pomDirs.filter(d => !pomDirs.some(o => isInside(d, o)));

  const projects = [
    ...gradleRoots.map(root => ({ type: 'gradle', root, name: relName(root) })),
    ...mavenRoots.map(root => ({ type: 'maven', root, name: relName(root) })),
  ];

  for (const f of vscode.workspace.workspaceFolders || []) {
    const root = f.uri.fsPath;
    if (projects.some(p => p.root === root || isInside(p.root, root))) continue;
    const src = await vscode.workspace.findFiles(new vscode.RelativePattern(f, '**/*.{java,kt}'), EXCLUDE, 1);
    if (src.length) projects.push({ type: 'plain', root, name: f.name });
  }
  projects.sort((a, b) => a.root.length - b.root.length || a.name.localeCompare(b.name));
  return projects;
}

function gradleModules(root) {
  const settings = firstExisting(root, ['settings.gradle', 'settings.gradle.kts']);
  const mods = [':', ...(settings ? P.parseIncludes(read(settings)) : [])];
  const out = [];
  for (const mod of mods) {
    const dir = path.join(root, ...mod.split(':').filter(Boolean));
    const buildFile = firstExisting(dir, ['build.gradle', 'build.gradle.kts']);
    if (!buildFile) continue;
    const text = read(buildFile);
    out.push({ path: mod, dir, text, kind: P.classifyGradleModule(text), name: mod === ':' ? path.basename(root) : mod.slice(1) });
  }
  return out;
}

/**
 * Run configurations of a project. Every config has: id, label, detail, kind.
 *  android: module, moduleDir, variant, build/install tasks, appId
 *  gradle : buildTasks, runTasks (may be empty for libraries)
 *  maven  : buildGoals, runGoals, needsMain
 *  plain  : compiled with javac/kotlinc directly
 */
function configsFor(project, customTasks = []) {
  const out = [];
  if (project.type === 'gradle') {
    const libs = [];
    for (const m of gradleModules(project.root)) {
      const p = m.path === ':' ? '' : m.path + ':';
      if (m.kind === 'android-app') {
        const appId = P.androidApplicationId(m.text);
        for (const vd of P.androidVariantDetails(m.text)) {
          const v = vd.name;
          out.push({
            id: `android|${m.path}|${v}`, kind: 'android', label: `${m.name} · ${v}`, detail: 'Android app — install & launch on device',
            module: m.path, moduleDir: m.dir, variant: v, appId, flavors: vd.flavors, buildType: vd.buildType,
            fields: P.variantFields(m.text, vd.flavors, vd.buildType), namespace: P.androidNamespace(m.text),
            buildTasks: [`${p}assemble${P.cap(v)}`], installTasks: [`${p}install${P.cap(v)}`],
          });
        }
      } else if (m.kind === 'spring' || m.kind === 'app') {
        const task = m.kind === 'spring' ? 'bootRun' : 'run';
        out.push({ id: `gradle|${m.path}|${task}`, kind: 'gradle', label: `${m.name} · ${task}`, detail: m.kind === 'spring' ? 'Spring Boot application' : 'JVM application', buildTasks: [`${p}classes`], runTasks: [`${p}${task}`] });
      } else if (m.kind === 'android-lib') {
        libs.push({ id: `gradle|${m.path}|lib`, kind: 'gradle', label: `${m.name} · assembleDebug`, detail: 'Android library — build only', buildTasks: [`${p}assembleDebug`], runTasks: [] });
      } else if (m.kind === 'jvm-lib') {
        libs.push({ id: `gradle|${m.path}|lib`, kind: 'gradle', label: `${m.name} · classes`, detail: 'JVM library — build only', buildTasks: [`${p}classes`], runTasks: [] });
      }
    }
    out.sort((a, b) => Number(/release$/i.test(a.label)) - Number(/release$/i.test(b.label)));
    out.push(...libs);
    out.push({ id: 'gradle|:|all', kind: 'gradle', label: 'all modules · assemble', detail: 'Build everything', buildTasks: ['assemble'], runTasks: [] });
    for (const t of customTasks) out.push({ id: `custom|${t}`, kind: 'gradle', label: `gradle ${t}`, detail: 'Custom Gradle task', buildTasks: t.split(/\s+/), runTasks: t.split(/\s+/), custom: true });
  } else if (project.type === 'maven') {
    const pom = P.parsePom(read(path.join(project.root, 'pom.xml')));
    if (pom.springBoot) out.push({ id: 'maven|spring', kind: 'maven', label: 'spring-boot:run', detail: 'Spring Boot application', buildGoals: ['compile'], runGoals: ['spring-boot:run'] });
    out.push({ id: 'maven|exec', kind: 'maven', label: 'exec:java', detail: 'Compile and run a main class', buildGoals: ['compile'], runGoals: ['compile', 'exec:java'], needsMain: !pom.execMain });
    out.push({ id: 'maven|package', kind: 'maven', label: 'package', detail: 'Build the artifact (runs tests)', buildGoals: ['package'], runGoals: ['package'] });
    for (const t of customTasks) out.push({ id: `custom|${t}`, kind: 'maven', label: `mvn ${t}`, detail: 'Custom Maven goals', buildGoals: t.split(/\s+/), runGoals: t.split(/\s+/), custom: true });
  } else {
    out.push({ id: 'plain', kind: 'plain', label: 'main class', detail: 'Compile sources with javac / kotlinc and run' });
  }
  return out;
}

/** Wrapper next to (or above) the project, else the tool on PATH. */
function gradleExe(root) {
  const name = WIN ? 'gradlew.bat' : 'gradlew';
  for (let dir = root, i = 0; i < 6; i++) {
    const p = path.join(dir, name);
    if (fs.existsSync(p)) return p;
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return 'gradle';
}
function mavenExe(root) {
  const p = path.join(root, WIN ? 'mvnw.cmd' : 'mvnw');
  return fs.existsSync(p) ? p : 'mvn';
}

const SKIP_DIRS = new Set(['node_modules', 'build', 'out', 'target', 'bin', 'test', 'androidTest', 'generated']);
/** All .java / .kt files under a directory (skipping build output and tests). */
function sourceFiles(root, includeTests = false) {
  const out = [];
  const walk = dir => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name) && !(includeTests && /test/i.test(e.name))) continue;
        walk(p);
      } else if (/\.(java|kt)$/.test(e.name)) out.push(p);
    }
  };
  walk(root);
  return out;
}

function findMainClasses(root) {
  const out = [];
  for (const f of sourceFiles(root)) {
    const text = read(f);
    if (!/\bmain\s*\(/.test(text)) continue;
    for (const fqn of P.mainClassesIn(f, text)) out.push({ fqn, file: f });
  }
  return out;
}

/** Source directories (src/<set>/java|kotlin) so the debugger can map classes to files. */
function sourceRoots(root) {
  const out = [];
  const walk = (dir, depth) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.') || ['node_modules', 'build', 'out', 'target'].includes(e.name)) continue;
      const p = path.join(dir, e.name);
      if ((e.name === 'java' || e.name === 'kotlin') && path.basename(path.dirname(dir)) === 'src') out.push(p);
      else if (depth < 6) walk(p, depth + 1);
    }
  };
  walk(root, 0);
  if (!out.length) out.push(fs.existsSync(path.join(root, 'src')) ? path.join(root, 'src') : root);
  return out;
}

module.exports = { gradleModules, sourceRoots, discoverProjects, configsFor, gradleExe, mavenExe, sourceFiles, findMainClasses, EXCLUDE };
