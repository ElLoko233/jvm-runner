/* Logcat webview: keeps every received line in memory and renders the ones matching the filter. */
(function () {
  const vscode = acquireVsCodeApi();
  const st = vscode.getState() || {};
  const LV = { V: 0, D: 1, I: 2, W: 3, E: 4, F: 5, A: 5, S: 6 };
  const DOM_MAX = 8000;
  let MAX = 50000;
  let all = [];
  let pidMap = {};
  let mine = st.mine || '';
  let paused = false;
  let missed = 0;
  let wrap = !!st.wrap;
  let statusText = '';
  let folding = st.fold !== false;
  let saved = Array.isArray(st.saved) ? st.saved : [];
  let fold = null;            // the stack trace currently being appended to
  const KEEP_FRAMES = 6;

  const $ = id => document.getElementById(id);
  const log = $('log'), q = $('q'), lvl = $('lvl'), status = $('status');
  q.value = st.q === undefined ? '' : st.q;
  lvl.value = st.lvl || 'V';
  document.body.classList.toggle('wrap', wrap);
  $('wrap').classList.toggle('on', wrap);

  let filter = compile();

  function save() { vscode.setState({ q: q.value, lvl: lvl.value, wrap, mine, fold: folding, saved }); }

  function showSaved() {
    const sel = $('saved');
    while (sel.options.length > 1) sel.remove(1);
    for (const s of saved) sel.add(new Option(s, s));
    sel.value = '';
    const on = saved.includes(q.value.trim());
    $('star').textContent = on ? '\u2605' : '\u2606';
    $('star').classList.toggle('on', on);
  }

  // Adds one line, tucking the tail of long stack traces into a collapsed box.
  function addRow(parent, l) {
    const el = row(l);
    if (!folding || !/^\s*(at |\.\.\. \d+ (more|common))/.test(l[5])) { fold = null; parent.appendChild(el); return; }
    if (!fold || fold.pid !== l[1]) fold = { pid: l[1], n: 0, box: null, toggle: null };
    fold.n++;
    if (fold.n <= KEEP_FRAMES) { parent.appendChild(el); return; }
    if (!fold.box) {
      fold.toggle = document.createElement('div');
      fold.toggle.className = 'r foldtoggle';
      fold.box = document.createElement('div');
      fold.box.className = 'foldbox';
      parent.appendChild(fold.toggle);
      parent.appendChild(fold.box);
    }
    fold.box.appendChild(el);
    fold.toggle.textContent = '\u25B8 ' + (fold.n - KEEP_FRAMES) + ' more frames';
  }

  function matcher(val) {
    if (val.length > 2 && val[0] === '/' && val.endsWith('/')) {
      try { const re = new RegExp(val.slice(1, -1), 'i'); return s => re.test(s); } catch (e) { /* fall through to literal */ }
    }
    const v = val.toLowerCase();
    return s => s.toLowerCase().includes(v);
  }

  // Query language: package:mine  package:name  tag:Foo  -tag:Bar  level:W  pid:123  free text  /regex/
  function compile() {
    const toks = q.value.match(/(?:[^\s"]+|"[^"]*")+/g) || [];
    const tags = [], ntags = [], pkgs = [], npkgs = [], pids = [], texts = [], ntexts = [];
    let min = LV[lvl.value] || 0, useMine = false;
    for (let tok of toks) {
      let neg = false;
      if (tok.length > 1 && tok[0] === '-') { neg = true; tok = tok.slice(1); }
      const m = tok.match(/^(package|tag|level|pid|message|msg):(.+)$/i);
      const key = m ? m[1].toLowerCase() : 'text';
      const val = (m ? m[2] : tok).replace(/"/g, '');
      if (!val) continue;
      if (key === 'tag') (neg ? ntags : tags).push(matcher(val));
      else if (key === 'package') { if (val === 'mine' && !neg) useMine = true; else (neg ? npkgs : pkgs).push(matcher(val)); }
      else if (key === 'level') { const l = LV[val[0].toUpperCase()]; if (l !== undefined) min = Math.max(min, l); }
      else if (key === 'pid') pids.push(val);
      else (neg ? ntexts : texts).push(matcher(val));
    }
    const isMine = n => n === mine || n.startsWith(mine + ':');
    const usesPkg = (useMine && !!mine) || pkgs.length > 0 || npkgs.length > 0;
    const pkgOk = n => {
      if (useMine && mine && !isMine(n)) return false;
      if (pkgs.length && !pkgs.some(f => f(n))) return false;
      return !npkgs.some(f => f(n));
    };
    const test = l => {
      if ((LV[l[3]] || 0) < min) return false;
      if (pids.length && !pids.includes(l[1])) return false;
      if (usesPkg && !pkgOk(pidMap[l[1]] || '')) return false;
      if (tags.length && !tags.some(f => f(l[4]))) return false;
      if (ntags.some(f => f(l[4]))) return false;
      if (texts.length || ntexts.length) {
        const s = l[4] + ' ' + l[5];
        if (!texts.every(f => f(s))) return false;
        if (ntexts.some(f => f(s))) return false;
      }
      return true;
    };
    return { test, usesPkg, pkgOk, waitingForApp: useMine && !mine };
  }

  const hues = {};
  function tagColor(tag) {
    if (hues[tag] === undefined) {
      let h = 0;
      for (let i = 0; i < tag.length; i++) h = (h * 31 + tag.charCodeAt(i)) >>> 0;
      hues[tag] = h % 360;
    }
    return 'hsl(' + hues[tag] + ',55%,var(--tagL))';
  }

  function span(cls, text) {
    const s = document.createElement('span');
    s.className = cls;
    s.textContent = text;
    return s;
  }

  const FRAME = /\(([\w$]+\.(?:java|kt)):(\d+)\)/;
  function messageEl(text) {
    const el = span('m', '');
    const m = FRAME.exec(text);
    if (!m) { el.textContent = text; return el; }
    const before = text.slice(0, m.index + 1);
    const cls = /([\w$.]+)\.[\w$<>]+\($/.exec(before);
    el.append(before);
    const a = document.createElement('a');
    a.textContent = m[1] + ':' + m[2];
    a.dataset.file = m[1];
    a.dataset.line = m[2];
    a.dataset.cls = cls ? cls[1] : '';
    el.append(a, text.slice(m.index + m[0].length - 1));
    return el;
  }

  function row(l) {
    const d = document.createElement('div');
    d.className = 'r L' + l[3];
    const tag = span('g', l[4]);
    tag.style.color = tagColor(l[4]);
    tag.title = l[4];
    const pkg = pidMap[l[1]] || '';
    const k = span('k', pkg);
    k.title = pkg;
    d.append(span('t', l[0]), span('p', l[1] ? l[1] + '-' + l[2] : ''), tag, k, span('l', l[3]), messageEl(l[5]));
    return d;
  }

  const atBottom = () => log.scrollTop + log.clientHeight >= log.scrollHeight - 40;

  function append(lines) {
    const stick = atBottom();
    const frag = document.createDocumentFragment();
    let n = 0;
    const open = fold;
    for (const l of lines) {
      if (!filter.test(l)) continue;
      n++;
      // keep filling a fold box that is already on screen, otherwise build off-screen first
      addRow(open && fold === open && open.box && /^\s*(at |\.\.\. )/.test(l[5]) ? log : frag, l);
    }
    if (!n) return;
    log.appendChild(frag);
    while (log.childElementCount > DOM_MAX) log.firstChild.remove();
    if (stick) log.scrollTop = log.scrollHeight;
  }

  function rerender() {
    const sel = [];
    for (let i = all.length - 1; i >= 0 && sel.length < DOM_MAX; i--) if (filter.test(all[i])) sel.push(all[i]);
    const frag = document.createDocumentFragment();
    fold = null;
    for (let i = sel.length - 1; i >= 0; i--) addRow(frag, sel[i]);
    log.textContent = '';
    log.appendChild(frag);
    log.scrollTop = log.scrollHeight;
    showStatus();
  }

  function showStatus() {
    let s = statusText;
    if (paused) s += '  ·  paused' + (missed ? ' (' + missed + ' new lines)' : '');
    if (filter.waitingForApp) s += '  ·  package:mine has no app yet — run an Android app first';
    else if (mine) s += '  ·  app: ' + mine;
    status.textContent = s;
  }

  let refilterTimer;
  function refilter() {
    clearTimeout(refilterTimer);
    refilterTimer = setTimeout(() => { filter = compile(); save(); showSaved(); rerender(); }, 120);
  }

  q.addEventListener('input', refilter);
  lvl.addEventListener('change', refilter);
  $('pause').addEventListener('click', () => {
    paused = !paused;
    $('pause').textContent = paused ? 'Resume' : 'Pause';
    $('pause').classList.toggle('on', paused);
    if (!paused) { missed = 0; rerender(); } else showStatus();
  });
  $('wrap').addEventListener('click', () => {
    wrap = !wrap;
    document.body.classList.toggle('wrap', wrap);
    $('wrap').classList.toggle('on', wrap);
    save();
  });
  $('fold').classList.toggle('on', folding);
  $('fold').addEventListener('click', () => { folding = !folding; $('fold').classList.toggle('on', folding); save(); rerender(); });
  $('star').addEventListener('click', () => {
    const cur = q.value.trim();
    if (!cur) return;
    saved = saved.includes(cur) ? saved.filter(s => s !== cur) : [...saved, cur];
    save();
    showSaved();
  });
  $('saved').addEventListener('change', () => { if ($('saved').value) { q.value = $('saved').value; refilter(); } });
  $('export').addEventListener('click', () => {
    const out = [];
    for (const l of all) if (filter.test(l)) out.push(l[0] + ' ' + l[1].padStart(5) + ' ' + l[2].padStart(5) + ' ' + l[3] + ' ' + l[4] + ': ' + l[5]);
    vscode.postMessage({ type: 'export', text: out.join('\n') + '\n' });
  });
  showSaved();
  $('end').addEventListener('click', () => { log.scrollTop = log.scrollHeight; });
  $('clear').addEventListener('click', () => vscode.postMessage({ type: 'clear' }));
  $('mine').addEventListener('click', () => {
    q.value = /package:mine/.test(q.value) ? q.value.replace(/\s*package:mine\s*/, ' ').trim() : ('package:mine ' + q.value).trim();
    refilter();
  });
  log.addEventListener('click', e => {
    const t = e.target.closest && e.target.closest('.foldtoggle');
    if (t && t.nextSibling) {
      const open = t.nextSibling.classList.toggle('open');
      t.textContent = (open ? '\u25BE ' : '\u25B8 ') + t.textContent.slice(2);
      return;
    }
    const a = e.target.closest && e.target.closest('a');
    if (a) vscode.postMessage({ type: 'open', file: a.dataset.file, line: Number(a.dataset.line), cls: a.dataset.cls });
  });

  window.addEventListener('message', ev => {
    const msg = ev.data;
    if (msg.type === 'lines') {
      for (const l of msg.lines) {
        if (l[4] === 'ActivityManager') {
          const m = /Start proc (\d+):([^/\s]+)/.exec(l[5]);
          if (m) pidMap[m[1]] = m[2];
        }
        all.push(l);
      }
      if (all.length > MAX) all.splice(0, all.length - MAX + Math.floor(MAX / 10));
      if (paused) { missed += msg.lines.length; showStatus(); } else append(msg.lines);
    } else if (msg.type === 'pids') {
      let relevant = false;
      for (const pid in msg.map) {
        if (pidMap[pid] !== msg.map[pid]) {
          pidMap[pid] = msg.map[pid];
          if (filter.usesPkg && filter.pkgOk(msg.map[pid])) relevant = true;
        }
      }
      if (relevant && !paused) rerender();
    } else if (msg.type === 'app') {
      mine = msg.pkg || '';
      if (msg.focus && !/package:/.test(q.value)) q.value = ('package:mine ' + q.value).trim();
      filter = compile();
      save();
      rerender();
    } else if (msg.type === 'status') {
      statusText = msg.text;
      showStatus();
    } else if (msg.type === 'clear') {
      all = [];
      missed = 0;
      fold = null;
      log.textContent = '';
      showStatus();
    } else if (msg.type === 'reset') {
      all = [];
      pidMap = {};
      missed = 0;
      fold = null;
      log.textContent = '';
    } else if (msg.type === 'config') {
      MAX = msg.maxLines || MAX;
    }
  });

  showStatus();
  vscode.postMessage({ type: 'ready' });
})();
