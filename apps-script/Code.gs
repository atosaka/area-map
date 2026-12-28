/**
 * エリアマップ スクリプト(Google Apps Script)
 *
 * スプレッドシートに紐づけて使う。画面からの読み書きを受け付ける。
 * シートは初回の呼び出しで自動的に作られる。
 *   無線通信感度地点 … 無線通信感度のタブの地点(1行に1地点)
 *   消防水利地点     … 消防水利のタブの地点(1行に1地点)
 *   無線通信感度履歴 … 無線通信感度の地点の、更新される前・削除される前の状態(1行に1回の操作)
 *   消防水利履歴     … 消防水利の地点の、同じもの
 *   設定            … 設置ごとに変わる値(題名、地図の中心にする器具置場の緯度・経度、境界の出典、使うタブ)
 *   境界             … 管内の境界線(1行に1点)
 *
 * 設置の手順は README.md を参照。
 *
 * GET  -> {"ok": true, "points": [...], "config": {...}}  誰でも読める。登録者名・更新履歴は含めない
 * POST -> JSON {"password": "…", "action": "list" | "add" | "bulk" | "update" | "delete" | "forget", "name": "入力した人", ...}
 *         パスワードが合ったときだけ受け付け、登録者名・更新履歴を含む全データを返す
 */

// 編集用のパスワードはコードに書かず、スクリプト プロパティ「PASSWORD」に入れる
// (Apps Script の画面で、プロジェクトの設定 → スクリプト プロパティ。変更後のデプロイし直しは不要)
// 設定欄の読み出しには1日の回数の上限があるので、読んだ値を数分間だけ覚えておく
// (でたらめな送信を大量に受けても上限を使い切らないように)。
// そのため、パスワードを変えたあと、反映まで最大 PASSWORD_CACHE_SEC 秒かかる
const PASSWORD_CACHE_SEC = 300;
function password() {
  const cache = CacheService.getScriptCache();
  let pw = cache.get('PASSWORD');
  if (pw === null) {
    pw = PropertiesService.getScriptProperties().getProperty('PASSWORD') || '';
    if (pw) cache.put('PASSWORD', pw, PASSWORD_CACHE_SEC);
  }
  return pw;
}

const TZ = 'Asia/Tokyo';
const MAX_BODY = 1000000; // 受け付ける送信データの大きさ(文字数)。これを超えたら中身を読まずに断る
const MAX_BULK = 2000;
const MAX_POINTS = 20000;
const MAX_HISTORY = 20; // 画面に返す履歴の件数(シートにはすべて残す)

