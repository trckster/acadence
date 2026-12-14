import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { mkdirSync, chmodSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Provider, Schedule, WindowKind } from './domain.js';
import { windowLabels } from './format.js';

export type User = { id: string; telegram_id: string; timezone: string; anchors: string; schedule_version: number; notifications_enabled: number; five_hour?: number | null; weekly?: number | null };
export type Account = { id: string; user_id: string; provider: Provider; category: 'personal' | 'work'; credentials: string; status: string; version: number; next_poll: number; next_session: number | null; failures: number; last_error: string | null; last_success: number | null };
export type WindowRow = { account_id: string; kind: WindowKind; used: number; resets_at: number | null; generation: number; sampled_at: number; present: number };
export type Job = { id: number; account_id: string; reason: string; dedupe: string; due: number; attempts: number; account_version: number; schedule_version: number; expires: number | null };

export class Store {
  readonly db: DatabaseSync;
  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    if (path !== ':memory:') chmodSync(path, 0o600);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA foreign_keys=ON;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY, telegram_id TEXT NOT NULL UNIQUE, timezone TEXT NOT NULL,
        anchors TEXT NOT NULL DEFAULT '[]', schedule_version INTEGER NOT NULL DEFAULT 1,
        notifications_enabled INTEGER NOT NULL DEFAULT 1 CHECK(notifications_enabled IN (0,1))
      );
      CREATE TABLE IF NOT EXISTS tokens (
        hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created INTEGER NOT NULL, expires INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS devices (
        hash TEXT PRIMARY KEY, code_hash TEXT NOT NULL UNIQUE, timezone TEXT NOT NULL,
        user_id TEXT REFERENCES users(id) ON DELETE CASCADE, expires INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        provider TEXT NOT NULL CHECK(provider IN ('claude','codex')), category TEXT NOT NULL CHECK(category IN ('personal','work')),
        credentials TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', version INTEGER NOT NULL DEFAULT 1,
        next_poll INTEGER NOT NULL DEFAULT 0, next_session INTEGER, failures INTEGER NOT NULL DEFAULT 0,
        last_error TEXT, last_success INTEGER
      );
      CREATE TABLE IF NOT EXISTS windows (
        account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        kind TEXT NOT NULL, used REAL NOT NULL, resets_at INTEGER, generation INTEGER NOT NULL DEFAULT 0,
        sampled_at INTEGER NOT NULL, present INTEGER NOT NULL DEFAULT 1, PRIMARY KEY(account_id,kind)
      );
      CREATE TABLE IF NOT EXISTS observations (
        id INTEGER PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        sampled_at INTEGER NOT NULL, snapshot TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS jobs (
        id INTEGER PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        reason TEXT NOT NULL, dedupe TEXT NOT NULL UNIQUE, due INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0, account_version INTEGER NOT NULL,
        schedule_version INTEGER NOT NULL, expires INTEGER
      );
      CREATE INDEX IF NOT EXISTS jobs_due ON jobs(due);
      CREATE UNIQUE INDEX IF NOT EXISTS jobs_account ON jobs(account_id);
      CREATE TABLE IF NOT EXISTS notifications (
        id INTEGER PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        account_id TEXT REFERENCES accounts(id) ON DELETE CASCADE,
        dedupe TEXT NOT NULL UNIQUE, body TEXT NOT NULL, due INTEGER NOT NULL, sent INTEGER, attempts INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS notifications_due ON notifications(sent,due);
      CREATE INDEX IF NOT EXISTS observations_time ON observations(sampled_at);
    `);
    if (!this.all<{ name: string }>('PRAGMA table_info(users)').some(column => column.name === 'notifications_enabled')) {
      this.db.exec('ALTER TABLE users ADD COLUMN notifications_enabled INTEGER NOT NULL DEFAULT 1 CHECK(notifications_enabled IN (0,1))');
    }
    if (this.all<{ name: string }>('PRAGMA table_info(accounts)').some(column => column.name === 'label')) {
      // Rebuild without the legacy label uniqueness constraint, preserving IDs and dependents.
      this.db.exec('PRAGMA foreign_keys=OFF');
      try {
        this.transaction(() => {
          this.db.exec(`
            CREATE TABLE accounts_new (
              id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
              provider TEXT NOT NULL CHECK(provider IN ('claude','codex')),
              category TEXT NOT NULL CHECK(category IN ('personal','work')),
              credentials TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', version INTEGER NOT NULL DEFAULT 1,
              next_poll INTEGER NOT NULL DEFAULT 0, next_session INTEGER, failures INTEGER NOT NULL DEFAULT 0,
              last_error TEXT, last_success INTEGER
            );
            INSERT INTO accounts_new SELECT id,user_id,provider,
              CASE WHEN lower(trim(label))='work' THEN 'work' ELSE 'personal' END,
              credentials,status,version,next_poll,next_session,failures,last_error,last_success FROM accounts;
            DROP TABLE accounts;
            ALTER TABLE accounts_new RENAME TO accounts;
          `);
          if (this.all('PRAGMA foreign_key_check').length) throw new Error('Account migration failed foreign key validation');
        });
      } finally { this.db.exec('PRAGMA foreign_keys=ON'); }
    }
    if (!this.all<{ name: string }>('PRAGMA table_info(accounts)').some(column => column.name === 'notification_override')) {
      this.db.exec('ALTER TABLE accounts ADD COLUMN notification_override INTEGER CHECK(notification_override IN (0,1))');
    }
    this.transaction(() => {
      for (const column of ['five_hour', 'weekly']) {
        for (const table of ['users', 'accounts']) {
          if (this.all<{ name: string }>(`PRAGMA table_info(${table})`).some(c => c.name === column)) continue;
          this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} INTEGER CHECK(${column} IN (0,1))`);
          if (table === 'accounts') this.db.exec(`UPDATE accounts SET ${column}=notification_override`);
        }
      }
    });
    this.db.exec(`CREATE TEMP VIEW account_notifications AS
      SELECT a.id, a.user_id, coalesce(a.notification_override,u.notifications_enabled) AS enabled,
        coalesce(a.five_hour,u.five_hour,u.notifications_enabled) AS five_hour,
        coalesce(a.weekly,u.weekly,u.notifications_enabled) AS weekly
      FROM accounts a JOIN users u ON u.id=a.user_id`);
  }
  run(sql: string, ...args: SQLInputValue[]) { return this.db.prepare(sql).run(...args); }
  get<T>(sql: string, ...args: SQLInputValue[]): T | undefined { return this.db.prepare(sql).get(...args) as T | undefined; }
  all<T>(sql: string, ...args: SQLInputValue[]): T[] { return this.db.prepare(sql).all(...args) as T[]; }
  transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = work(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  schedule(user: User): Schedule { return { anchors: JSON.parse(user.anchors), timezone: user.timezone }; }
  setNotifications(userId: string, accountId: string | null, enabled: boolean, window?: 'five_hour' | 'weekly') {
    this.transaction(() => {
      const columns = window ? [window] : ['five_hour', 'weekly'];
      const value = Number(enabled);
      if (accountId === null) {
        const defaults = window ? columns : [...columns, 'notifications_enabled'];
        this.run(`UPDATE users SET ${defaults.map(c => c + '=?').join(',')} WHERE id=?`, ...defaults.map(() => value), userId);
      }
      const overrides = window ? columns : [...columns, 'notification_override'];
      this.run(`UPDATE accounts SET ${overrides.map(c => c + '=?').join(',')} WHERE user_id=? AND (? IS NULL OR id=?)`,
        ...overrides.map(() => accountId === null ? null : value), userId, accountId, accountId);
      if (enabled) return;
      const pending = this.all<{ id: number; account_id: string; dedupe: string; body: string }>(
        'SELECT * FROM notifications WHERE sent IS NULL AND user_id=? AND account_id IS NOT NULL AND (? IS NULL OR account_id=?)', userId, accountId, accountId);
      for (const item of pending) {
        const body = window ? this.filterAlert(userId, item.account_id, item.dedupe, item.body) : null;
        if (body === null) this.run('DELETE FROM notifications WHERE id=?', item.id);
        else if (body !== item.body) this.run('UPDATE notifications SET body=? WHERE id=?', body, item.id);
      }
    });
  }
  private filterAlert(userId: string, accountId: string, dedupe: string, body: string) {
    const prefs = this.get<{ enabled: number; five_hour: number; weekly: number }>(
      'SELECT * FROM account_notifications WHERE id=? AND user_id=?', accountId, userId);
    if (!prefs) return null;
    const prefix = `reminder:${accountId}:`;
    if (dedupe.startsWith(prefix)) {
      return (dedupe.startsWith(prefix + 'five_hour:') ? prefs.five_hour : prefs.weekly) ? body : null;
    }
    if (dedupe.startsWith(`reset:${accountId}:`)) {
      // Combined resets already queued by older servers have one line per quota.
      const lines = body.split('\n');
      const quotas = lines.slice(2).filter(line => line.startsWith(windowLabels.five_hour + ':') ? prefs.five_hour : prefs.weekly);
      return quotas.length ? [...lines.slice(0, 2), ...quotas].join('\n') : null;
    }
    return prefs.enabled ? body : null;
  }
  notify(userId: string, accountId: string | null, dedupe: string, body: string, now: number) {
    const filtered = accountId === null ? body : this.filterAlert(userId, accountId, dedupe, body);
    if (filtered !== null) this.run(`INSERT OR IGNORE INTO notifications(user_id,account_id,dedupe,body,due)
      SELECT id,?,?,?,? FROM users WHERE id=?`, accountId, dedupe, filtered, now, userId);
  }
  close() { this.db.close(); }
}
