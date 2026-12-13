import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/db.js';
import { Vault, hash } from '../src/security.js';
import { Engine } from '../src/engine.js';
import { createApi } from '../src/api.js';
import { Telegram } from '../src/telegram.js';
import { ProviderError } from '../src/providers.js';

async function fixture() {
  const store = new Store(':memory:');
  const vault = new Vault(Buffer.alloc(32, 1).toString('base64'));
  const engine = new Engine(store, vault, { execute: async () => ({ windows: [] }) });
  const telegram = new Telegram(store, async () => ({}));
  const app = await createApi(store, vault, engine, 'acadence_test_bot');
  const login = async (id: number, timezone = 'Europe/Rome') => {
    const start = await app.inject({ method: 'POST', url: '/v1/auth/device', payload: { timezone } });
    assert.equal(start.statusCode, 200);
    const { device, url } = start.json();
    const code = new URL(url).searchParams.get('start');
    telegram.accept({ message: { chat: { type: 'private', id }, from: { id }, text: `/start ${code}` } });
    const response = await app.inject({ method: 'POST', url: '/v1/auth/poll', payload: { device } });
    assert.equal(response.statusCode, 200);
    return { authorization: `Bearer ${response.json().token}` };
  };
  return { store, vault, engine, telegram, app, login, close: async () => { await app.close(); store.close(); } };
}
const credentials = { auth_mode: 'chatgpt', tokens: { access_token: 'access-secret', refresh_token: 'refresh-secret', id_token: `header.${Buffer.from(JSON.stringify({ email: 'test@example.com' })).toString('base64url')}.signature` } };
test('notification preferences require authentication, validate booleans, and isolate users and sessions', async () => {
  const f = await fixture();
  try {
    const url = '/v1/notifications';
    for (const method of ['GET', 'PUT'] as const) {
      assert.equal((await f.app.inject({ method, url, ...(method === 'PUT' ? { payload: { enabled: false } } : {}) })).statusCode, 401);
      assert.equal((await f.app.inject({ method, url, headers: { authorization: 'Bearer invalid' }, ...(method === 'PUT' ? { payload: { enabled: false } } : {}) })).statusCode, 401);
    }
    const headers = await f.login(1);
    const other = await f.login(2);
    const read = async (auth = headers) => (await f.app.inject({ url, headers: auth })).json();
    assert.deepEqual(await read(), { enabled: true });
    for (const payload of [{}, { enabled: 'false' }, { enabled: 0 }, { enabled: null }, { enabled: false, user_id: 'other' }]) {
      assert.equal((await f.app.inject({ method: 'PUT', url, headers, payload })).statusCode, 400);
      assert.deepEqual(await read(), { enabled: true });
    }
    for (let i = 0; i < 2; i++) {
      const response = await f.app.inject({ method: 'PUT', url, headers, payload: { enabled: false } });
      assert.equal(response.statusCode, 200);
      assert.deepEqual(response.json(), { enabled: false });
    }
    assert.deepEqual(await read(), { enabled: false });
    assert.deepEqual(await read(other), { enabled: true });
    const secondSession = await f.login(1);
    assert.deepEqual(await read(secondSession), { enabled: false });
    assert.equal((await f.app.inject({ method: 'PUT', url, headers: secondSession, payload: { enabled: true } })).statusCode, 200);
    assert.deepEqual(await read(), { enabled: true });
  } finally { await f.close(); }
});