const CONFIG_HOME_LAT = '器具置場の緯度';
const CONFIG_HOME_LON = '器具置場の経度';
const CONFIG_BOUNDARY_SOURCE = '境界の出典';
const CONFIG_TITLE = '題名';
const MAX_TITLE = 40;
// 使うタブを選ぶ行の「項目」は、タブ名のあとにこれを付けた文字(例: 消防水利を使う)
const CONFIG_TAB_SUFFIX = 'を使う';
const CONFIG_TAB_HELP = 'チェックを入れると、このタブを画面に出す。「…を使う」の行の上下が、タブの順番になる';
// 以前の版で、使うタブを選んでいたシート。migrate が「設定」シートに写して消す
const OLD_TABS_NAME = 'タブ';
// 列や「設定」の項目を足すとき、「種別」の呼び名やシートの分け方を変えるときは、SCHEMA も変える
// (すでにあるシートを、自動で新しい形に直すため。migrate を参照)
const SCHEMA = '8';
const SHEETS = {
  // 地点はタブごとのシートに分け、そのタブで使う列だけを持つ。
  // kinds はそのシートに入る種別(先頭が、種別が空欄のときの扱い)。種別が1つだけのシートは「種別」の列を持たない。
  // タブを足すときは、ここに1行足し、POINT_SHEETS と KIND_LABEL にも足す
  radio: {
    name: '無線通信感度地点', tab: '無線通信感度', kinds: ['point'],
    head: ['ID', '緯度', '経度', 'メリット', '測定日', '測定時刻', 'メモ', '登録日時', '登録者', '更新日時', '更新者'],
  },
  water: {
    name: '消防水利地点', tab: '消防水利', kinds: ['hydrant', 'tank', 'box'],
    head: ['ID', '緯度', '経度', '種別', '容量', 'メモ', '登録日時', '登録者', '更新日時', '更新者'],
  },
  // 設置ごとに変わる値。「値」の列を手で書き換える
  config: {
    name: '設定',
    head: ['項目', '値', '説明'],
    rows: [
      [CONFIG_TITLE, '', '画面の上に出す題名。空欄なら、このスプレッドシートのファイル名を使う'],
      [CONFIG_HOME_LAT, '', '地図の中心にする場所の緯度(例: 35.123456)。空欄なら管内全体を表示'],
      [CONFIG_HOME_LON, '', '同じ場所の経度(例: 139.123456)'],
      [CONFIG_BOUNDARY_SOURCE, '', '「境界」シートのデータの出典。地図の右下に表示する(例: e-Stat 国勢調査(2020))'],
    ],
  },
  // 管内の境界線。1行に1点。同じ区域の点を「順番」の順につないで線にする
  boundary: { name: '境界', head: ['区域', '順番', '緯度', '経度'] },
};
// 地点のシート(タブごと)
const POINT_SHEETS = ['radio', 'water'];
// 履歴のシート(タブごと)。地点を更新または削除するたびに、その前の状態を1行足す。
// 列は、先頭の3つ(どの操作か、いつ、誰が)のあとに、地点のシートと同じ列が並ぶ
const LOG_HEAD = ['操作', '操作日時', '操作者'];
const LOG_UPDATE = '更新';
const LOG_DELETE = '削除';
function logKey(key) {
  return key + 'Log';
}
POINT_SHEETS.forEach(function (key) {
  SHEETS[logKey(key)] = { name: SHEETS[key].tab + '履歴', head: LOG_HEAD.concat(SHEETS[key].head) };
});
// 以前は、全タブの地点をこの1枚に入れていた。migrate が、タブごとのシートへ移す
const OLD_POINTS_NAME = '地点';
// 以前は、履歴を全タブ共通の2枚(更新と削除)に入れていた。migrate が、タブごとの履歴のシートへ移す
const OLD_HISTORY_NAME = '更新履歴';
const OLD_DELETED_NAME = '削除履歴';
// 以前あった種別。器具置場の位置は「設定」シートに移したので、地点としては扱わない
const OLD_BASE_LABEL = '器具置場';
// 地点の種別。「種別」の列には右の名前で入れる。
//   無線通信感度の地図: point(メリットあり)
//   消防水利の地図:     hydrant、tank(容量 m³ を持つ)、box
const KIND_LABEL = { point: '無線通信感度', hydrant: '消火栓', tank: '防火水槽', box: '初期消火箱' };
// 以前の呼び名。migrate が、今あるシートの「種別」を新しい呼び名に書き換える
const OLD_KIND_LABEL = { '測定地点': 'point' };
const MAX_CAPACITY = 100000;
// 種別から、その地点を入れるシートを決める
function sheetOf(kind) {
  for (let i = 0; i < POINT_SHEETS.length; i++) {
    if (SHEETS[POINT_SHEETS[i]].kinds.indexOf(kind) >= 0) return POINT_SHEETS[i];
  }
  return POINT_SHEETS[0];
}
// 「種別」の列の文字から種別を決める。空欄や知らない文字は、無線通信感度の地点として扱う
function kindOf(label) {
  const s = String(label).trim();
  for (const k in KIND_LABEL) if (KIND_LABEL[k] === s) return k;
  return OLD_KIND_LABEL[s] || 'point';
}
// 地点のシートの「種別」から種別を決める。そのシートに入らない種別、空欄、知らない文字は、
// そのシートの先頭の種別として扱う(消防水利なら消火栓)
function kindIn(key, label) {
  const kinds = SHEETS[key].kinds;
  const k = kindOf(label);
  return kinds.indexOf(k) >= 0 ? k : kinds[0];
}
// 「容量」の列の文字を数値にする。防火水槽以外、空欄、読めない値は null
function capacityOf(kind, v) {
  const n = parseFloat(v);
  return kind === 'tank' && isFinite(n) && n > 0 && n <= MAX_CAPACITY ? n : null;
}

// ---------- 入口 ----------
function doGet() {
  try {
    tabsMemo = null;
    migrate();
    return json({ ok: true, points: readPoints(false).map(toPublic), config: readConfig() });
  } catch (e) {
    return failed(e);
  }
}

// 想定外のエラー。詳細(スプレッドシートのIDなどを含むことがある)は外に返さず、実行ログにだけ残す
function failed(e) {
  console.error(e);
  return json({ ok: false, error: 'サーバー側でエラーが起きました。少し待ってからもう一度お試しください' });
}

