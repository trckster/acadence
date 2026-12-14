import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/db.js';

test('notification preference migration defaults existing users to enabled and survives reopening', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'acadence-notifications-migration-'));
  const path = join(dir, 'db.sqlite');
  try {
    const legacy = new Store(path);
    legacy.run("INSERT INTO users(id,telegram_id,timezone) VALUES('u','1','UTC')");
    legacy.db.exec('DROP VIEW account_notifications; ALTER TABLE accounts DROP COLUMN notification_override; ALTER TABLE users DROP COLUMN notifications_enabled');
    legacy.close();
    const migrated = new Store(path);
    try {
      assert.equal(migrated.get<{ notifications_enabled: number }>("SELECT * FROM users WHERE id='u'")!.notifications_enabled, 1);
      migrated.run("INSERT INTO users(id,telegram_id,timezone) VALUES('new','2','UTC')");
      assert.equal(migrated.get<{ notifications_enabled: number }>("SELECT * FROM users WHERE id='new'")!.notifications_enabled, 1);
      migrated.run("UPDATE users SET notifications_enabled=0 WHERE id='u'");
    } finally { migrated.close(); }
    const reopened = new Store(path);
    try {
      assert.equal(reopened.get<{ notifications_enabled: number }>("SELECT * FROM users WHERE id='u'")!.notifications_enabled, 0);
      assert.deepEqual(reopened.all('PRAGMA foreign_key_check'), []);
    } finally { reopened.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('legacy account migration preserves accounts and dependencies and removes label uniqueness', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'acadence-migration-'));
  const path = join(dir, 'db.sqlite');
  try {
    const initial = new Store(path);
    initial.run("INSERT INTO users(id,telegram_id,timezone,anchors) VALUES('u','1','UTC','[\"06:00\"]')");
    for (const id of ['a','b','c']) {
      initial.run("INSERT INTO accounts(id,user_id,provider,category,credentials,next_session) VALUES(?,'u','codex','personal',?,123)", id, `encrypted-${id}`);
    }
    initial.run("INSERT INTO windows(account_id,kind,used,sampled_at) VALUES('a','weekly',12,1)");
    initial.run("INSERT INTO observations(account_id,sampled_at,snapshot) VALUES('a',1,'{}')");
    initial.run("INSERT INTO jobs(account_id,reason,dedupe,due,account_version,schedule_version) VALUES('a','manual','job',1,1,1)");
    initial.notify('u', 'a', 'notice', 'Existing notification', 1);
    initial.close();
    const legacy = new DatabaseSync(path);
    legacy.exec(`
      ALTER TABLE accounts RENAME COLUMN category TO label;
      PRAGMA ignore_check_constraints=ON;
      UPDATE accounts SET label=CASE id WHEN 'a' THEN 'default' WHEN 'b' THEN 'work' ELSE 'custom' END;
      CREATE UNIQUE INDEX legacy_labels ON accounts(user_id,provider,label);
    `);
    legacy.close();
    for (let attempt = 0; attempt < 2; attempt++) {
      const migrated = new Store(path);
      try {
        assert.deepEqual(migrated.all<{ category: string }>('SELECT category FROM accounts ORDER BY id').map(row => row.category), ['personal','work','personal']);
        assert.equal(migrated.get<{ credentials: string }>("SELECT credentials FROM accounts WHERE id='a'")!.credentials, 'encrypted-a');
        assert.equal(migrated.get<{ next_session: number }>("SELECT next_session FROM accounts WHERE id='a'")!.next_session, 123);
        for (const table of ['windows','observations','jobs','notifications']) assert.equal(migrated.all(`SELECT * FROM ${table}`).length, 1);
        assert.deepEqual(migrated.all('PRAGMA foreign_key_check'), []);
        assert.equal(migrated.all<{ name: string }>('PRAGMA table_info(accounts)').some(column => column.name === 'label'), false);
        if (attempt === 1) {
          migrated.run("DELETE FROM accounts WHERE id='a'");
          for (const table of ['windows','observations','jobs','notifications']) assert.equal(migrated.all(`SELECT * FROM ${table}`).length, 0);
        }
      } finally { migrated.close(); }
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('window preferences trim queued resets, include Fable, and preserve unrelated alerts', () => {
  const store = new Store(':memory:');
  try {
    store.run("INSERT INTO users(id,telegram_id,timezone) VALUES('u','1','UTC')");
    const add = (id: string) => store.run("INSERT INTO accounts(id,user_id,provider,category,credentials) VALUES(?,'u','claude','personal','x')", id);
    add('a');
    const queue = (id: string) => {
      for (const kind of ['five_hour', 'weekly', 'weekly_fable']) store.notify('u', id, `reminder:${id}:${kind}:1`, kind, 0);
      store.notify('u', id, `reset:${id}:weekly:1:five_hour:1:weekly_fable:1`, 'account\nrestored\nWeek: 50%\n5h: 60%\nWeek (Fable): 70%', 0);
      store.notify('u', id, `error:${id}`, 'issue', 0);
    };
    const bodies = (id: string) => store.all<{ body: string }>('SELECT body FROM notifications WHERE account_id=? ORDER BY id', id).map(row => row.body);
    queue('a');
    store.setNotifications('u', null, false, 'weekly');
    add('b');
    queue('b');
    for (const id of ['a','b']) assert.deepEqual(bodies(id), ['five_hour', 'account\nrestored\n5h: 60%', 'issue']);
    store.setNotifications('u', 'a', false);
    store.setNotifications('u', 'a', true, 'weekly');
    assert.deepEqual(bodies('a'), []);
    queue('a');
    assert.deepEqual(bodies('a'), ['weekly', 'weekly_fable', 'account\nrestored\nWeek: 50%\nWeek (Fable): 70%']);
    store.setNotifications('u', null, false, 'five_hour');
    assert.deepEqual(bodies('b'), ['issue']);
    assert.equal(bodies('a').length, 3);
  } finally { store.close(); }
});