test('disabling notifications clears only owned unsent alerts and preserves monitoring and bot replies', async () => {
  const f = await fixture();
  try {
    const headers = await f.login(1);
    const other = await f.login(2);
    const add = async (auth: typeof headers) => (await f.app.inject({ method: 'POST', url: '/v1/accounts', headers: auth, payload: { provider: 'codex', category: 'personal', credentials } })).json().id as string;
    const id = await add(headers);
    const otherId = await add(other);
    const userId = f.store.get<{ user_id: string }>('SELECT user_id FROM accounts WHERE id=?', id)!.user_id;
    const otherUserId = f.store.get<{ user_id: string }>('SELECT user_id FROM accounts WHERE id=?', otherId)!.user_id;
    const endpoint = `/v1/accounts/${id}/notifications`;
    assert.equal((await f.app.inject({ method: 'PUT', url: endpoint, headers: other, payload: { enabled: false } })).statusCode, 404);
    assert.equal((await f.app.inject({ method: 'PUT', url: endpoint, headers, payload: { enabled: 'false' } })).statusCode, 400);
    f.store.notify(userId, id, 'sent', 'Already sent', 0);
    f.store.run("UPDATE notifications SET sent=1 WHERE dedupe='sent'");
    for (const dedupe of ['reset:queued', 'reminder:queued', 'paused:queued', 'error:queued']) f.store.notify(userId, id, dedupe, 'Queued', 0);
    f.store.notify(otherUserId, otherId, 'other', 'Other user alert', 0);
    await f.app.inject({ method: 'PUT', url: '/v1/notifications', headers, payload: { enabled: false } });
    for (const dedupe of ['reset:muted', 'reminder:muted', 'paused:muted', 'error:muted']) {
      f.store.notify(userId, id, dedupe, 'Muted', 0);
    }
    const sent: { chat_id: string; text: string }[] = [];
    const telegram = new Telegram(f.store, async (_method, data) => { sent.push(data as typeof sent[number]); }, undefined, async () => []);
    await telegram.accept({ update_id: 10, message: { chat: { type: 'private', id: 1 }, from: { id: 1 }, text: '/see' } });
    await telegram.accept({ update_id: 11, message: { chat: { type: 'private', id: 1 }, from: { id: 1 }, text: '/help' } });
    await telegram.send();
    assert.equal(sent.filter(item => item.chat_id === '1').length, 3, 'login confirmation and both command replies are delivered while muted');
    assert.ok(sent.some(item => item.chat_id === '1' && item.text === 'No accounts connected'));
    assert.ok(sent.some(item => item.chat_id === '2' && item.text === 'Other user alert'));
    assert.equal(f.store.all("SELECT * FROM notifications WHERE dedupe LIKE '%:queued' OR dedupe LIKE '%:muted'").length, 0);
    assert.equal(f.store.get<{ sent: number }>("SELECT sent FROM notifications WHERE dedupe='sent'")!.sent, 1);
    assert.equal((await f.app.inject({ method: 'POST', url: '/v1/trigger', headers })).json().queued, 1);
    assert.equal(f.store.get<{ status: string }>('SELECT status FROM accounts WHERE id=?', id)!.status, 'active');
    await f.app.inject({ method: 'PUT', url: endpoint, headers, payload: { enabled: true } });
    f.store.notify(userId, id, 'new-alert', 'New alert', 0);
    await telegram.send();
    assert.equal(sent.filter(item => item.text === 'New alert').length, 1);
  } finally { await f.close(); }
});