function doPost(e) {
  let req;
  try {
    const body = e.postData.contents;
    if (body.length > MAX_BODY) return json({ ok: false, error: '送信データが大きすぎます' });
    req = JSON.parse(body);
    if (!req || typeof req !== 'object') throw new Error();
  } catch (err) {
    return json({ ok: false, error: '送信データを読めませんでした' });
  }
  let pw;
  try {
    pw = password();
  } catch (err) {
    return failed(err);
  }
  if (!pw) {
    return json({ ok: false, error: 'パスワードが設定されていません(スクリプト プロパティ PASSWORD)' });
  }
  if (String(req.password || '') !== pw) {
    return json({ ok: false, auth: true, error: 'パスワードが違います' });
  }
  // 「編集終了」: 覚えているパスワードを捨てる。設定欄を書き換えた直後なら、すぐ新しい値に切り替わる。
  // 正しいパスワードが付いているときだけ受けるので、知らない人が連打して読み出しを増やすことはできない
  if (req.action === 'forget') {
    CacheService.getScriptCache().remove('PASSWORD');
    return json({ ok: true });
  }
  try {
    tabsMemo = null;
    migrate();
  } catch (err) {
    return failed(err);
  }
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(20000);
  } catch (err) {
    return json({ ok: false, error: '混み合っています。少し待ってからもう一度お試しください' });
  }
  try {
    handle(req);
    return json({ ok: true, points: withHistory(readPoints(true)), config: readConfig() });
  } catch (err) {
    return err.bad ? json({ ok: false, error: err.message }) : failed(err);
  } finally {
    lock.releaseLock();
  }
}

function json(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function bad(msg) {
  const e = new Error(msg);
  e.bad = true;
  return e;
}

// ---------- 操作 ----------
function handle(req) {
  const action = req.action;
  const name = String(req.name || '').trim().slice(0, 40);
  if (action === 'list') return;
  if (action === 'add') {
    if (countPoints() + 1 > MAX_POINTS) throw bad('登録件数の上限(' + MAX_POINTS + '件)を超えます');
    const p = newPoint(req.point, name);
    checkTab(sheetOf(p.kind));
    appendRows(sheetOf(p.kind), [toRow(sheetOf(p.kind), p)]);
  } else if (action === 'bulk') {
    const items = req.points;
    if (!Array.isArray(items) || !items.length) throw bad('取り込むデータがありません');
    if (items.length > MAX_BULK) throw bad('一度に取り込めるのは' + MAX_BULK + '件までです');
    if (countPoints() + items.length > MAX_POINTS) throw bad('登録件数の上限(' + MAX_POINTS + '件)を超えます');
    // 先に全件を検証してから書く(途中の1件が不正なら、何も書かない)
    const rows = {};
    items.forEach(function (it) {
      const p = newPoint(it, name);
      const key = sheetOf(p.kind);
      checkTab(key);
      (rows[key] = rows[key] || []).push(toRow(key, p));
    });
    POINT_SHEETS.forEach(function (key) { if (rows[key]) appendRows(key, rows[key]); });
  } else if (action === 'update') {
    const found = findPoint(req.id);
    const old = found.point;
    const p = clean(req.point);
    if (sheetOf(p.kind) !== found.key) throw bad('別の地図の種類には変えられません');
    const replaced = now();
    checkRow(found);
    // 更新前の状態を履歴に残す
    appendRows(logKey(found.key), [[LOG_UPDATE, replaced, name].concat(toRow(found.key, old))]);
    p.id = old.id;
    p.created = old.created;
    p.author = old.author;
    p.updated = replaced;
    p.updater = name;
    checkRow(found);
    writeRow(found.key, found.row, toRow(found.key, p));
  } else if (action === 'delete') {
    const found = findPoint(req.id);
    checkRow(found);
    appendRows(logKey(found.key), [[LOG_DELETE, now(), name].concat(toRow(found.key, found.point))]);
    checkRow(found);
    sheet(found.key).deleteRow(found.row);
  } else {
    throw bad('不明な操作です');
  }
}

// 使わない設定のタブには、登録させない
function checkTab(key) {
  if (activeTabs().indexOf(key) < 0) throw bad('「' + SHEETS[key].tab + '」のタブは、使わない設定になっています');
}

function newPoint(raw, name) {
  const p = clean(raw);
  p.id = Utilities.getUuid().replace(/-/g, '').slice(0, 12);
  p.created = now();
  p.author = name;
  return p;
}

// 入力1件を検証して保存用の形にそろえる
function clean(p) {
  if (!p || typeof p !== 'object') throw bad('データの形式が正しくありません');
  const lat = Number(p.lat);
  const lon = Number(p.lon);
  if (p.lat === null || p.lat === '' || p.lon === null || p.lon === '' || !isFinite(lat) || !isFinite(lon)) {
    throw bad('緯度・経度が数値ではありません');
  }
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) throw bad('緯度・経度の範囲が正しくありません');
  const kind = Object.prototype.hasOwnProperty.call(KIND_LABEL, p.kind) ? p.kind : 'point';
  let merit = null;
  if (kind === 'point') {
    merit = Number(p.merit);
    if (p.merit === null || p.merit === '' || [0, 1, 2, 3, 4, 5].indexOf(merit) < 0) throw bad('メリットは0〜5で指定してください');
  }
  // 容量(m³)は防火水槽だけが持ち、防火水槽では必須
  let capacity = null;
  if (kind === 'tank') {
    if (p.capacity === null || p.capacity === undefined || p.capacity === '') throw bad('防火水槽は、容量(m³)を指定してください');
    capacity = Number(p.capacity);
    if (!isFinite(capacity) || capacity <= 0 || capacity > MAX_CAPACITY) throw bad('容量は、0より大きい数値(m³)で指定してください');
    capacity = Math.round(capacity * 10) / 10;
  }
  // 測定日・測定時刻は、無線通信感度の地点だけが持つ
  let date = kind === 'point' ? String(p.date || '') : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) date = '';
  let time = String(p.time || '');
  if (!date || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) time = '';
  return {
    lat: Math.round(lat * 1e6) / 1e6,
    lon: Math.round(lon * 1e6) / 1e6,
    kind: kind,
    merit: merit,
    capacity: capacity,
    memo: String(p.memo || '').trim().slice(0, 200),
    date: date,
    time: time,
  };
}

