(function () {
  const vscode = acquireVsCodeApi();
  const $ = id => document.getElementById(id);
  let current = null, offset = 0, page = 0, count = 0;

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  function openTable(name, off) {
    current = name;
    $('info').textContent = 'Loading…';
    vscode.postMessage({ type: 'table', name, offset: off || 0 });
    for (const n of $('tables').children) n.classList.toggle('sel', n.dataset.name === name);
  }

  function runSql() {
    const sql = $('sql').value.trim();
    if (!sql) return;
    current = null;
    for (const n of $('tables').children) n.classList.remove('sel');
    $('info').textContent = 'Running…';
    vscode.postMessage({ type: 'sql', sql });
  }

  $('run').addEventListener('click', runSql);
  $('sql').addEventListener('keydown', e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); runSql(); } });
  $('pull').addEventListener('click', () => { $('info').textContent = 'Copying from device…'; vscode.postMessage({ type: 'pull' }); });
  $('prev').addEventListener('click', () => current && openTable(current, Math.max(0, offset - page)));
  $('next').addEventListener('click', () => current && openTable(current, offset + page));

  window.addEventListener('message', ev => {
    const m = ev.data;
    if (m.type === 'tables') {
      $('dbname').textContent = m.db;
      $('dbname').title = m.app;
      const box = $('tables');
      box.textContent = '';
      for (const t of m.tables) {
        const row = el('div', 'tbl');
        row.dataset.name = t.name;
        row.append(el('span', 'tn', t.name + (t.view ? ' (view)' : '')), el('span', 'tc', t.rows === undefined ? '' : String(t.rows)));
        row.addEventListener('click', () => openTable(t.name, 0));
        box.append(row);
      }
      if (!m.tables.length) $('info').textContent = 'This database has no tables.';
      else if (current && m.tables.some(t => t.name === current)) openTable(current, offset);
      else openTable(m.tables[0].name, 0);
    } else if (m.type === 'rows') {
      offset = m.offset; page = m.page; count = m.rows.length;
      const table = el('table');
      const head = el('tr');
      head.append(el('th', 'n', '#'));
      for (const c of m.columns) {
        const th = el('th', c.pk ? 'pk' : '', c.name);
        if (c.type) th.append(el('small', '', ' ' + c.type.toLowerCase()));
        head.append(th);
      }
      table.append(head);
      m.rows.forEach((r, i) => {
        const tr = el('tr');
        tr.append(el('td', 'n', String(m.offset + i + 1)));
        for (const c of m.columns) {
          const v = r[c.name];
          const td = el('td', v === null ? 'null' : typeof v === 'number' ? 'num' : '', v === null ? 'NULL' : String(v));
          td.title = v === null ? '' : String(v);
          tr.append(td);
        }
        table.append(tr);
      });
      $('grid').textContent = '';
      $('grid').append(table);
      $('info').className = '';
      $('info').textContent = m.table
        ? `${m.title} — rows ${count ? m.offset + 1 : 0}–${m.offset + count}`
        : `${m.title} — ${m.total} row${m.total === 1 ? '' : 's'}${m.total > count ? ` (showing the first ${count})` : ''}`;
      $('pager').style.display = m.table ? 'flex' : 'none';
      $('prev').disabled = !m.table || m.offset === 0;
      $('next').disabled = !m.table || count < m.page;
      $('page').textContent = m.table ? `page ${Math.floor(m.offset / m.page) + 1}` : '';
    } else if (m.type === 'error') {
      $('info').className = 'err';
      $('info').textContent = m.message;
    }
  });

  vscode.postMessage({ type: 'ready' });
})();