test('disabling notifications during dispatch cancels the remaining alerts in the selected batch', async () => {
  const f = await fixture();
  let release = () => {};
  try {
    const headers = await f.login(1);
    await f.telegram.send();
    const id = (await f.app.inject({ method: 'POST', url: '/v1/accounts', headers, payload: { provider: 'codex', category: 'personal', credentials } })).json().id;
    const userId = f.store.get<{ user_id: string }>('SELECT user_id FROM accounts WHERE id=?', id)!.user_id;
    f.store.notify(userId, id, 'first', 'Already in flight', 0);
    f.store.notify(userId, id, 'second', 'Still queued', 0);
    const sent: string[] = [];
    let started = () => {};
    const entered = new Promise<void>(resolve => { started = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const telegram = new Telegram(f.store, async (_method, data) => {
      sent.push((data as { text: string }).text);
      started();
      await gate;
    });
    const sending = telegram.send();
    await entered;
    await f.app.inject({ method: 'PUT', url: '/v1/notifications', headers, payload: { enabled: false } });
    release();
    await sending;
    assert.deepEqual(sent, ['Already in flight']);
    assert.equal(f.store.all('SELECT * FROM notifications WHERE account_id=? AND sent IS NULL', id).length, 0);
  } finally { release(); await f.close(); }
});

test('disabling notifications during reminder refresh prevents its Telegram request', async () => {
  const f = await fixture();
  let release = () => {};
  try {
    const headers = await f.login(1);
    await f.telegram.send();
    const id = (await f.app.inject({ method: 'POST', url: '/v1/accounts', headers, payload: { provider: 'codex', category: 'personal', credentials } })).json().id;
    const userId = f.store.get<{ user_id: string }>('SELECT user_id FROM accounts WHERE id=?', id)!.user_id;
    f.store.notify(userId, id, 'reminder:refreshing', 'Stale reminder', 0);
    let calls = 0;
    let started = () => {};
    const entered = new Promise<void>(resolve => { started = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const telegram = new Telegram(f.store, async () => { calls++; }, async () => {
      started();
      await gate;
      return 'Fresh reminder';
    });
    const sending = telegram.send();
    await entered;
    await f.app.inject({ method: 'PUT', url: '/v1/notifications', headers, payload: { enabled: false } });
    release();
    await sending;
    assert.equal(calls, 0);
    assert.equal(f.store.all('SELECT * FROM notifications WHERE account_id=?', id).length, 0);
  } finally { release(); await f.close(); }
});

test('on-demand usage is scoped, fresh, locked against overlap, and hides stale data on failure', async () => {
  const f = await fixture();
  let release = () => {};
  try {
    const headers = await f.login(1);
    const other = await f.login(2);
    const id = (await f.app.inject({ method: 'POST', url: '/v1/accounts', headers, payload: { provider: 'codex', category: 'personal', credentials } })).json().id;
    const url = `/v1/accounts/${id}/usage`;
    f.store.run('INSERT INTO windows(account_id,kind,used,resets_at,sampled_at) VALUES(?,?,?,?,?)', id, 'weekly', 99, null, 1);
    let calls = 0;
    let started = () => {};
    const entered = new Promise<void>(resolve => { started = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    f.engine.providers.execute = async (_provider, _credentials, action) => {
      calls++;
      assert.equal(action, 'poll');
      started();
      await gate;
      return { windows: [{ kind: 'weekly', used: 12, resetsAt: null }] };
    };
    assert.equal((await f.app.inject({ method: 'POST', url })).statusCode, 401);
    assert.equal((await f.app.inject({ method: 'POST', url, headers: other })).statusCode, 404);
    assert.equal(calls, 0);
    for (let i = 0; i < f.engine.concurrency; i++) f.engine.busy.add(`other-account-${i}`);
    const full = await f.app.inject({ method: 'POST', url, headers });
    assert.equal(full.statusCode, 200);
    assert.deepEqual(full.json(), { limits: [], refreshError: 'account operation in progress; retry shortly' });
    assert.equal(calls, 0);
    f.engine.busy.clear();
    const pending = f.app.inject({ method: 'POST', url, headers });
    void pending.then(() => {});
    await entered;
    const busy = (await f.app.inject({ method: 'POST', url, headers })).json();
    assert.deepEqual(busy.limits, []);
    assert.match(busy.refreshError, /operation in progress/);
    assert.equal((await f.app.inject({ method: 'DELETE', url: `/v1/accounts/${id}`, headers })).statusCode, 409);
    await f.engine.tick();
    assert.equal(calls, 1);
    release();
    const fresh = (await pending).json();
    assert.equal(fresh.refreshError, null);
    assert.deepEqual(fresh.limits, [{ kind: 'weekly', used: 12, resetsAt: null }]);
    assert.equal(f.engine.busy.size, 0);
    f.engine.providers.execute = async () => { throw new ProviderError('unavailable'); };
    const failed = (await f.app.inject({ method: 'POST', url, headers })).json();
    assert.deepEqual(failed.limits, []);
    assert.equal(failed.refreshError, 'unavailable');
    assert.equal(f.store.get<{ used: number }>('SELECT used FROM windows WHERE account_id=?', id)!.used, 12);
    assert.equal(f.engine.busy.size, 0);
    f.engine.providers.execute = async () => { throw new ProviderError('auth'); };
    const expired = (await f.app.inject({ method: 'POST', url, headers })).json();
    assert.equal(expired.status, 'reauth_required');
    assert.deepEqual(expired.limits, []);
    const skipped = (await f.app.inject({ method: 'POST', url, headers })).json();
    assert.equal(skipped.refreshError, 'reauthentication required');
    assert.deepEqual(skipped.limits, []);
  } finally { release(); await f.close(); }
});
test('Telegram sign-in binds identity, stores first timezone, hashes bearer tokens and consumes device once', async () => {
  const f = await fixture();
  try {
    const start = (await f.app.inject({ method: 'POST', url: '/v1/auth/device', payload: { timezone: 'Asia/Tokyo' } })).json();
    const code = new URL(start.url).searchParams.get('start');
    f.telegram.accept({ message: { chat: { type: 'group', id: 1 }, from: { id: 1 }, text: `/start ${code}` } });
    assert.equal((await f.app.inject({ method: 'POST', url: '/v1/auth/poll', payload: { device: start.device } })).statusCode, 202);
    f.telegram.accept({ message: { chat: { type: 'private', id: 1 }, from: { id: 1 }, text: `/start ${code}` } });
    const result = await f.app.inject({ method: 'POST', url: '/v1/auth/poll', payload: { device: start.device } });
    const token = result.json().token;
    assert.equal(f.store.get<{ hash: string }>('SELECT hash FROM tokens')!.hash, hash(token));
    assert.equal((await f.app.inject({ method: 'POST', url: '/v1/auth/poll', payload: { device: start.device } })).statusCode, 410);
    const headers = await f.login(1, 'UTC');
    assert.equal((await f.app.inject({ url: '/v1/schedule', headers })).json().timezone, 'Asia/Tokyo');
  } finally { await f.close(); }
});
test('accounts, schedules, triggers and deletion stay within each tenant', async () => {
  const f = await fixture();
  try {
    const a = await f.login(1);
    const b = await f.login(2);
    const response = await f.app.inject({ method: 'POST', url: '/v1/accounts', headers: a, payload: { provider: 'codex', category: 'work', credentials } });
    const id = response.json().id;
    assert.equal(response.statusCode, 200);
    assert.ok(!JSON.stringify(f.store.all('SELECT credentials FROM accounts')).includes('access-secret'));
    const list = await f.app.inject({ url: '/v1/accounts', headers: a });
    assert.ok(!list.body.includes('access-secret'));
    assert.ok(!list.body.includes('credentials'));
    assert.equal((await f.app.inject({ url: '/v1/accounts', headers: b })).json().length, 0);
    for (const method of ['PUT','DELETE'] as const) {
      assert.equal((await f.app.inject({ method, url: `/v1/accounts/${id}`, headers: b, ...(method === 'PUT' ? { payload: { credentials } } : {}) })).statusCode, 404);
    }
    await f.app.inject({ method: 'PUT', url: '/v1/schedule', headers: a, payload: { anchors: ['13:00','06:00','06:00'], timezone: 'UTC' } });
    assert.deepEqual((await f.app.inject({ url: '/v1/schedule', headers: a })).json().anchors, ['06:00','13:00']);
    assert.deepEqual((await f.app.inject({ url: '/v1/schedule', headers: b })).json().anchors, []);
    await f.app.inject({ method: 'POST', url: '/v1/trigger', headers: a, payload: {} });
    await f.app.inject({ method: 'POST', url: '/v1/trigger', headers: a, payload: {} });
    assert.equal(f.store.all('SELECT * FROM jobs').length, 1);
    f.engine.busy.add(id);
    assert.equal((await f.app.inject({ method: 'DELETE', url: `/v1/accounts/${id}`, headers: a })).statusCode, 409);
    f.engine.busy.delete(id);
    assert.equal((await f.app.inject({ method: 'DELETE', url: `/v1/accounts/${id}`, headers: a })).statusCode, 200);
    assert.equal(f.store.all('SELECT * FROM jobs').length, 0);
    await f.app.inject({ method: 'DELETE', url: '/v1/auth', headers: a });
    assert.equal((await f.app.inject({ url: '/v1/accounts', headers: a })).statusCode, 401);
    assert.equal((await f.app.inject({ url: '/v1/accounts', headers: b })).statusCode, 200);
  } finally { await f.close(); }
});
test('validation and failed authentication never reflect credentials', async () => {
  const f = await fixture();
  try {
    assert.equal((await f.app.inject({ url: '/v1/accounts' })).statusCode, 401);
    const headers = await f.login(1);
    const result = await f.app.inject({ method: 'POST', url: '/v1/accounts', headers, payload: { provider: 'codex', category: 'work', credentials: { secret: 'super-sensitive' } } });
    assert.equal(result.statusCode, 400);
    assert.ok(!result.body.includes('super-sensitive'));
    assert.equal((await f.app.inject({ method: 'PUT', url: '/v1/schedule', headers, payload: { timezone: 'Not/Real', anchors: ['25:90'] } })).statusCode, 400);
    assert.equal((await f.app.inject({ url: '/health' })).statusCode, 200);
  } finally { await f.close(); }
});
test('Telegram outbox retains failures and sends only to the associated user', async () => {
  const f = await fixture();
  try {
    await f.login(123);
    const sent: any[] = [];
    let fail = true;
    const telegram = new Telegram(f.store, async (_method, body) => { if (fail) throw new Error('offline'); sent.push(body); });
    await telegram.send();
    assert.equal(f.store.get<{ attempts: number }>('SELECT attempts FROM notifications')!.attempts, 1);
    fail = false;
    await telegram.send(Date.now() + 120_000);
    assert.equal(sent[0].chat_id, '123');
    await telegram.send(Date.now() + 120_000);
    assert.equal(sent.length, 1);
  } finally { await f.close(); }
});


test('account identity is service, type and email, and reauth preserves identity', async () => {
  const f = await fixture();
  try {
    const headers = await f.login(1);
    const other = await f.login(2);
    const codex = (email: string) => ({ ...credentials, tokens: { ...credentials.tokens,
      id_token: `header.${Buffer.from(JSON.stringify({ email })).toString('base64url')}.signature` } });
    const connect = (email: string, category = 'personal', auth = headers) => f.app.inject({
      method: 'POST', url: '/v1/accounts', headers: auth, payload: { provider: 'codex', category, credentials: codex(email) }
    });
    const first = await connect('first@example.com');
    assert.equal(first.statusCode, 200);
    assert.equal((await connect('second@example.com')).statusCode, 200);
    assert.equal((await connect('FIRST@example.com')).statusCode, 409);
    assert.equal((await connect('first@example.com', 'work')).statusCode, 200);
    assert.equal((await connect('first@example.com', 'personal', other)).statusCode, 200);
    assert.equal((await connect('third@example.com', 'arbitrary')).statusCode, 400);
    assert.equal((await connect('invalid')).statusCode, 400);
    const claude = await f.app.inject({ method: 'POST', url: '/v1/accounts', headers, payload: {
      provider: 'claude', category: 'personal', credentials: { email: 'first@example.com', claudeAiOauth: {
        accessToken: 'a', refreshToken: 'r', expiresAt: 123, scopes: []
      } }
    } });
    assert.equal(claude.statusCode, 200);
    const url = `/v1/accounts/${first.json().id}`;
    assert.equal((await f.app.inject({ method: 'PUT', url, headers, payload: { credentials: codex('second@example.com') } })).statusCode, 409);
    assert.equal((await f.app.inject({ method: 'PUT', url, headers, payload: { credentials: codex('FIRST@example.com') } })).statusCode, 200);
    const rows = (await f.app.inject({ url: '/v1/accounts', headers })).json();
    assert.equal(rows.length, 4);
    assert.ok(rows.every((row: any) => !('label' in row) && row.category && row.email));
  } finally { await f.close(); }
});

test('legacy duplicate identities can reauthenticate without allowing new duplicates', async () => {
  const f = await fixture();
  try {
    const headers = await f.login(1);
    const connected = await f.app.inject({ method: 'POST', url: '/v1/accounts', headers,
      payload: { provider: 'codex', category: 'personal', credentials } });
    const id = connected.json().id;
    f.store.run(`INSERT INTO accounts(id,user_id,provider,category,credentials)
      SELECT 'legacy',user_id,provider,category,? FROM accounts WHERE id=?`, f.vault.seal(credentials, 'legacy'), id);
    for (const accountId of [id, 'legacy']) {
      assert.equal((await f.app.inject({ method: 'PUT', url: `/v1/accounts/${accountId}`, headers,
        payload: { credentials } })).statusCode, 200);
    }
    assert.equal((await f.app.inject({ method: 'POST', url: '/v1/accounts', headers,
      payload: { provider: 'codex', category: 'personal', credentials } })).statusCode, 409);
    f.store.run('UPDATE accounts SET credentials=? WHERE id=?',
      f.vault.seal({ ...credentials, tokens: { ...credentials.tokens, id_token: 'email-unavailable' } }, 'legacy'), 'legacy');
    assert.equal((await f.app.inject({ method: 'PUT', url: '/v1/accounts/legacy', headers,
      payload: { credentials } })).statusCode, 409);
  } finally { await f.close(); }
});

for (const action of ['reauth', 'connect']) {
  test(`${action} resumes a paused account, while usage and triggers leave it paused`, async () => {
    const f = await fixture();
    try {
      const headers = await f.login(1);
      const payload = { provider: 'codex', category: 'personal', credentials };
      const id = (await f.app.inject({ method: 'POST', url: '/v1/accounts', headers, payload })).json().id;
      let calls = 0;
      f.engine.providers.execute = async () => { calls++; throw new ProviderError('quota_schema'); };
      await f.app.inject({ method: 'POST', url: `/v1/accounts/${id}/usage`, headers });
      await f.app.inject({ method: 'POST', url: `/v1/accounts/${id}/usage`, headers });
      assert.equal((await f.app.inject({ method: 'POST', url: '/v1/trigger', headers })).json().queued, 0);
      assert.equal(calls, 1);
      const resumed = await f.app.inject(action === 'reauth'
        ? { method: 'PUT', url: `/v1/accounts/${id}`, headers, payload: { credentials } }
        : { method: 'POST', url: '/v1/accounts', headers, payload });
      assert.equal(resumed.statusCode, 200);
      const accounts = (await f.app.inject({ url: '/v1/accounts', headers })).json();
      assert.equal(accounts.length, 1);
      assert.equal(accounts[0].id, id);
      assert.equal(accounts[0].status, 'active');
      assert.equal(accounts[0].lastError, null);
      f.engine.providers.execute = async () => { calls++; return { windows: [{ kind: 'weekly', used: 10, resetsAt: null }] }; };
      await f.engine.tick();
      assert.equal(calls, 2);
      assert.equal((await f.app.inject({ method: 'POST', url: '/v1/accounts', headers, payload })).statusCode, 409);
    } finally { await f.close(); }
  });
}

for (const failSend of [false, true]) {
  test(`pausing cancels cached Telegram reminders without changing a replacement warning (${failSend})`, async () => {
    const f = await fixture();
    try {
      const headers = await f.login(1);
      const id = (await f.app.inject({ method: 'POST', url: '/v1/accounts', headers,
        payload: { provider: 'codex', category: 'personal', credentials } })).json().id;
      f.store.run('DELETE FROM notifications');
      const account = f.store.get<import('../src/db.js').Account>('SELECT * FROM accounts WHERE id=?', id)!;
      f.store.notify(account.user_id, id, 'reminder:one', 'first', Date.now());
      f.store.notify(account.user_id, id, 'reminder:two', 'second', Date.now());
      const sent: string[] = [];
      const sender = new Telegram(f.store, async (_method, data) => {
        sent.push((data as { text: string }).text);
        if (sent.length === 1) {
          f.engine.failure(account, new ProviderError('quota_schema'), 1, Date.now());
          if (failSend) throw new Error('send failed');
        }
      }, async (_accountId, dedupe) => dedupe === 'reminder:one' ? 'first' : 'second');
      await sender.send();
      assert.deepEqual(sent, ['first']);
      const warning = f.store.get<{ sent: number | null; attempts: number }>('SELECT sent,attempts FROM notifications')!;
      assert.equal(warning.sent, null);
      assert.equal(warning.attempts, 0);
      await sender.send();
      assert.equal(sent.length, 2);
      assert.match(sent[1]!, /Monitoring paused/);
      const usage = (await f.app.inject({ method: 'POST', url: `/v1/accounts/${id}/usage`, headers })).json();
      assert.equal(usage.status, 'monitoring_paused');
      assert.equal(usage.lastError, 'quota_schema');
      assert.deepEqual(usage.pending, []);
      assert.deepEqual(usage.limits, []);
    } finally { await f.close(); }
  });
}