// ---------- シートの読み書き ----------
function now() {
  return Utilities.formatDate(new Date(), TZ, "yyyy-MM-dd'T'HH:mm:ssZ");
}

// シートを返す。なければ見出し付きで作る。
// 日付や時刻が勝手に変換されないよう、全体を「書式なしテキスト」にしておく
function sheet(key) {
  const def = SHEETS[key];
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(def.name);
  if (!sh) {
    sh = ss.insertSheet(def.name);
    sh.getRange(1, 1, sh.getMaxRows(), def.head.length).setNumberFormat('@');
    sh.getRange(1, 1, 1, def.head.length).setValues([def.head]).setFontWeight('bold');
    sh.setFrozenRows(1);
    if (def.rows) sh.getRange(2, 1, def.rows.length, def.head.length).setValues(def.rows);
    // 新しく作った「設定」シートには、使うタブを選ぶ行も入れる(最初は全部使う)
    if (key === 'config') addTabRows(POINT_SHEETS, true);
  }
  return sh;
}

// すでにあるシートに、あとから増えた列(見出しにない列)を差し込む。
// 列を足した版に入れ替えたあと、最初の呼び出しで一度だけ動く。済んだことは6時間覚えておき、毎回は調べない
function migrate() {
  const cache = CacheService.getScriptCache();
  if (cache.get('SCHEMA') === SCHEMA) return;
  const lock = LockService.getScriptLock();
  lock.waitLock(20000); // 同時に動いて、同じ列を二重に差し込まないように
  try {
    POINT_SHEETS.concat(POINT_SHEETS.map(logKey)).forEach(function (key) {
      const def = SHEETS[key];
      const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(def.name);
      if (!sh) return; // まだないシートは、使うときに新しい見出しで作られる
      const readHead = function () {
        return sh.getRange(1, 1, 1, Math.max(sh.getLastColumn(), 1)).getDisplayValues()[0]
          .map(function (v) { return String(v).trim(); });
      };
      let head = readHead();
      def.head.forEach(function (title, i) {
        if (head.indexOf(title) >= 0) return;
        if (i + 1 > sh.getMaxColumns()) sh.insertColumnAfter(sh.getMaxColumns());
        else sh.insertColumnBefore(i + 1);
        sh.getRange(1, i + 1, sh.getMaxRows(), 1).setNumberFormat('@');
        sh.getRange(1, i + 1).setValue(title).setFontWeight('bold');
        head = readHead();
      });
      // 「種別」の以前の呼び名を、新しい呼び名に書き換える
      const col = head.indexOf('種別') + 1;
      const last = sh.getLastRow();
      if (col > 0 && last >= 2) {
        const range = sh.getRange(2, col, last - 1, 1);
        let changed = false;
        const next = range.getDisplayValues().map(function (r) {
          const k = OLD_KIND_LABEL[String(r[0]).trim()];
          if (!k) return [cell(r[0])];
          changed = true;
          return [KIND_LABEL[k]];
        });
        if (changed) range.setValues(next);
      }
    });
    moveOldPoints();
    moveOldLogs();
    moveOldTabs();
    // 「設定」シートに、「(タブ名)を使う」の行を足す。
    // 1行もないとき(この行ができる前の版からの入れ替え)は、今までどおり全部出るよう、チェックありで足す。
    // すでにあるとき(あとの版でタブが増えた)は、知らないうちにタブが増えないよう、チェックなしで足す
    const haveTabs = tabRows().map(function (t) { return t.key; });
    addTabRows(POINT_SHEETS.filter(function (k) { return haveTabs.indexOf(k) < 0; }), haveTabs.length === 0);
    // 「設定」シートに、あとから増えた項目の行を足す(値は空のまま)
    const conf = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEETS.config.name);
    if (conf) {
      const have = dataRows('config').map(function (r) { return String(r[0]).trim(); });
      const lack = SHEETS.config.rows.filter(function (r) { return have.indexOf(r[0]) < 0; });
      if (lack.length) appendRows('config', lack);
    }
  } finally {
    lock.releaseLock();
  }
  cache.put('SCHEMA', SCHEMA, 21600);
}

