// 台帳の保存層。正本は Durable Object の SQLite、読み取りは起動時に読み込んだメモリ上の写しから行う。
// ・書込は必ず SQLite とメモリの両方へ同時に反映する。取り消し時は reload() でメモリを作り直す。
// ・列の意味は gas/定義.js の WK_SHEET_SCHEMAS と1対1。

export const TABLES = {
  '単位': { table: 'units', cols: ['id', 'field', 'name', 'assignees', 'status', 'stop_reason'] },
  '依頼': { table: 'requests', cols: ['id', 'unit_id', 'body', 'status', 'assignee', 'next_step', 'start_count', 'fail_streak', 'created_at', 'updated_at'] },
  '承認': { table: 'approvals', cols: ['id', 'request_id', 'kind', 'target', 'what_changes', 'audit_result', 'rollback', 'hash', 'status', 'expires_at', 'used_at'] },
  '記憶使用': { table: 'memory_usage', cols: ['date', 'ai', 'memory_id', 'request_id'] },
  '出来事': { table: 'events', cols: ['at', 'unit_id', 'request_id', 'actor', 'what'] }
};
const APPEND_ONLY = new Set(['記憶使用', '出来事']);

export class Store {
  /** db: { all(sql, ...params) → 行の配列, run(sql, ...params) } */
  constructor(db, schemas) {
    this.db = db;
    this.schemas = schemas;
    for (const { table, cols } of Object.values(TABLES)) {
      db.run(`CREATE TABLE IF NOT EXISTS ${table} (row INTEGER PRIMARY KEY, ${cols.map((c) => `${c} TEXT NOT NULL`).join(', ')})`);
    }
    db.run('CREATE TABLE IF NOT EXISTS props (k TEXT PRIMARY KEY, v TEXT NOT NULL)');
    db.run('CREATE TABLE IF NOT EXISTS files (folder TEXT NOT NULL, name TEXT NOT NULL, content TEXT NOT NULL, PRIMARY KEY (folder, name))');
    db.run('CREATE TABLE IF NOT EXISTS received (request_id TEXT NOT NULL, ai TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (request_id, ai))');
    // 状態変化・進捗の記録（追記専用。seq が画面同期の通し番号）
    db.run(`CREATE TABLE IF NOT EXISTS stream (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, type TEXT NOT NULL,
      unit_id TEXT NOT NULL, request_id TEXT NOT NULL, actor TEXT NOT NULL, command_id TEXT NOT NULL, data TEXT NOT NULL)`);
    // 受領（同じ command_id の再送は二重実行せず、最初の結果を返す）
    db.run('CREATE TABLE IF NOT EXISTS receipts (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, at_ms INTEGER NOT NULL, response TEXT NOT NULL)');
    // 通知の送信予約（台帳の確定と同じトランザクションで積み、確定後に送る）
    db.run('CREATE TABLE IF NOT EXISTS outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, target TEXT NOT NULL, payload TEXT NOT NULL, tries INTEGER NOT NULL, next_ms INTEGER NOT NULL)');
    this.reload();
  }

  reload() {
    this.sheets = {};
    this.cache = {};
    this.lastEvents = new Map();
    for (const [name, { table, cols }] of Object.entries(TABLES)) {
      const rows = [this.schemas[name].slice()];
      for (const r of this.db.all(`SELECT row, ${cols.join(', ')} FROM ${table} ORDER BY row`)) {
        if (r.row !== rows.length + 1) throw new Error(`台帳の行番号が連続していません: ${table} ${r.row}`);
        rows.push(cols.map((c) => r[c]));
      }
      this.sheets[name] = rows;
      if (APPEND_ONLY.has(name)) {
        this.cache[name] = rows.slice(1).map((r, i) => this.toObj(name, r, i + 2));
      }
    }
    for (const e of this.cache['出来事']) this.noteEvent(e);
    this.props = new Map(this.db.all('SELECT k, v FROM props').map((r) => [r.k, r.v]));
    this.files = new Map(this.db.all('SELECT folder, name, content FROM files').map((r) => [r.folder + '/' + r.name, r.content]));
    this.received = new Map(this.db.all('SELECT request_id, ai, at FROM received').map((r) => [r.request_id + '\u0000' + r.ai, r.at]));
    this.lastSeq = Number(this.db.all('SELECT COALESCE(MAX(seq), 0) AS n FROM stream')[0].n);
  }

  // ---------- 台帳5表 ----------
  toObj(name, arr, rowNo) {
    const o = {};
    this.schemas[name].forEach((c, i) => { o[c] = arr[i] == null ? '' : String(arr[i]); });
    o._row = rowNo;
    return o;
  }

  sheet(name) {
    const rows = this.sheets[name];
    return rows ? { name, getLastRow: () => rows.length } : null;
  }

  readRows(name) {
    return this.cache[name] || this.sheets[name].slice(1).map((r, i) => this.toObj(name, r, i + 2));
  }

  findById(name, id) {
    const rows = this.sheets[name];
    for (let i = 1; i < rows.length; i++) if (rows[i][0] === id) return this.toObj(name, rows[i], i + 1);
    return null;
  }

