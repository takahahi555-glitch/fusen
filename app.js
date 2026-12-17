/* 営業所の付箋 */
(function () {
  'use strict';

  const CFG = window.FUSEN_CONFIG || {};
  const DEMO = !CFG.apiUrl;
  const COLORS = { blue: '青', green: '緑', amber: '黄', pink: 'ピンク', purple: '紫', teal: '青緑', coral: 'オレンジ', gray: '灰' };
  const DEFAULT_SETTINGS = {
    members: [],
    cats: [{ name: '車両', color: 'blue' }, { name: '伝言', color: 'amber' }, { name: '社外', color: 'purple' }, { name: 'メモ', color: 'teal' }],
    keepDays: 30
  };
  const SYNC_MS = 20000;
  // 「取り込み」ボタンを出す人（ほかの人の画面には出ない）
  const IMPORT_USERS = ['高橋'];
  const IMPORT_MAX = 50;

  // ---------- 小さな道具 ----------
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  };
  const load = (k, d) => { try { const v = JSON.parse(localStorage.getItem(k)); return v == null ? d : v; } catch (e) { return d; } };
  const save = (k, v) => localStorage.setItem(k, JSON.stringify(v));
  const pad = (n) => String(n).padStart(2, '0');
  const ymd = (d) => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  const today = () => ymd(new Date());
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const md = (s) => { const p = s.split('-'); return Number(p[1]) + '/' + Number(p[2]); };
  const fmtTime = (iso) => {
    if (!iso) return '';
    const d = new Date(iso);
    if (isNaN(d)) return '';
    return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + d.getHours() + ':' + pad(d.getMinutes());
  };
  const daysAgo = (iso) => {
    const d = new Date(iso);
    if (isNaN(d)) return 0;
    const a = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    const n = new Date(); const b = new Date(n.getFullYear(), n.getMonth(), n.getDate());
    return Math.round((b - a) / 86400000);
  };
  let toastTimer;
  function toast(msg) {
    const t = $('toast');
    t.textContent = msg; t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, 2500);
  }

  // ---------- 状態 ----------
  let auth = load('fusen.auth', null);          // {pass, name}
  let settings = load('fusen.settings', DEFAULT_SETTINGS);
  let notes = load('fusen.notes', {});           // id -> note
  let pending = load('fusen.pending', {});       // id -> note（まだ送れていないもの）
  let view = load('fusen.view', 'all');
  let quickId = null;
  let quickTimer = null;
  let editingId = null;
  let syncing = false;
  let lastSyncOk = true;

  function persist() {
    save('fusen.notes', notes);
    save('fusen.pending', pending);
    save('fusen.settings', settings);
  }

  // ---------- サーバーとのやりとり ----------
  async function api(req) {
    if (DEMO) return demoApi(req);
    const res = await fetch(CFG.apiUrl, { method: 'POST', body: JSON.stringify(req), redirect: 'follow' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return res.json();
  }

  // お試しモード：サーバーの代わりに、この端末の中だけで動く
  function demoApi(req) {
    const db = load('fusen.demo', { settings: DEFAULT_SETTINGS, notes: {} });
    const now = new Date().toISOString();
    const name = String(req.name || '').trim();
    let out;
    if (req.action === 'login') out = { ok: true, settings: db.settings };
    else if (!name) out = { ok: false, error: 'no_name' };
    else if (req.action === 'sync') {
      const limit = Date.now() - db.settings.keepDays * 86400000;
      Object.keys(db.notes).forEach((id) => {
        const o = db.notes[id];
        if (o.removed && o.removedAt && new Date(o.removedAt).getTime() < limit) delete db.notes[id];
      });
      out = { ok: true, serverTime: now, settings: db.settings,
        notes: Object.values(db.notes).filter((o) => o.scope === 'shared' || o.owner === name) };
    } else if (req.action === 'save') {
      const cur = db.notes[req.note.id];
      if (cur && cur.scope !== 'shared' && cur.owner !== name) out = { ok: false, error: 'not_yours' };
      else {
        const o = Object.assign({}, req.note);
        if (o.scope !== 'shared') o.scope = 'me';
        o.owner = !cur || (o.scope === 'me' && cur.scope === 'shared') ? name : cur.owner;
        if (!cur) { o.createdBy = name; o.createdAt = o.createdAt || now; }
        else { o.createdBy = cur.createdBy; o.createdAt = cur.createdAt; }
        o.updatedAt = now; o.updatedBy = name;
        db.notes[o.id] = o;
        out = { ok: true, note: o };
      }
    } else if (req.action === 'settings') {
      db.settings = Object.assign({}, db.settings, req.settings);
      out = { ok: true, settings: db.settings };
    } else out = { ok: false, error: 'unknown_action' };
    save('fusen.demo', db);
    return Promise.resolve(JSON.parse(JSON.stringify(out)));
  }

  function setDot() {
    const d = $('syncDot');
    d.className = 'dot';
    if (DEMO) { d.classList.add('demo'); d.title = 'お試しモード（この端末だけに保存）'; return; }
    const n = Object.keys(pending).length;
    if (syncing || n) { d.classList.add('busy'); d.title = n ? '保存待ち ' + n + '件' : '保存中'; }
    else if (!lastSyncOk) { d.classList.add('off'); d.title = 'つながっていません（あとで自動で保存します）'; }
    else d.title = '保存済み';
  }

  async function flush() {
    const ids = Object.keys(pending);
    for (const id of ids) {
      const n = pending[id];
      try {
        const r = await api({ action: 'save', pass: auth.pass, name: auth.name, note: n });
        if (r.ok) {
          // 送っている間に、さらに変更されていなければ確定
          if (pending[id] === n) { delete pending[id]; notes[id] = r.note; }
        } else if (r.error === 'bad_pass') { return logoutForBadPass(); }
        else { delete pending[id]; toast('保存できませんでした：' + r.error); }
        lastSyncOk = true;
      } catch (e) {
        lastSyncOk = false;
        break;
      }
    }
    persist();
    setDot();
  }

  async function sync() {
    if (!auth || syncing) return;
    syncing = true; setDot();
    try {
      await flush();
      const r = await api({ action: 'sync', pass: auth.pass, name: auth.name });
      if (r.ok) {
        const next = {};
        r.notes.forEach((o) => { next[o.id] = o; });
        Object.keys(pending).forEach((id) => { next[id] = pending[id]; });
        notes = next;
        settings = r.settings || settings;
        lastSyncOk = true;
        persist();
        render();
      } else if (r.error === 'bad_pass') logoutForBadPass();
    } catch (e) {
      lastSyncOk = false;
    } finally {
      syncing = false;
      setDot();
    }
  }

  function logoutForBadPass() {
    auth = null;
    localStorage.removeItem('fusen.auth');
    toast('合言葉が変わりました。入り直してください。');
    openLogin();
  }

  // 付箋を変えたら、すぐ画面に出してから裏で保存する
  function put(note) {
    note.updatedAt = new Date().toISOString();
    notes[note.id] = note;
    pending[note.id] = note;
    persist();
    render();
    flush().then(() => render());
  }

  // ---------- 付箋の作成 ----------
  function create(text) {
    text = String(text || '').trim();
    if (!text) return;
    const n = {
      id: uid(), text, cat: '', urgent: false, dueDate: '', dueTime: '',
      scope: view === 'shared' ? 'shared' : 'me', owner: auth.name,
      createdAt: new Date().toISOString(), createdBy: auth.name,
      done: false, doneAt: '', doneBy: '', removed: false, removedAt: '', removedBy: ''
    };
    put(n);
    showQuick(n.id);
  }

  // ---------- 表示 ----------
  function catColor(name) {
    const c = settings.cats.find((x) => x.name === name);
    return c ? c.color : 'gray';
  }

  function dueInfo(n) {
    if (!n.dueDate && !n.dueTime) return null;
    const date = n.dueDate || today();
    const t = today();
    let label = date === t ? '今日' : md(date);
    if (n.dueTime) label += ' ' + n.dueTime;
    else if (date === t) label = '今日中';
    let over = false;
    if (!n.done) {
      if (date < t) over = true;
      else if (date === t && n.dueTime) {
        const now = new Date();
        over = n.dueTime < pad(now.getHours()) + ':' + pad(now.getMinutes());
      }
    }
    return { label: '〜' + label, over };
  }

  const STRIKE_MS = 300;
  const HOLD_MS = 900; // 線を引いたあと少し見せてから、済みの場所（下）へ移す
  let justDone = null; // { id, at }
  function sortKey(n) {
    const d = n.dueDate || (n.dueTime ? today() : '9999-99-99');
    // 済にした直後は、線が引き終わるまで元の場所に置いておく（すぐ下へ移ると動きが見えないため）
    const holding = justDone && justDone.id === n.id && Date.now() - justDone.at < HOLD_MS;
    return [n.done && !holding ? 1 : 0, n.urgent ? 0 : 1, d + ' ' + (n.dueTime || '99:99')];
  }
  function compare(a, b) {
    const ka = sortKey(a), kb = sortKey(b);
    for (let i = 0; i < ka.length; i++) {
      if (ka[i] < kb[i]) return -1;
      if (ka[i] > kb[i]) return 1;
    }
    return (b.createdAt || '').localeCompare(a.createdAt || '');
  }

  function visibleNotes() {
    return Object.values(notes).filter((n) => {
      if (n.removed) return false;
      if (view === 'me') return n.scope !== 'shared';
      if (view === 'shared') return n.scope === 'shared';
      return true;
    }).sort(compare);
  }

  function render() {
    document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('on', b.dataset.view === view));
    $('btnImport').hidden = !canImport();
    $('meName').textContent = auth ? auth.name + ' さん' + (DEMO ? '（お試し）' : '') : '';
    const list = $('list');
    const items = visibleNotes();
    list.replaceChildren(...items.map(noteEl));
    $('empty').hidden = items.length > 0;
    if (quickId) refreshQuick();
  }

  function noteEl(n) {
    const box = el('div', 'note c-' + catColor(n.cat));
    if (n.urgent) box.classList.add('urgent');
    if (n.done) box.classList.add('done');
    // 動きの途中で画面が描き直されても、続きから動くようにする（最初からやり直さない）
    const since = justDone && justDone.id === n.id && n.done ? Date.now() - justDone.at : -1;
    if (since >= 0 && since < STRIKE_MS) {
      box.classList.add('just-done');
      box.style.setProperty('--strike-delay', -since + 'ms');
    }
    if (pending[n.id]) box.classList.add('pending');
    box.title = '入れた時刻：' + fmtTime(n.createdAt) + (n.createdBy ? '（' + n.createdBy + '）' : '');

    const ck = el('button', 'ck', n.done ? '✓' : '');
    ck.type = 'button';
    ck.title = n.done ? '未完了に戻す' : '完了にする';
    ck.addEventListener('click', (e) => { e.stopPropagation(); toggleDone(n.id); });
    box.appendChild(ck);

    const body = el('div', 'body');
    const txt = el('div', 'txt');
    txt.appendChild(el('span', 'txt-in', n.text)); // 済の線はこの中の文字に引く
    body.appendChild(txt);
    const tags = el('div', 'tags');
    if (n.urgent) tags.appendChild(el('span', 'tag urgent', '急ぎ'));
    const due = dueInfo(n);
    if (due) {
      const dt = el('span', 'tag' + (due.over ? ' over' : ''), due.label);
      if (due.over) dt.appendChild(overMarkScreen()); // 期限切れは日付のすぐ右に警告の印
      tags.appendChild(dt);
    }
    if (n.cat) tags.appendChild(el('span', 'tag', n.cat));
    if (n.scope === 'shared' && view !== 'shared') tags.appendChild(el('span', 'tag', '共有'));
    if (n.scope === 'shared' && n.createdBy && n.createdBy !== auth.name) tags.appendChild(el('span', 'tag', n.createdBy));
    const ago = daysAgo(n.createdAt);
    if (!n.done && ago > 0) tags.appendChild(el('span', 'tag', ago === 1 ? '昨日から' : ago + '日前から'));
    body.appendChild(tags);
    box.appendChild(body);

    if (n.done) {
      const rm = el('button', 'rm', '✕');
      rm.type = 'button';
      rm.title = '削除（' + settings.keepDays + '日間は履歴から戻せます）';
      rm.addEventListener('click', (e) => { e.stopPropagation(); removeNote(n.id); });
      box.appendChild(rm);
    }
    box.appendChild(el('span', 'when', '入れた時刻 ' + fmtTime(n.createdAt)));
    box.addEventListener('click', () => openEdit(n.id));
    return box;
  }

  // 済にした直後の付箋だけ、文字に線が引かれる動き（CSSのアニメーション、0.3秒）を付ける
  function toggleDone(id) {
    const n = Object.assign({}, notes[id]);
    n.done = !n.done;
    justDone = n.done ? { id, at: Date.now() } : null;
    if (n.done) {
      const mark = justDone;
      setTimeout(() => { if (justDone === mark) { justDone = null; render(); } }, HOLD_MS);
    }
    n.doneAt = n.done ? new Date().toISOString() : '';
    n.doneBy = n.done ? auth.name : '';
    put(n);
  }

  function removeNote(id) {
    const n = Object.assign({}, notes[id]);
    n.removed = true;
    n.removedAt = new Date().toISOString();
    n.removedBy = auth.name;
    if (quickId === id) hideQuick();
    put(n);
    toast('削除しました（' + settings.keepDays + '日間は履歴から戻せます）');
  }

  // ---------- 作った直後の選択 ----------
  // 声や文字で入れた直後の欄。付箋はもう保存済みで、ここで文字・分類などを直して「OK」で閉じる。
  // 勝手には消えない（いつ終わったか分かりにくいので）。次の付箋を入れたらその付箋に替わる。
  function showQuick(id) {
    if (quickId && quickId !== id) commitQuickText();
    const changed = quickId !== id;
    quickId = id;
    $('quick').hidden = false;
    if (changed && notes[id]) $('quickText').value = notes[id].text; // 新しい付箋の文字に入れ替える
    refreshQuick();
  }
  function bumpQuick() {}
  function hideQuick() {
    if (document.activeElement === $('quickText')) $('quickText').blur();
    quickId = null;
    clearTimeout(quickTimer);
    $('quick').hidden = true;
  }
  // 欄で直した文字を付箋に入れる（変わっていなければ何もしない）
  function commitQuickText() {
    const n = notes[quickId];
    if (!n) return;
    const t = $('quickText').value.trim();
    if (t && t !== n.text) put(Object.assign({}, n, { text: t }));
  }
  function refreshQuick() {
    const n = notes[quickId];
    if (!n || n.removed) return hideQuick();
    if (document.activeElement !== $('quickText')) $('quickText').value = n.text; // 直している途中は上書きしない
    const cats = $('quickCats');
    cats.replaceChildren(...settings.cats.map((c) => {
      const b = el('button', 'chip c-' + c.color + (n.cat === c.name ? ' on' : ''), c.name);
      b.type = 'button';
      b.addEventListener('click', () => quickSet({ cat: n.cat === c.name ? '' : c.name }));
      return b;
    }));
    $('quickUrgent').classList.toggle('on', !!n.urgent);
    $('quickToday').classList.toggle('on', n.dueDate === today() && !n.dueTime);
    $('quickTime').value = n.dueTime || '';
    // 自分用／共有の切り替え（高橋さん 12/16：どちらにしたか一目で分かるように）
    $('quickScope').querySelectorAll('button').forEach((btn) => {
      const on = (n.scope === 'shared' ? 'shared' : 'me') === btn.dataset.scope;
      btn.classList.toggle('on', on);
      btn.setAttribute('aria-checked', on ? 'true' : 'false');
    });
  }
  function quickSet(patch) {
    if (!quickId || !notes[quickId]) return;
    put(Object.assign({}, notes[quickId], patch));
    bumpQuick();
  }

  // ---------- 編集 ----------
  let edCat = '';
  function openEdit(id) {
    const n = notes[id];
    if (!n) return;
    editingId = id;
    $('edText').value = n.text;
    edCat = n.cat || '';
    drawEdCats();
    $('edUrgent').checked = !!n.urgent;
    document.querySelectorAll('input[name=edScope]').forEach((r) => { r.checked = r.value === (n.scope === 'shared' ? 'shared' : 'me'); });
    $('edDate').value = n.dueDate || '';
    $('edTime').value = n.dueTime || '';
    const info = $('edInfo');
    info.replaceChildren();
    const line = (s) => info.appendChild(el('div', '', s));
    line('入れた時刻：' + fmtTime(n.createdAt) + '　' + (n.createdBy || ''));
    if (n.done) line('完了：' + fmtTime(n.doneAt) + '　' + (n.doneBy || ''));
    if (n.updatedBy && n.updatedAt && n.updatedAt !== n.createdAt) line('最後に変えた人：' + n.updatedBy + '（' + fmtTime(n.updatedAt) + '）');
    $('edRemove').textContent = '削除';
    $('dlgEdit').showModal();
  }
  function drawEdCats() {
    $('edCats').replaceChildren(...[{ name: '', color: 'gray', label: 'なし' }].concat(settings.cats).map((c) => {
      const b = el('button', 'chip c-' + c.color + (edCat === c.name ? ' on' : ''), c.label || c.name);
      b.type = 'button';
      b.addEventListener('click', () => { edCat = c.name; drawEdCats(); });
      return b;
    }));
  }
  function saveEdit() {
    const n = notes[editingId];
    if (!n) return;
    const text = $('edText').value.trim();
    if (!text) { toast('内容が空です'); return false; }
    const scope = (document.querySelector('input[name=edScope]:checked') || {}).value || 'me';
    put(Object.assign({}, n, {
      text, cat: edCat, urgent: $('edUrgent').checked, scope,
      dueDate: $('edDate').value, dueTime: $('edTime').value
    }));
    return true;
  }

  // ---------- 履歴 ----------
  function openHistory() {
    const items = Object.values(notes).filter((n) => n.removed)
      .sort((a, b) => (b.removedAt || '').localeCompare(a.removedAt || ''));
    $('histNote').textContent = '削除してから ' + settings.keepDays + ' 日間は「元に戻す」で戻せます。それを過ぎると自動でなくなります。';
    const box = $('histList');
    box.replaceChildren();
    if (!items.length) box.appendChild(el('p', 'small', 'まだありません。'));
    let day = '';
    items.forEach((n) => {
      const d = n.removedAt ? new Date(n.removedAt) : null;
      const key = d ? (d.getMonth() + 1) + '月' + d.getDate() + '日' : '日付なし';
      if (key !== day) { day = key; box.appendChild(el('div', 'hist-day', key)); }
      const row = el('div', 'hist-item c-' + catColor(n.cat));
      const t = el('div', 't');
      t.appendChild(el('div', '', n.text));
      t.appendChild(el('div', 'who', [
        n.doneBy ? '完了 ' + n.doneBy : '',
        n.removedBy ? '削除した人 ' + n.removedBy : '',
        n.scope === 'shared' ? '共有' : '自分用'
      ].filter(Boolean).join('・')));
      row.appendChild(t);
      const back = el('button', '', '元に戻す');
      back.type = 'button';
      back.addEventListener('click', () => {
        put(Object.assign({}, n, { removed: false, removedAt: '', removedBy: '' }));
        openHistory();
        toast('付箋を戻しました');
      });
      row.appendChild(back);
      box.appendChild(row);
    });
    if (!$('dlgHistory').open) $('dlgHistory').showModal();
  }

  // ---------- 設定 ----------
  // ---------- 取り込み（一覧をまとめて付箋にする） ----------
  function canImport() { return !!auth && IMPORT_USERS.indexOf(auth.name) >= 0; }
  function importLines(text) {
    return String(text || '').split(/\r?\n/)
      .map((l) => l.replace(/^\s*(?:[・•●○◯□■☐☑✓✔＊*\-－ー–—]+|[0-9０-９]+[.．、)）]|[(（][0-9０-９]+[)）])\s*/, '').trim())
      .filter((l) => l);
  }
  function importCount() {
    const n = importLines($('impText').value).length;
    $('impCount').textContent = n ? n + '枚の付箋になります' + (n > IMPORT_MAX ? '（多すぎます。' + IMPORT_MAX + '枚までにしてください）' : '') : '';
    $('impOk').disabled = !n || n > IMPORT_MAX;
  }
  function openImport() {
    if (!canImport()) return;
    $('impText').value = '';
    importCount();
    $('dlgImport').showModal();
    $('impText').focus();
  }
  function doImport() {
    const lines = importLines($('impText').value);
    if (!lines.length || lines.length > IMPORT_MAX) return false;
    const scope = (document.querySelector('input[name=impScope]:checked') || {}).value === 'shared' ? 'shared' : 'me';
    const dueDate = $('impToday').checked ? today() : '';
    const base = Date.now();
    lines.forEach((text, i) => {
      // 並び順が一覧と同じになるよう、作った時刻を少しずつずらす
      const at = new Date(base - i).toISOString();
      const n = {
        id: uid() + i, text, cat: '', urgent: false, dueDate, dueTime: '',
        scope, owner: auth.name, createdAt: at, createdBy: auth.name, updatedAt: at,
        done: false, doneAt: '', doneBy: '', removed: false, removedAt: '', removedBy: ''
      };
      notes[n.id] = n;
      pending[n.id] = n;
    });
    persist();
    render();
    flush().then(() => render());
    toast(lines.length + '枚の付箋を入れました');
    return true;
  }

  // ---------- A4印刷 ----------
  // いま表示している付箋（全部・自分・共有）を、A4縦の一覧にして印刷する。
  const VIEW_LABEL = { all: '全部', me: '自分', shared: '共有' };
  // 分類の印（印刷用、白黒でも形で見分ける）。車両=車、人=人（塗りつぶし）、伝言=吹き出し、社外=電話。
  // 前の名前「連絡」は吹き出し。それ以外の分類は、設定で選んだ色ごとに決まった形（下の SHAPE_SVG）
  const ICON_SVG = {
    // メモ：ノートに鉛筆（高橋さん 12/16）
    memo: '<svg viewBox="0 0 15 12" width="15" height="12" aria-hidden="true"><rect x="1" y="1.2" width="8.2" height="10" rx=".6" fill="none" stroke="#000" stroke-width="1.2"/><path d="M2.8 4.2h4.6M2.8 6.4h4.6M2.8 8.6h3" stroke="#000" stroke-width="1"/><path d="M13.1 .9l1.3 1.3-5.6 5.6-1.9.6.6-1.9z" fill="#000" stroke="#fff" stroke-width=".6" stroke-linejoin="round"/></svg>',
    car: '<svg viewBox="0 0 16 12" width="14" height="11" aria-hidden="true"><path d="M1 2h8v7H1z M9 4.5h3.5L15 7v2H9z" fill="none" stroke="#000" stroke-width="1.3" stroke-linejoin="round"/><circle cx="4" cy="10" r="1.6" fill="#000"/><circle cx="12" cy="10" r="1.6" fill="#000"/></svg>',
    person: '<svg viewBox="0 0 12 12" width="11" height="11" aria-hidden="true"><circle cx="6" cy="3.2" r="2.3" fill="#000"/><path d="M1.5 11.5c0-3 2-4.6 4.5-4.6s4.5 1.6 4.5 4.6z" fill="#000"/></svg>',
    talk: '<svg viewBox="0 0 14 12" width="13" height="11" aria-hidden="true"><path d="M1.5 1.5h11v6.5H6L3 10.8V8H1.5z" fill="none" stroke="#000" stroke-width="1.3" stroke-linejoin="round"/></svg>',
    phone: '<svg viewBox="0 0 12 12" width="11" height="11" aria-hidden="true"><path d="M2.2 1h2.3l1 2.6-1.4 1A6.5 6.5 0 0 0 7.4 7.9l1-1.4 2.6 1v2.3c0 .7-.6 1.2-1.3 1.2A8.7 8.7 0 0 1 1 2.3C1 1.6 1.5 1 2.2 1z" fill="#000"/></svg>',
  };
  const SHAPE_SVG = {
    blue: '<rect x="1.5" y="1.5" width="9" height="9" fill="#000"/>',
    green: '<path d="M6 1L11 10.5H1z" fill="#000"/>',
    amber: '<path d="M6 .8L11.2 6 6 11.2.8 6z" fill="#000"/>',
    pink: '<rect x="1.8" y="1.8" width="8.4" height="8.4" fill="none" stroke="#000" stroke-width="1.3"/>',
    purple: '<path d="M6 1.6l4.3 8.4H1.7z" fill="none" stroke="#000" stroke-width="1.3" stroke-linejoin="round"/>',
    teal: '<path d="M6 1.2L10.8 6 6 10.8 1.2 6z" fill="none" stroke="#000" stroke-width="1.3" stroke-linejoin="round"/>',
    coral: '<path d="M6 .6l1.6 3.6 3.9.4-2.9 2.6.8 3.8L6 9 2.6 11l.8-3.8L.5 4.6l3.9-.4z" fill="#000"/>',
    gray: '<circle cx="6" cy="6" r="4.2" fill="none" stroke="#000" stroke-width="1.5"/>',
  };
  function catIcon(name) {
    if (/車/.test(name)) return ICON_SVG.car;
    if (/人/.test(name)) return ICON_SVG.person;
    if (/社外/.test(name)) return ICON_SVG.phone;
    if (/伝言|連絡/.test(name)) return ICON_SVG.talk;
    if (/メモ/.test(name)) return ICON_SVG.memo;
    return '<svg viewBox="0 0 12 12" width="11" height="11" aria-hidden="true">' + (SHAPE_SVG[catColor(name)] || SHAPE_SVG.gray) + '</svg>';
  }
  // 期限切れの警告の印：黒い三角に白抜きの「!」。表の中でいちばん目立つ太さ・大きさにする
  const OVER_SVG = '<svg viewBox="0 0 16 14" width="17" height="15" aria-hidden="true"><path d="M8 .6L15.6 13.4H.4z" fill="#000" stroke="#000" stroke-width="1" stroke-linejoin="round"/><rect x="7" y="4.4" width="2" height="5" rx=".6" fill="#fff"/><circle cx="8" cy="11.3" r="1.1" fill="#fff"/></svg>';
  function overMark() {
    const m = el('span', 'p-overmark');
    m.title = '期限切れ';
    m.innerHTML = OVER_SVG;
    return m;
  }
  // 画面用：同じ形の印を、濃い赤の札の上で見えるよう白い三角・赤い「!」で描く（高橋さん 12/15）
  const OVER_SVG_SCREEN = OVER_SVG.replace(/fill="#000" stroke="#000"/, 'fill="#fff" stroke="#fff"').replace(/fill="#fff"\/>/, 'fill="#791f1f"/>').replace(/r="1.1" fill="#fff"/, 'r="1.1" fill="#791f1f"');
  function overMarkScreen() {
    const m = el('span', 'over-mark');
    m.title = '期限切れ';
    m.innerHTML = OVER_SVG_SCREEN;
    return m;
  }
  function catMark(name) {
    const m = el('span', 'p-catmark');
    m.title = name;
    m.innerHTML = catIcon(name); // 決まった形の小さな絵（外から読み込まない）
    return m;
  }


  function printNotes() {
    // 「済も印刷」にチェックがないときは、済みの付箋は印刷しない（最初はチェックなし）
    const withDone = $('printDone').checked;
    const items = visibleNotes().filter((n) => withDone || !n.done);
    if (!items.length) { toast('印刷する付箋がありません'); return; }
    const now = new Date();
    const area = $('printArea');
    area.replaceChildren();

    const head = el('div', 'p-head');
    head.appendChild(el('div', 'p-title', '営業所の付箋（' + (VIEW_LABEL[view] || '全部') + '）'));
    head.appendChild(el('div', 'p-meta',
      now.getFullYear() + '年' + (now.getMonth() + 1) + '月' + now.getDate() + '日 ' +
      pad(now.getHours()) + ':' + pad(now.getMinutes()) + ' 印刷' +
      (auth ? '　' + auth.name : '')));
    area.appendChild(head);
    // 印の見方（期限切れの印と、設定にある分類それぞれ）
    const legend = el('div', 'p-legend');
    legend.append(overMark(), el('span', 'p-legend-over', '期限切れ'), el('b', 'p-legend-bold', '太字'), el('span', '', '＝急ぎ'));
    legend.appendChild(el('span', 'p-legend-sep', '｜'));
    settings.cats.forEach((c) => { if (c.name) legend.append(catMark(c.name), el('span', '', c.name)); });
    area.appendChild(legend);

    // 紙の並び順：①区分（共有が上、自分用が下）②その中で急ぎを一番上 ③期限があるものを上に、期限切れが先頭、
    // あとは期限が近い順 ④期限のないものはその下で、画面と同じ順（急ぎの中でも同じ並べ方）
    const dueKey = (n) => (n.dueDate || n.dueTime) ? (n.dueDate || today()) + ' ' + (n.dueTime || '99:99') : '';
    const printOrder = (a, b) => {
      const sa = a.scope === 'shared' ? 0 : 1, sb = b.scope === 'shared' ? 0 : 1;
      if (sa !== sb) return sa - sb;
      if (!!a.urgent !== !!b.urgent) return a.urgent ? -1 : 1; // 急ぎが一番上
      const da = dueKey(a), db = dueKey(b);
      if (!!da !== !!db) return da ? -1 : 1;
      const oa = !!(dueInfo(a) || {}).over, ob = !!(dueInfo(b) || {}).over;
      if (oa !== ob) return oa ? -1 : 1; // 期限切れが一番上
      if (da !== db) return da < db ? -1 : 1;
      return compare(a, b);
    };
    const byScope = (list) => list.slice().sort(printOrder);
    const open = byScope(items.filter((n) => !n.done));
    const done = byScope(items.filter((n) => n.done));
    // 件数が多くて1列ではA4縦1枚に入りきらないときは、左右2列にする（高橋さん 12/15）
    const twoCol = estHeight(open, 1) + estHeight(done, 1) + (done.length ? 12 : 0) > PAGE_FIRST_MM;
    area.classList.toggle('p-two', twoCol);
    if (open.length) area.appendChild(printTable('まだの付箋（' + open.length + '件）', open, twoCol));
    if (done.length) area.appendChild(printTable('済み（' + done.length + '件）', done, twoCol));

    // 印刷用の中身は印刷のときだけ見える（style.css の @media print）
    window.print();
  }
  // 紙の高さの見積もり（mm）。A4縦の印刷できる高さ約273mmから、見出しと印の見方の分を引いた目安
  const PAGE_FIRST_MM = 228, PAGE_NEXT_MM = 258;
  // 1枚の付箋の行の高さの見積もり（mm）。cols=1 は1列、2 は左右2列のとき（内容の欄が狭くなる）
  function estRowMm(n, cols) {
    const perLine = cols === 2 ? 14 : 32;            // 内容の欄に1行で入るおおよその文字数
    const marks = 2 + (n.urgent ? 3 : 0) + (dueInfo(n) && dueInfo(n).over ? 1 : 0); // 先頭の印の分
    const textLines = Math.max(1, Math.ceil(((n.text || '').length + marks) / perLine));
    const sideLines = (dueInfo(n) && dueInfo(n).over ? 3 : 2) + (n.done && n.doneBy ? 1 : 0); // 期限・入れた人の欄
    const lineMm = cols === 2 ? 4.0 : 5.6, sideMm = cols === 2 ? 3.6 : 4.2;
    return Math.max(textLines * lineMm, sideLines * sideMm) + (cols === 2 ? 3.0 : 3.6);
  }
  function estHeight(list, cols) {
    if (!list.length) return 0;
    return 16 + list.reduce((t, n) => t + estRowMm(n, cols), 0); // 16 = 小見出しと表の見出し
  }

  function printTable(title, list, twoCol) {
    const wrap = el('section', 'p-sec');
    wrap.appendChild(el('h2', 'p-sub', title));
    if (!twoCol) { wrap.appendChild(buildTable(list)); return wrap; }
    // 左右2列：上から順に左の列を埋め、入りきらなくなったら右の列、次のページへと続ける
    const cols = [];
    let cur = [], used = 0, cap = PAGE_FIRST_MM - 10;
    list.forEach((n) => {
      const h = estRowMm(n, 2);
      if (cur.length && used + h > cap) { cols.push(cur); cur = []; used = 0; if (cols.length % 2 === 0) cap = PAGE_NEXT_MM - 10; }
      cur.push(n); used += h;
    });
    if (cur.length) cols.push(cur);
    for (let i = 0; i < cols.length; i += 2) {
      // 左右の入れ物は表の形（どのブラウザでも半分ずつの幅で並ぶ）
      const pair = el('div', 'p-cols');
      [cols[i], cols[i + 1]].forEach((c) => {
        const cell = el('div', 'p-col');
        if (c) cell.appendChild(buildTable(c));
        pair.appendChild(cell);
      });
      wrap.appendChild(pair);
    }
    return wrap;
  }

  function buildTable(list) {
    const table = el('table', 'p-table');
    const thead = el('thead');
    const hr = el('tr');
    // 列の並び（高橋さん 12/15）：チェック・内容・期限・入れた人。区分と分類は列にせず、内容の先頭に印で出す
    ['', '内容', '期限・予定', '入れた人'].forEach((h) => hr.appendChild(el('th', '', h)));
    thead.appendChild(hr);
    table.appendChild(thead);
    const tb = el('tbody');
    let prevTr = null, prevShared = false;
    list.forEach((n) => {
      const tr = el('tr', n.done ? 'p-done' : '');
      // 共有と自分用の境目に二重線を引く（共有の最後の行の下）
      const shared = n.scope === 'shared';
      if (prevTr && prevShared && !shared) prevTr.classList.add('p-split');
      prevTr = tr; prevShared = shared;
      tr.appendChild(el('td', 'p-ck', n.done ? '☑' : '☐'));
      // 内容：先頭に分類の印、そのあと文（区分の印・急ぎの印は出さない。並び順と二重線は残す：高橋さん 12/15）
      const txt = el('td', 'p-txt');
      const due = dueInfo(n);
      if (n.cat) txt.appendChild(catMark(n.cat));
      txt.appendChild(el('span', 'p-text' + (n.urgent ? ' p-urgent-txt' : ''), n.text || '')); // 急ぎは文字を太字に（高橋さん 12/15）
      tr.appendChild(txt);
      // 紙はあとで見るので「今日」ではなく日付で書く。期限切れは文字ではなく、日付のすぐ右に警告の印（高橋さん 12/15）
      const dueTd = el('td', 'p-due' + (due && due.over ? ' p-over' : ''));
      if (due) {
        dueTd.appendChild(document.createTextNode(md(n.dueDate || today())));
        if (due.over) dueTd.appendChild(overMark());
        if (n.dueTime) dueTd.appendChild(document.createTextNode('\n' + n.dueTime));
      }
      tr.appendChild(dueTd);
      const by = [n.createdBy || n.owner || ''];
      if (n.createdAt) { const d = new Date(n.createdAt); if (!isNaN(d)) by.push((d.getMonth() + 1) + '/' + d.getDate()); }
      if (n.done && n.doneBy) by.push('済:' + n.doneBy);
      tr.appendChild(el('td', 'p-by', by.filter(Boolean).join('\n')));
      tb.appendChild(tr);
    });
    table.appendChild(tb);
    return table;
  }

  let draft = null;
  function openSettings() {
    draft = JSON.parse(JSON.stringify(settings));
    $('setDays').value = draft.keepDays;
    $('setErr').textContent = '';
    drawSetCats();
    drawSetMembers();
    $('dlgSettings').showModal();
  }
  function drawSetCats() {
    $('setCats').replaceChildren(...draft.cats.map((c, i) => {
      const row = el('div', 'set-row');
      const sw = el('span', 'swatch c-' + c.color);
      const name = el('input'); name.type = 'text'; name.value = c.name; name.maxLength = 20;
      name.addEventListener('input', () => { c.name = name.value.trim(); });
      const sel = el('select');
      Object.keys(COLORS).forEach((k) => { const o = el('option', '', COLORS[k]); o.value = k; sel.appendChild(o); });
      sel.value = c.color;
      sel.addEventListener('change', () => { c.color = sel.value; sw.className = 'swatch c-' + c.color; });
      const del = el('button', '', '削除'); del.type = 'button';
      del.addEventListener('click', () => { draft.cats.splice(i, 1); drawSetCats(); });
      row.append(sw, name, sel, del);
      return row;
    }));
  }
  function drawSetMembers() {
    $('setMembers').replaceChildren(...draft.members.map((m, i) => {
      const row = el('div', 'set-row');
      row.appendChild(el('span', 'grow', m));
      const del = el('button', '', '削除'); del.type = 'button';
      del.addEventListener('click', () => { draft.members.splice(i, 1); drawSetMembers(); });
      row.appendChild(del);
      return row;
    }));
  }
  async function saveSettings() {
    const days = parseInt($('setDays').value, 10);
    if (!(days >= 1 && days <= 3650)) { $('setErr').textContent = '日数は 1〜3650 で入れてください'; return false; }
    draft.keepDays = days;
    draft.cats = draft.cats.filter((c) => c.name);
    try {
      const r = await api({ action: 'settings', pass: auth.pass, name: auth.name, settings: draft });
      if (!r.ok) { $('setErr').textContent = '保存できませんでした：' + r.error; return false; }
      settings = r.settings;
      persist();
      render();
      toast('設定を保存しました');
      return true;
    } catch (e) {
      $('setErr').textContent = 'つながらないため保存できませんでした';
      return false;
    }
  }

  // ---------- 入り口 ----------
  let loginPass = '';
  let loginMembers = [];
  function openLogin() {
    $('loginStep1').hidden = false;
    $('loginStep2').hidden = true;
    $('loginErr').textContent = DEMO ? 'お試しモードです。合言葉は何を入れても進めます。' : '';
    $('passIn').value = '';
    if (!$('dlgLogin').open) $('dlgLogin').showModal();
    setTimeout(() => $('passIn').focus(), 50);
  }
  async function checkPass() {
    const pass = $('passIn').value.trim();
    if (!pass) { $('loginErr').textContent = '合言葉を入れてください'; return; }
    $('btnPass').disabled = true;
    try {
      const r = await api({ action: 'login', pass });
      if (!r.ok) {
        $('loginErr').textContent = r.error === 'bad_pass' ? '合言葉がちがいます' :
          r.error === 'no_pass' ? 'まだ合言葉が設定されていません（スプレッドシートの設定シート）' : 'エラー：' + r.error;
        return;
      }
      loginPass = pass;
      loginMembers = r.settings.members || [];
      settings = r.settings;
      $('nameList').replaceChildren(...loginMembers.map((m) => {
        const b = el('button', '', m); b.type = 'button';
        b.addEventListener('click', () => finishLogin(m));
        return b;
      }));
      $('loginStep1').hidden = true;
      $('loginStep2').hidden = false;
    } catch (e) {
      $('loginErr').textContent = 'つながりませんでした。電波を確かめて、もう一度押してください。';
    } finally {
      $('btnPass').disabled = false;
    }
  }
  async function finishLogin(name) {
    name = String(name || '').trim();
    if (!name || name.indexOf(',') >= 0) { toast('名前を入れてください'); return; }
    if (loginMembers.indexOf(name) < 0) {
      try {
        const st = Object.assign({}, settings, { members: loginMembers.concat([name]) });
        const r = await api({ action: 'settings', pass: loginPass, name, settings: st });
        if (r.ok) settings = r.settings;
      } catch (e) { /* 名前の追加はあとでもよい */ }
    }
    auth = { pass: loginPass, name };
    save('fusen.auth', auth);
    // 別の人の付箋を残さない
    notes = {}; pending = {};
    persist();
    $('dlgLogin').close();
    render();
    sync();
  }

  // ---------- 音声入力 ----------
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  let rec = null;
  let listening = false;
  function setupMic() {
    const btn = $('btnMic');
    if (!SR) {
      btn.hidden = true;
      $('typeIn').placeholder = 'やることを打って Enter（この端末は音声入力に対応していません）';
      return;
    }
    // 押すと聞き始め、もう一度押すと止めて付箋にする。
    // 途中でだまっても続けて聞く（ブラウザが勝手に止めたら、自動で聞き直す）。
    const MAX_MS = 3 * 60 * 1000;     // 押し忘れ対策：3分で自動保存
    let session = null;               // { text, interim, stopping, startedAt }
    let maxTimer = null;
    let endTimer = null;

    function setBtn(on) {
      listening = on;
      btn.classList.toggle('listening', on);
      btn.textContent = on ? '● 聞いています…　もう一度押すと終了' : '🎤 押して話す';
    }
    function show() {
      $('partial').textContent = session ? session.text + session.interim : '';
    }
    function dropRec() {
      const r = rec;
      rec = null;
      if (r) {
        r.onresult = r.onerror = r.onend = null;
        try { r.abort(); } catch (e) { /* もう止まっている */ }
      }
    }
    // 聞き終わり：save が true なら、聞き取った文を付箋にする
    function endSession(save) {
      if (!session) return;
      const s = session;
      session = null;
      clearTimeout(maxTimer); clearTimeout(endTimer);
      dropRec();
      setBtn(false);
      $('partial').textContent = '';
      const t = (s.text + s.interim).trim();
      if (save && t) create(t);
    }
    function listen() {
      const r = new SR();
      r.lang = 'ja-JP';
      r.interimResults = true;
      r.continuous = true;
      r.maxAlternatives = 1;
      r.onresult = (e) => {
        if (!session) return;
        let interim = '';
        for (let i = e.resultIndex; i < e.results.length; i++) {
          const x = e.results[i];
          if (x.isFinal) session.text += x[0].transcript; else interim += x[0].transcript;
        }
        session.interim = interim;
        show();
      };
      r.onerror = (e) => {
        if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
          toast('マイクが使えません。設定でマイクを許可してください。');
          endSession(false);
        } else if (e.error !== 'no-speech' && e.error !== 'aborted') {
          toast('音声入力のエラー：' + e.error);
        }
      };
      r.onend = () => {
        if (!session || rec !== r) return;
        rec = null;
        // 押して止めた、または長すぎるときは保存して終わり
        if (session.stopping || Date.now() - session.startedAt > MAX_MS) { endSession(true); return; }
        // ブラウザが勝手に止めた：聞き取り途中の文を確定させて、聞き直す
        session.text += session.interim;
        session.interim = '';
        try { listen(); } catch (err) { endSession(true); }
      };
      rec = r;
      r.start();
    }

    btn.addEventListener('click', () => {
      if (session) {
        // 2回目：止めて保存（最後の言葉を待つが、返事がなければ打ち切る）
        session.stopping = true;
        btn.textContent = '保存しています…';
        try { rec && rec.stop(); } catch (e) { /* 無視 */ }
        clearTimeout(endTimer);
        endTimer = setTimeout(() => endSession(true), 1500);
        if (!rec) endSession(true);
        return;
      }
      // 前の付箋の欄が開いたままなら、直した文字を保存して閉じてから次を聞く（前の付箋はそのまま残る）
      if (quickId) { commitQuickText(); hideQuick(); }
      session = { text: '', interim: '', stopping: false, startedAt: Date.now() };
      setBtn(true);
      show();
      maxTimer = setTimeout(() => { if (session) { session.stopping = true; endSession(true); toast('3分たったので保存しました'); } }, MAX_MS);
      try { listen(); } catch (e) { toast('音声入力を始められませんでした'); endSession(false); }
    });

    // 別のアプリに切り替えたり画面を閉じたりしたら、マイクを止める（そこまで話した分は付箋にする）
    document.addEventListener('visibilitychange', () => { if (document.hidden) endSession(true); });
    window.addEventListener('pagehide', () => endSession(true));
  }

  // ---------- ボタンなど ----------
  function wire() {
    document.querySelectorAll('#tabs button').forEach((b) => b.addEventListener('click', () => {
      view = b.dataset.view; save('fusen.view', view); render();
    }));
    $('typeForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const v = $('typeIn').value;
      $('typeIn').value = '';
      create(v);
    });
    // ▲：パソコンに「アプリとして入れた」窓なら、窓そのものを題名の行だけの大きさまで小さくする。
    // ▼で元の大きさに戻す。ふつうのブラウザのタブでは窓の大きさを変えられないので、中身をたたむだけ。
    const appWindow = () => window.matchMedia('(display-mode: standalone)').matches
      && window.matchMedia('(pointer: fine)').matches;
    const shrinkWindow = () => {
      if (!appWindow()) return;
      try {
        save('fusen.winSize', { w: window.outerWidth, h: window.outerHeight });
        const frameH = Math.max(0, window.outerHeight - window.innerHeight);   // 窓の上のバーなどの高さ
        const frameW = Math.max(0, window.outerWidth - window.innerWidth);
        const bar = $('top');
        const rg = document.createRange(); rg.selectNodeContents(bar.querySelector('h1'));
        const need = Math.ceil(rg.getBoundingClientRect().right + 85);   // 題名の文字と固定ボタンと▼が入るぎりぎりの幅
        window.resizeTo(Math.min(window.outerWidth, frameW + need), frameH + bar.offsetHeight);
      } catch (e) { /* できない時は中身をたたむだけ */ }
    };
    const restoreWindow = () => {
      if (!appWindow()) return;
      const sz = load('fusen.winSize', null);
      if (!sz || !sz.w || !sz.h) return;
      try { window.resizeTo(sz.w, sz.h); } catch (e) { /* そのまま */ }
    };
    const setCollapsed = (c, resize) => {
      document.body.classList.toggle('collapsed', c);
      $('btnCollapse').textContent = c ? '▼' : '▲';
      $('btnCollapse').title = c ? 'ひらく' : 'ちいさくする';
      save('fusen.collapsed', c);
      if (resize) (c ? shrinkWindow : restoreWindow)();
    };
    $('btnCollapse').addEventListener('click', () => {
      setCollapsed(!document.body.classList.contains('collapsed'), true);
    });
    if (load('fusen.collapsed', false)) setCollapsed(true, false);

    // 📌：PCだけに出すボタン。
    // ・アプリとして開いた窓（WindowsのPC）：PCに登録した「付箋を手前に固定」が動き、左はしに細く、いつも一番手前に置く
    //   （最初に1回、PCで「付箋のボタンを使えるようにする.bat」を実行して登録しておく）。
    // ・ふつうのブラウザのタブ：画面の左はしに上から下までの細い窓で付箋を開く（手前には固定しない）。
    // ・その細い窓の中：押すと広がり、もう一度押すと細く戻る。
    const standalone = window.matchMedia('(display-mode: standalone)').matches;
    // 細い窓の印。新しい窓は必ず別に開く（同じ名前の窓があると、そこへ上書きで切り替わってしまうため）。
    if (/[?&]slim=1/.test(location.search)) window.name = 'fusenSlim';
    const slimWin = window.name === 'fusenSlim';
    const slimW = () => Math.max(200, Math.round(screen.availWidth / 5));
    if (window.matchMedia('(any-pointer: fine)').matches && (!standalone || /Windows/.test(navigator.userAgent))) {
      const pin = $('btnPin');
      pin.hidden = false;
      if (slimWin) pin.title = '広げる／細くする';
      else if (!standalone) pin.title = '画面の左はしに細い窓で開く';
      pin.addEventListener('click', () => {
        if (document.body.classList.contains('collapsed')) setCollapsed(false, false);
        if (standalone) { window.location.href = 'fusen-pin:pin'; return; }
        const L = screen.availLeft || 0, T = screen.availTop || 0, H = screen.availHeight;
        if (slimWin) {
          const wide = window.outerWidth > slimW() + 60;
          try {
            window.resizeTo(wide ? slimW() : Math.max(600, Math.round(screen.availWidth / 2)), H);
            window.moveTo(L, T);
          } catch (e) { /* 変えられないときはそのまま */ }
          return;
        }
        const w = window.open(location.pathname + '?slim=1', '_blank',
          'popup=yes,width=' + slimW() + ',height=' + H + ',left=' + L + ',top=' + T);
        if (!w) { toast('細い窓を開けませんでした。アドレス欄の右の印から、このサイトのポップアップを許可してください'); return; }
        try { w.focus(); } catch (e) { /* そのまま */ }
      });
    }

    // パソコンに「アプリとして入れた」窓で初めて開いたときだけ、小さい窓にする
    // （幅は画面の5分の1くらい、高さは画面の上から下まで）。置き場所は窓の上のバーをつかんで好きな所へ動かす。
    // あとで自分で大きさを変えたら、それがそのまま使われる（2回目からは何もしない）。
    try {
      if (!load('fusen.winInit2', false) && appWindow()) {
        save('fusen.winInit2', true);
        const w = Math.max(300, Math.round(screen.availWidth / 5));
        const h = screen.availHeight;
        if (!document.body.classList.contains('collapsed')) {
          window.resizeTo(Math.min(window.outerWidth, w), Math.min(window.outerHeight, h));
        }
      }
    } catch (e) { /* 大きさを変えられないときはそのまま */ }

    $('quickOk').addEventListener('click', () => { commitQuickText(); hideQuick(); toast('付箋を保存しました'); });
    $('quickUndo').addEventListener('click', () => {
      const n = notes[quickId];
      if (!n) return hideQuick();
      hideQuick();
      put(Object.assign({}, n, { removed: true, removedAt: new Date().toISOString(), removedBy: auth.name }));
      toast('取り消しました（履歴には残っています）');
    });
    $('quickText').addEventListener('change', commitQuickText);
    $('quickText').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); $('quickText').blur(); }
    });
    $('quickUrgent').addEventListener('click', () => quickSet({ urgent: !notes[quickId].urgent }));
    $('quickToday').addEventListener('click', () => {
      const n = notes[quickId];
      const on = n.dueDate === today() && !n.dueTime;
      quickSet({ dueDate: on ? '' : today(), dueTime: '' });
    });
    $('quickTime').addEventListener('change', () => quickSet({ dueTime: $('quickTime').value, dueDate: notes[quickId].dueDate || today() }));
    $('quickScope').querySelectorAll('button').forEach((btn) => {
      btn.addEventListener('click', () => quickSet({ scope: btn.dataset.scope }));
    });

    $('editForm').addEventListener('submit', (e) => { e.preventDefault(); if (saveEdit() !== false) $('dlgEdit').close(); });
    $('edCancel').addEventListener('click', () => $('dlgEdit').close());
    $('edToday').addEventListener('click', () => { $('edDate').value = today(); });
    $('edClearDue').addEventListener('click', () => { $('edDate').value = ''; $('edTime').value = ''; });
    $('edRemove').addEventListener('click', () => {
      const n = notes[editingId];
      if (!n) return;
      if (!n.done && !confirm('まだ完了していません。削除しますか？（' + settings.keepDays + '日間は履歴から戻せます）')) return;
      $('dlgEdit').close();
      removeNote(editingId);
    });

    $('btnHistory').addEventListener('click', openHistory);
    $('btnSettings').addEventListener('click', openSettings);
    $('btnPrint').addEventListener('click', printNotes);
    $('btnImport').addEventListener('click', openImport);
    $('impText').addEventListener('input', importCount);
    $('impCancel').addEventListener('click', () => $('dlgImport').close());
    $('importForm').addEventListener('submit', (e) => { e.preventDefault(); if (doImport()) $('dlgImport').close(); });
    document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => b.closest('dialog').close()));

    $('setForm').addEventListener('submit', async (e) => { e.preventDefault(); if (await saveSettings()) $('dlgSettings').close(); });
    $('setCancel').addEventListener('click', () => $('dlgSettings').close());
    $('setAddCat').addEventListener('click', () => {
      const used = draft.cats.map((c) => c.color);
      const color = Object.keys(COLORS).find((k) => used.indexOf(k) < 0) || 'gray';
      draft.cats.push({ name: '新しい分類', color });
      drawSetCats();
    });
    $('setAddMember').addEventListener('click', () => {
      const v = $('setNewMember').value.trim();
      if (!v || v.indexOf(',') >= 0 || draft.members.indexOf(v) >= 0) return;
      draft.members.push(v);
      $('setNewMember').value = '';
      drawSetMembers();
    });
    $('setLogout').addEventListener('click', () => {
      if (Object.keys(pending).length && !confirm('まだ保存できていない付箋があります。それでも選び直しますか？')) return;
      $('dlgSettings').close();
      auth = null;
      localStorage.removeItem('fusen.auth');
      notes = {}; pending = {}; persist();
      render();
      openLogin();
    });

    $('loginForm').addEventListener('submit', (e) => { e.preventDefault(); if (!$('loginStep1').hidden) checkPass(); });
    $('btnAddName').addEventListener('click', () => finishLogin($('newName').value));
    $('dlgLogin').addEventListener('cancel', (e) => { if (!auth) e.preventDefault(); });

    document.addEventListener('visibilitychange', () => { if (!document.hidden) sync(); });
    window.addEventListener('focus', () => sync());
    window.addEventListener('online', () => sync());
    setInterval(() => { if (!document.hidden) sync(); }, SYNC_MS);
    // 日付が変わったら「〇日前から」を更新する
    setInterval(render, 60000);
  }

  // ---------- PCで窓の左側が画面の外に出ているとき、見えている部分に寄せる ----------
  // （Edgeの窓は一定より細くできないため、窓を左にはみ出させて細く見せる）
  let lastOff = -1;
  // パソコンの細い窓：見えている幅（窓の幅から画面の左外にはみ出した分を引いた幅）が狭いときは詰めた表示にする
  const finePointer = window.matchMedia('(any-pointer: fine)');
  function fitVisible() {
    const off = Math.max(0, Math.round(-window.screenX));
    // 見えている幅が狭いほど、付箋の文字を小さくする（10〜13px）
    const vis = document.documentElement.clientWidth - off;
    const compact = finePointer.matches && vis <= 440;
    document.body.classList.toggle('compact', compact);
    document.body.style.setProperty('--nf', compact ? Math.max(10, Math.min(13, vis / 20)).toFixed(1) + 'px' : '');
    if (off === lastOff) return;
    lastOff = off;
    document.body.style.paddingLeft = off ? off + 'px' : '';
    $('top').style.paddingLeft = off ? (off + 10) + 'px' : '';
    $('top').style.marginLeft = off ? -off + 'px' : '';
  }

  // ---------- 始める ----------
  fitVisible();
  setInterval(fitVisible, 500);
  window.addEventListener('resize', fitVisible);
  wire();
  setupMic();
  setDot();
  render();
  if (!auth) openLogin(); else sync();
  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
})();