// 以前の「地点」シート(全タブの地点が1枚に入っていた)の行を、タブごとのシートへ移す。
// 元のシートは消さず、名前を変えて残す(確かめたあと、手で消してよい)
function moveOldPoints() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const old = ss.getSheetByName(OLD_POINTS_NAME);
  if (!old) return;
  const last = old.getLastRow();
  if (last >= 2) {
    const grid = old.getRange(1, 1, last, Math.max(old.getLastColumn(), 1)).getDisplayValues();
    const head = grid[0].map(function (v) { return String(v).trim(); });
    // 途中で止まってやり直したときに、同じ地点を二重に入れないよう、移し先にあるIDを調べておく
    const have = {};
    POINT_SHEETS.forEach(function (key) {
      have[key] = {};
      dataRows(key).forEach(function (r) { if (String(r[0]).trim()) have[key][String(r[0]).trim()] = true; });
    });
    const rows = {};
    grid.slice(1).forEach(function (r) {
      if (r.every(function (c) { return String(c).trim() === ''; })) return;
      const v = {};
      head.forEach(function (t, i) { v[t] = r[i]; });
      const label = String(v['種別'] === undefined ? '' : v['種別']).trim();
      if (label === OLD_BASE_LABEL) return; // 器具置場は「設定」シートに移したので、移さない
      const kind = kindOf(label);
      const key = sheetOf(kind);
      const id = String(v['ID'] === undefined ? '' : v['ID']).trim();
      if (id && have[key][id]) return;
      (rows[key] = rows[key] || []).push(SHEETS[key].head.map(function (t) {
        if (t === '種別') return KIND_LABEL[kind];
        return v[t] === undefined ? '' : v[t];
      }));
    });
    POINT_SHEETS.forEach(function (key) { if (rows[key]) appendRows(key, rows[key]); });
  }
  retire(old);
}

// 移し終えた以前のシートの名前に「(移行済み)」を付ける。同じ名前のシートがあれば、番号を付ける
function retire(sh) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const base = sh.getName();
  let name = base + '(移行済み)';
  for (let n = 2; ss.getSheetByName(name); n++) name = base + '(移行済み' + n + ')';
  sh.setName(name);
}

// 以前の「更新履歴」「削除履歴」(全タブ共通)の行を、タブごとの履歴のシートへ、操作の日時の順に移す。
// 元のシートは消さず、名前を変えて残す(確かめたあと、手で消してよい)
function moveOldLogs() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const oldHistory = ss.getSheetByName(OLD_HISTORY_NAME);
  const oldDeleted = ss.getSheetByName(OLD_DELETED_NAME);
  if (!oldHistory && !oldDeleted) return;
  const trim = function (v) { return v === undefined ? '' : String(v).trim(); };
  const get = function (v, t) { return v[t] === undefined ? '' : v[t]; };
  // シートの行を、{ 見出し: 値 } の並びで読む。空の行は飛ばす
  const read = function (sh) {
    if (!sh || sh.getLastRow() < 2) return [];
    const grid = sh.getRange(1, 1, sh.getLastRow(), Math.max(sh.getLastColumn(), 1)).getDisplayValues();
    const head = grid[0].map(trim);
    return grid.slice(1).filter(function (r) {
      return r.some(function (c) { return trim(c) !== ''; });
    }).map(function (r) {
      const v = {};
      head.forEach(function (t, i) { v[t] = r[i]; });
      return v;
    });
  };
  const deleted = read(oldDeleted);
  // 以前の「更新履歴」は、更新前の状態を書いた日時と人を「入力日時」「入力者」の1組で持っていた。
  // それが登録のときのものか、更新のときのものかを見分けるために、地点ごとの登録日時と登録者を調べておく
  const born = {};
  POINT_SHEETS.forEach(function (key) {
    const at = SHEETS[key].head.indexOf('登録日時');
    const by = SHEETS[key].head.indexOf('登録者');
    dataRows(key).forEach(function (r) {
      if (trim(r[0])) born[trim(r[0])] = { at: trim(r[at]), by: r[by] };
    });
  });
  deleted.forEach(function (v) {
    const id = trim(v['ID']);
    if (id && !born[id]) born[id] = { at: trim(v['登録日時']), by: get(v, '登録者') };
  });
  const items = [];
  const push = function (op, at, who, v) {
    const label = trim(v['種別']);
    if (label === OLD_BASE_LABEL) return; // 器具置場は「設定」シートに移したので、移さない
    const kind = kindOf(label);
    const key = sheetOf(kind);
    items.push({
      key: key, at: trim(at), order: items.length,
      row: [op, trim(at), who].concat(SHEETS[key].head.map(function (t) {
        return t === '種別' ? KIND_LABEL[kind] : get(v, t);
      })),
    });
  };
  read(oldHistory).forEach(function (v) {
    const id = trim(v['地点ID']);
    const at = trim(v['入力日時']);
    const who = get(v, '入力者');
    const b = born[id];
    const w = {};
    Object.keys(v).forEach(function (t) { w[t] = v[t]; });
    w['ID'] = id;
    if (b && b.at === at) {
      w['登録日時'] = at;
      w['登録者'] = who;
    } else {
      w['登録日時'] = b ? b.at : '';
      w['登録者'] = b ? b.by : '';
      w['更新日時'] = at;
      w['更新者'] = who;
    }
    // 以前は、誰が書き換えたかを残していなかったので、操作者は空欄
    push(LOG_UPDATE, v['上書きされた日時'], '', w);
  });
  deleted.forEach(function (v) { push(LOG_DELETE, v['削除日時'], get(v, '削除者'), v); });
  items.sort(function (a, b) { return a.at < b.at ? -1 : a.at > b.at ? 1 : a.order - b.order; });
  // 途中で止まってやり直したときに、同じ行を二重に入れないよう、移し先にある行を調べておく
  const mark = function (r) { return trim(r[0]) + '|' + trim(r[1]) + '|' + trim(r[LOG_HEAD.length]); };
  POINT_SHEETS.forEach(function (key) {
    const have = {};
    dataRows(logKey(key)).forEach(function (r) { have[mark(r)] = true; });
    const rows = items.filter(function (it) { return it.key === key && !have[mark(it.row)]; })
      .map(function (it) { return it.row; });
    if (rows.length) appendRows(logKey(key), rows);
  });
  if (oldHistory) retire(oldHistory);
  if (oldDeleted) retire(oldDeleted);
}