  append(name, arr) {
    const { table, cols } = TABLES[name];
    const clean = cols.map((_, i) => (arr[i] == null ? '' : String(arr[i])));
    const rowNo = this.sheets[name].length + 1;
    this.db.run(`INSERT INTO ${table} (row, ${cols.join(', ')}) VALUES (?${', ?'.repeat(cols.length)})`, rowNo, ...clean);
    this.sheets[name].push(clean);
    if (APPEND_ONLY.has(name)) {
      const obj = this.toObj(name, clean, rowNo);
      this.cache[name].push(obj);
      if (name === '出来事') {
        this.noteEvent(obj);
        if (this.onEvent) this.onEvent(obj);
      }
    }
    return rowNo;
  }

  update(name, rowNo, obj) {
    const { table, cols } = TABLES[name];
    const old = this.sheets[name][rowNo - 1];
    const next = this.schemas[name].map((c) => (obj[c] == null ? '' : String(obj[c])));
    this.db.run(`UPDATE ${table} SET ${cols.map((c) => c + ' = ?').join(', ')} WHERE row = ?`, ...next, rowNo);
    this.sheets[name][rowNo - 1] = next;
    // 担当か状態が変わったら「AIが受け取った」記録は無効
    if (name === '依頼' && (old[3] !== next[3] || old[4] !== next[4])) this.clearReceived(next[0]);
  }

  noteEvent(e) {
    if (e['依頼id']) this.lastEvents.set(e['依頼id'], { at: e['時刻'], actor: e['誰が'], what: e['何を'] });
  }
  lastEventOf(reqId) { return this.lastEvents.get(reqId) || null; }

  // ---------- AIの受け取り記録 ----------
  receivedBy(reqId, ai) {
    const at = this.received.get(reqId + '\u0000' + ai);
    return at ? { ai, at } : null;
  }
  markReceived(reqId, ai, at) {
    const k = reqId + '\u0000' + ai;
    if (this.received.has(k)) return;
    this.db.run('INSERT INTO received (request_id, ai, at) VALUES (?, ?, ?)', reqId, ai, at);
    this.received.set(k, at);
  }
  clearReceived(reqId) {
    this.db.run('DELETE FROM received WHERE request_id = ?', reqId);
    for (const k of this.received.keys()) if (k.startsWith(reqId + '\u0000')) this.received.delete(k);
  }

  // ---------- プロパティ・ファイル ----------
  getProp(k) { return this.props.has(k) ? this.props.get(k) : null; }
  setProp(k, v) {
    this.db.run('INSERT INTO props (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v', k, String(v));
    this.props.set(k, String(v));
  }
  deleteProp(k) {
    if (!this.props.has(k)) return;
    this.db.run('DELETE FROM props WHERE k = ?', k);
    this.props.delete(k);
  }

  putFile(folder, name, content) {
    if (this.files.get(folder + '/' + name) === content) return;
    this.db.run('INSERT INTO files (folder, name, content) VALUES (?, ?, ?) ON CONFLICT (folder, name) DO UPDATE SET content = excluded.content', folder, name, content);
    this.files.set(folder + '/' + name, content);
  }

  /** gas/ が使う Drive フォルダと同じ形の窓口 */
  folder(folder) {
    const iter = (list) => { let i = 0; return { hasNext: () => i < list.length, next: () => list[i++] }; };
    const file = (name) => ({
      getName: () => name,
      getBlob: () => ({ getDataAsString: () => this.files.get(folder + '/' + name) }),
      setContent: (c) => this.putFile(folder, name, String(c))
    });
    return {
      getFiles: () => iter([...this.files.keys()].filter((k) => k.startsWith(folder + '/')).map((k) => file(k.slice(folder.length + 1)))),
      getFilesByName: (n) => iter(this.files.has(folder + '/' + n) ? [file(n)] : []),
      createFile: (n, c) => { this.putFile(folder, n, String(c)); return file(n); }
    };
  }

  // ---------- 変化の記録 ----------
  seq() { return this.lastSeq; }
  pushStream(e) {
    const row = { at: e.at, type: e.type, unit_id: e.unit_id || '', request_id: e.request_id || '', actor: e.actor || '', command_id: e.command_id || '', data: e.data || {} };
    this.db.run('INSERT INTO stream (at, type, unit_id, request_id, actor, command_id, data) VALUES (?, ?, ?, ?, ?, ?, ?)',
      row.at, row.type, row.unit_id, row.request_id, row.actor, row.command_id, JSON.stringify(row.data));
    this.lastSeq = Number(this.db.all('SELECT MAX(seq) AS n FROM stream')[0].n);
    return { seq: this.lastSeq, ...row };
  }
  streamSince(seq, limit) {
    return this.db.all('SELECT * FROM stream WHERE seq > ? ORDER BY seq LIMIT ?', seq, limit).map((r) => ({ ...r, data: JSON.parse(r.data) }));
  }

  // ---------- 移行の取り込み ----------
  replaceLedger(ledger) {
    for (const { table } of Object.values(TABLES)) this.db.run(`DELETE FROM ${table}`);
    this.db.run('DELETE FROM received');
    this.db.run('DELETE FROM receipts');
    this.db.run('DELETE FROM files');
    this.db.run('DELETE FROM props WHERE k <> ?', 'WORK_SESSIONS');
    this.reload();
    for (const name of Object.keys(TABLES)) for (const row of ledger.sheets[name]) this.append(name, row);
  }
}
