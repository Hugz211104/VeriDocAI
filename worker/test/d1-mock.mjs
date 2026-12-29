// Lightweight Cloudflare D1-compatible adapter backed by in-memory sql.js (SQLite WASM)
// for deterministic CI & unit testing across Node 18/20/22 without native addons.
import initSqlJs from 'sql.js';

let sqlPromise = null;

function getSql() {
  if (!sqlPromise) sqlPromise = initSqlJs();
  return sqlPromise;
}

class MockStatement {
  constructor(db, sql, params = []) {
    this._db = db;
    this._sql = sql;
    this._params = params;
  }

  bind(...params) {
    return new MockStatement(this._db, this._sql, params.map((v) => (v === undefined ? null : v)));
  }

  async first() {
    const stmt = this._db.prepare(this._sql);
    try {
      stmt.bind(this._params);
      if (stmt.step()) {
        return stmt.getAsObject();
      }
      return null;
    } finally {
      stmt.free();
    }
  }

  async all() {
    const stmt = this._db.prepare(this._sql);
    const results = [];
    try {
      stmt.bind(this._params);
      while (stmt.step()) {
        results.push(stmt.getAsObject());
      }
      return { results, success: true };
    } finally {
      stmt.free();
    }
  }

  async run() {
    const stmt = this._db.prepare(this._sql);
    try {
      stmt.bind(this._params);
      stmt.step();
      return { success: true, meta: { changes: this._db.getRowsModified() } };
    } finally {
      stmt.free();
    }
  }
}

export async function createMockD1() {
  const SQL = await getSql();
  const db = new SQL.Database();
  return {
    prepare(sql) {
      return new MockStatement(db, sql);
    },
    async batch(statements) {
      const results = [];
      for (const s of statements) {
        results.push(await s.run());
      }
      return results;
    },
    close() {
      db.close();
    },
  };
}