function dataRows(key) {
  const sh = sheet(key);
  const last = sh.getLastRow();
  if (last < 2) return [];
  return sh.getRange(2, 1, last - 1, SHEETS[key].head.length).getDisplayValues();
}

// ---------- タブ ----------
// 画面に出すタブは、「設定」シートの「(タブ名)を使う」の行で選ぶ。
// 「値」の列はチェックボックス。行どうしの上下が、タブの並びになる
function tabItem(key) {
  return SHEETS[key].tab + CONFIG_TAB_SUFFIX;
}

// 「設定」シートの末尾に、「(タブ名)を使う」の行を足す。「値」はチェックボックスにして、checked の状態にする
function addTabRows(keys, checked) {
  if (!keys.length) return;
  const sh = sheet('config');
  const start = sh.getLastRow() + 1;
  const lack = start + keys.length - 1 - sh.getMaxRows();
  if (lack > 0) sh.insertRowsAfter(sh.getMaxRows(), lack);
  sh.getRange(start, 1, keys.length, 1).setNumberFormat('@')
    .setValues(keys.map(function (key) { return [tabItem(key)]; }));
  sh.getRange(start, 3, keys.length, 1).setNumberFormat('@')
    .setValues(keys.map(function () { return [CONFIG_TAB_HELP]; }));
  // チェックボックスにするセルは、「書式なしテキスト」を外しておく(文字の TRUE になって、チェックとして働かなくなるため)
  const box = sh.getRange(start, 2, keys.length, 1).setNumberFormat('General').insertCheckboxes();
  keys.forEach(function (key, i) {
    const on = typeof checked === 'function' ? checked(key) : checked;
    if (on) sh.getRange(start + i, 2).check();
  });
  return box;
}

// 「設定」シートの「(タブ名)を使う」の行。[{ key, on }] を、シートの並びのまま返す。重なった行は飛ばす
function tabRows() {
  const seen = {};
  const out = [];
  dataRows('config').forEach(function (r) {
    const name = String(r[0]).trim();
    const key = POINT_SHEETS.filter(function (k) { return tabItem(k) === name; })[0];
    if (!key || seen[key]) return;
    seen[key] = true;
    out.push({ key: key, on: isChecked(r[1]) });
  });
  return out;
}

// チェックボックスは TRUE / FALSE と読める。手で「はい」と書いた場合も、チェックありとして扱う
function isChecked(v) {
  const s = String(v).trim().toUpperCase();
  return s === 'TRUE' || s === 'はい';
}

