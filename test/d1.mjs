/* 测试用的 D1：用 Node 自带的 SQLite（node:sqlite）在内存里模拟 Cloudflare D1 的那几个方法。
   只实现 Worker 用到的部分：prepare().bind().first()/run()/all()，以及整批事务 batch()。 */
import { DatabaseSync } from 'node:sqlite';

class Stmt {
  constructor(db, sql, args = []) { this.db = db; this.sql = sql; this.args = args; }
  bind(...args) { return new Stmt(this.db, this.sql, args); }
  _exec() {
    const s = this.db.prepare(this.sql);
    if (/^\s*(SELECT|WITH)\b/i.test(this.sql)) return { results: s.all(...this.args), meta: { changes: 0 } };
    const r = s.run(...this.args);
    return { results: [], meta: { changes: Number(r.changes) } };
  }
  async first(col) { const row = this._exec().results[0] ?? null; return row && col ? row[col] : row; }
  async run() { return Object.assign({ success: true }, this._exec()); }
  async all() { return Object.assign({ success: true }, this._exec()); }
}

export function createD1() {
  const db = new DatabaseSync(':memory:');
  return {
    _db: db,
    prepare: sql => new Stmt(db, sql),
    async batch(stmts) {
      db.exec('BEGIN');
      try { const out = stmts.map(s => s._exec()); db.exec('COMMIT'); return out; }
      catch (e) { db.exec('ROLLBACK'); throw e; }
    }
  };
}