// 以前の版は、使うタブを「タブ」という別のシートで選んでいた。その内容を「設定」シートに写して、シートを消す
function moveOldTabs() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const old = ss.getSheetByName(OLD_TABS_NAME);
  if (!old) return;
  const have = tabRows().map(function (t) { return t.key; });
  const last = old.getLastRow();
  const on = {};
  const keys = [];
  (last >= 2 ? old.getRange(2, 1, last - 1, 2).getDisplayValues() : []).forEach(function (r) {
    const name = String(r[0]).trim();
    const key = POINT_SHEETS.filter(function (k) { return SHEETS[k].tab === name; })[0];
    if (!key || have.indexOf(key) >= 0 || keys.indexOf(key) >= 0) return;
    keys.push(key);
    on[key] = isChecked(r[1]);
  });
  addTabRows(keys, function (key) { return on[key]; });
  ss.deleteSheet(old);
}

// 使うタブ(地点のシートのキー)を、画面に出す順で返す。1つも選ばれていなければ、全部
// (どのタブも出ない地図にならないように)。同じ呼び出しの中では、一度読んだ結果を使い回す
let tabsMemo = null;
function activeTabs() {
  if (!tabsMemo) {
    const on = tabRows().filter(function (t) { return t.on; }).map(function (t) { return t.key; });
    tabsMemo = on.length ? on : POINT_SHEETS.slice();
  }
  return tabsMemo;
}

// 「設定」シートの内容。画面に渡してよいものだけを返す
function readConfig() {
  const v = {};
  dataRows('config').forEach(function (r) { v[String(r[0]).trim()] = String(r[1]).trim(); });
  const lat = parseFloat(v[CONFIG_HOME_LAT]);
  const lon = parseFloat(v[CONFIG_HOME_LON]);
  const ok = isFinite(lat) && isFinite(lon) && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180;
  return {
    home: ok ? { lat: lat, lon: lon } : null,
    boundary: readBoundary(),
    boundarySource: (v[CONFIG_BOUNDARY_SOURCE] || '').slice(0, 100),
    title: (v[CONFIG_TITLE] || fileName()).slice(0, MAX_TITLE),
    tabs: activeTabs(),
  };
}

// スプレッドシートのファイル名(題名が未設定のときに使う)。読めなければ空
function fileName() {
  try {
    return String(SpreadsheetApp.getActiveSpreadsheet().getName() || '').trim();
  } catch (e) {
    return '';
  }
}

// 「境界」シートを、区域ごとの線 [{ name: 区域, ring: [[緯度, 経度], ...] }] にする。読めない行は飛ばす
function readBoundary() {
  const by = {};
  const order = [];
  dataRows('boundary').forEach(function (r, i) {
    const name = String(r[0]).trim();
    const lat = parseFloat(r[2]);
    const lon = parseFloat(r[3]);
    if (!isFinite(lat) || !isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) return;
    if (!by[name]) {
      by[name] = [];
      order.push(name);
    }
    const seq = parseFloat(r[1]);
    by[name].push({ seq: isFinite(seq) ? seq : i, row: i, pt: [lat, lon] });
  });
  return order.map(function (name) {
    const pts = by[name].sort(function (a, b) { return a.seq - b.seq || a.row - b.row; });
    return { name: name, ring: pts.map(function (p) { return p.pt; }) };
  });
}

// セルに入れる文字列。先頭が = や + だと数式として扱われるので、文字として入るようにする
function cell(v) {
  const s = v === null || v === undefined ? '' : String(v);
  return /^[=+]/.test(s) ? "'" + s : s;
}

function appendRows(key, rows) {
  const sh = sheet(key);
  const width = SHEETS[key].head.length;
  const start = sh.getLastRow() + 1;
  const lack = start + rows.length - 1 - sh.getMaxRows();
  if (lack > 0) sh.insertRowsAfter(sh.getMaxRows(), lack);
  sh.getRange(start, 1, rows.length, width).setNumberFormat('@')
    .setValues(rows.map(function (r) { return r.map(cell); }));
}

function writeRow(key, row, values) {
  sheet(key).getRange(row, 1, 1, values.length).setNumberFormat('@').setValues([values.map(cell)]);
}

// 地点を、見出しの並び(head)に合わせた1行にする。その地点が持たない項目は空欄
function rowFor(head, p) {
  const blank = function (v) { return v === null || v === undefined ? '' : v; };
  return head.map(function (t) {
    switch (t) {
      case 'ID': return blank(p.id);
      case '緯度': return p.lat;
      case '経度': return p.lon;
      case 'メリット': return blank(p.merit);
      case '測定日': return blank(p.date);
      case '測定時刻': return blank(p.time);
      case 'メモ': return blank(p.memo);
      case '種別': return KIND_LABEL[p.kind];
      case '容量': return blank(p.capacity);
      case '登録日時': return blank(p.created);
      case '登録者': return blank(p.author);
      case '更新日時': return blank(p.updated);
      case '更新者': return blank(p.updater);
    }
    return '';
  });
}

function toRow(key, p) {
  return rowFor(SHEETS[key].head, p);
}

// 地点のシートの1行を地点にする。緯度・経度・メリットが読めない行は null(画面には出さない)
function toPoint(key, r) {
  const v = {};
  SHEETS[key].head.forEach(function (t, i) { v[t] = r[i] === undefined ? '' : r[i]; });
  const text = function (t) { return v[t] === undefined ? '' : String(v[t]).trim(); };
  const lat = parseFloat(v['緯度']);
  const lon = parseFloat(v['経度']);
  if (!isFinite(lat) || !isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
  const kind = kindIn(key, text('種別'));
  let merit = null;
  if (kind === 'point') {
    if (!/^[0-5]$/.test(text('メリット'))) return null;
    merit = Number(text('メリット'));
  }
  const p = {
    id: text('ID'), lat: lat, lon: lon, kind: kind, merit: merit, capacity: capacityOf(kind, text('容量')),
    memo: v['メモ'] === undefined ? '' : String(v['メモ']), date: text('測定日'), time: text('測定時刻'),
    created: text('登録日時'), author: text('登録者'),
  };
  if (text('更新日時')) {
    p.updated = text('更新日時');
    p.updater = text('更新者');
  }
  return p;
}

// 地点の一覧(使うタブの分)。fillIds=true のときは、シートに手で足された行(IDが空)にIDを振る
function readPoints(fillIds) {
  const out = [];
  activeTabs().forEach(function (key) {
    const createdCol = SHEETS[key].head.indexOf('登録日時') + 1;
    dataRows(key).forEach(function (r, i) {
      const p = toPoint(key, r);
      if (!p) return;
      if (!p.id && fillIds) {
        p.id = Utilities.getUuid().replace(/-/g, '').slice(0, 12);
        if (!p.created) p.created = now();
        sheet(key).getRange(i + 2, 1).setNumberFormat('@').setValue(p.id);
        sheet(key).getRange(i + 2, createdCol).setNumberFormat('@').setValue(p.created);
      }
      out.push(p);
    });
  });
  return out;
}

// 登録済みの行数(使うタブの分)
function countPoints() {
  return activeTabs().reduce(function (n, key) { return n + dataRows(key).length; }, 0);
}

// IDから地点を探す(使うタブの中から)。key はその地点があるシート
function findPoint(id) {
  const tabs = activeTabs();
  for (let k = 0; k < tabs.length; k++) {
    const key = tabs[k];
    const rows = dataRows(key);
    for (let i = 0; i < rows.length; i++) {
      if (id && String(rows[i][0]).trim() === String(id)) {
        const p = toPoint(key, rows[i]);
        if (p) return { key: key, row: i + 2, point: p };
      }
    }
  }
  throw bad('対象の地点が見つかりません(すでに削除されたかもしれません)');
}

// 書き込む直前に、その行がまだ同じ地点かを確かめる。
// 探してから書くまでの間に、シートが手で並べ替えられたり行が消されたりすると、別の地点を書き換えてしまうため
function checkRow(found) {
  const id = String(sheet(found.key).getRange(found.row, 1, 1, 1).getDisplayValues()[0][0]).trim();
  if (id !== found.point.id) throw bad('シートが変更されたため、処理を中止しました。もう一度お試しください');
}

// 認証なしの読み取りでは個人名と履歴を返さない
function toPublic(p) {
  const q = {};
  Object.keys(p).forEach(function (k) {
    if (k !== 'author' && k !== 'updater') q[k] = p[k];
  });
  return q;
}

// 地点ごとに、更新前の状態(新しいほうから MAX_HISTORY 件)を付ける
function withHistory(points) {
  const by = {};
  activeTabs().forEach(function (key) {
    dataRows(logKey(key)).forEach(function (r) {
      if (String(r[0]).trim() !== LOG_UPDATE) return;
      // 手で直されて読めなくなった行は飛ばす(そのまま返すと、画面で履歴が開けなくなる)
      const old = toPoint(key, r.slice(LOG_HEAD.length));
      if (!old || !old.id) return;
      // at と name は、その状態を書いた日時と人。replaced は、それが書き換えられた日時
      (by[old.id] = by[old.id] || []).push({
        lat: old.lat, lon: old.lon, kind: old.kind, merit: old.merit, capacity: old.capacity,
        memo: old.memo, date: old.date, time: old.time,
        at: old.updated || old.created, name: (old.updated ? old.updater : old.author) || '',
        replaced: String(r[1]).trim(),
      });
    });
  });
  points.forEach(function (p) {
    if (by[p.id]) p.history = by[p.id].slice(-MAX_HISTORY);
  });
  return points;
}
