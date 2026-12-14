import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, writeFile, rm, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/db.js';
import { Vault, hash, secret } from '../src/security.js';
import { Engine } from '../src/engine.js';
import { Telegram } from '../src/telegram.js';
import { createApi } from '../src/api.js';
import { seeAccounts } from '../src/accounts.js';
import { parseClaudeUsage, ProviderError } from '../src/providers.js';

async function runCli(args: string[], env: NodeJS.ProcessEnv, input = ''): Promise<string> {
  return new Promise((resolveOutput, reject) => {
    const child = execFile(process.execPath, ['--import', 'tsx', resolve('src/cli.ts'), ...args], { env, timeout: 15_000 }, (error, stdout, stderr) => {
      if (error) reject(new Error(stderr || error.message));
      else resolveOutput(stdout);
    });
    child.stdin!.end(input);
  });
}

test('help commands work at every level and removed commands and flags are rejected', async () => {
  const help = await runCli(['help'], process.env);
  assert.equal(await runCli([], process.env), help);
  const version = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version;
  assert.ok(help.startsWith(`Acadence ${version}\n`));
  for (const command of ['see', 'connect', 'disconnect', 'reauth', 'update', 'notifications']) assert.ok(help.includes(command));
  assert.doesNotMatch(help, /^  accounts\b/m);
  await assert.rejects(runCli(['accounts', 'list'], process.env), /unknown command/);
  for (const path of [[], ['see'], ['connect'], ['disconnect'], ['reauth'], ['update'], ['schedule', 'add'], ['notifications'], ['notifications', 'enable'], ['notifications', 'disable'], ['notifications', 'status']]) {
    const output = await runCli(['help', ...path], process.env);
    assert.match(output, /Usage: acadence/);
    assert.doesNotMatch(output, /--help|--version|<account>|<id>/);
  }
  assert.match(await runCli(['reauth', 'help'], process.env), /Choose an account/);
  assert.match(await runCli(['update', 'help'], process.env), /Update this installation/);
  await assert.rejects(runCli(['update'], process.env), /Self-update requires a global npm installation/);
  for (const args of [['accounts'], ['accounts', 'reauth'], ['accounts', 'connect'], ['accounts', 'disconnect'], ['--version'], ['-V'], ['usage'], ['schedule', 'update', '06:00', '07:00'], ['help', 'missing'],
    ...[[], ['connect'], ['disconnect'], ['reauth'], ['update'], ['schedule', 'add'], ['help']].flatMap(path => ['--help', '-h'].map(flag => [...path, flag]))]) {
    await assert.rejects(runCli(args, process.env), /unknown (?:command|option)|Unknown command/);
  }
});

test('notification commands persist the shared preference through the authenticated API', async () => {
  const home = await mkdtemp(join(tmpdir(), 'acadence-notifications-cli-'));
  const store = new Store(':memory:');
  const vault = new Vault(Buffer.alloc(32, 4).toString('base64'));
  const engine = new Engine(store, vault, { execute: async () => ({ windows: [] }) });
  const app = await createApi(store, vault, engine, 'test_bot');
  try {
    const url = await app.listen({ host: '127.0.0.1', port: 0 });
    const cli = (...args: string[]) => runCli(['notifications', ...args], { ...process.env, HOME: home });
    for (const command of ['status', 'enable', 'disable']) await assert.rejects(cli(command), /Run acadence login first/);
    const token = secret();
    store.run("INSERT INTO users(id,telegram_id,timezone) VALUES('owner','1','UTC')");
    store.run('INSERT INTO tokens(hash,user_id,created,expires) VALUES(?,?,?,?)', hash(token), 'owner', Date.now(), Date.now() + 60_000);
    const configDir = join(home, '.config', 'acadence');
    await mkdir(configDir, { recursive: true });
    await writeFile(join(configDir, 'client.json'), JSON.stringify({ url, token }));
    assert.equal(await cli('status'), 'Telegram notifications: enabled\n');
    assert.equal(await cli('disable'), 'Telegram notifications: disabled\n');
    assert.equal(await cli('status'), 'Telegram notifications: disabled\n');
    assert.equal(await cli('disable'), 'Telegram notifications: disabled\n');
    assert.equal(await cli('enable'), 'Telegram notifications: enabled\n');
    assert.equal(await cli('status'), 'Telegram notifications: enabled\n');
    for (const id of ['b', 'a']) {
      store.run("INSERT INTO accounts(id,user_id,provider,category,credentials) VALUES(?,'owner','claude','personal',?)",
        id, vault.seal({ claudeAiOauth: {}, email: `${id}@example.com` }, id));
    }
    const first = '1 / claude / personal / a@example.com';
    const second = '2 / claude / personal / b@example.com';
    await cli('disable');
    assert.equal(await cli('enable', '2'), `${second} / enabled\n`);
    assert.equal(await cli('status'), `${first} / disabled\n${second} / enabled\n`);
    await cli('enable', '--window', 'weekly');
    assert.equal(await cli('status'), `${first} / 5h: disabled, weekly: enabled, account issues: disabled\n${second} / enabled\n`);
    await cli('disable', '2', '--window', '5h');
    assert.match(await cli('status'), /b@example.com \/ 5h: disabled, weekly: enabled, account issues: enabled/);
    await assert.rejects(cli('disable', '--window', 'daily'), /allowed choices/i);
    for (const invalid of ['0', '3', '1.5', '1x']) await assert.rejects(cli('enable', invalid), /Invalid account number/);
    await cli('enable');
    store.notify('owner', 'a', 'first', 'First', 0);
    store.notify('owner', 'b', 'second', 'Second', 0);
    await cli('disable', '1');
    store.notify('owner', 'a', 'muted', 'Muted', 0);
    assert.deepEqual(store.all<{ dedupe: string }>('SELECT dedupe FROM notifications').map(row => row.dedupe), ['second']);
    await cli('enable');
    assert.equal(await cli('status'), `${first} / enabled\n${second} / enabled\n`);
    store.run('DELETE FROM tokens');
    await assert.rejects(cli('disable'), /HTTP 401; Sign in with acadence login/);
  } finally { await app.close(); store.close(); await rm(home, { recursive: true, force: true }); }
});

test('see carries Fable usage through polling and storage, with optional rows and saved-data labels', async () => {
  const home = await mkdtemp(join(tmpdir(), 'acadence-fable-test-'));
  const store = new Store(':memory:');
  const vault = new Vault(Buffer.alloc(32, 4).toString('base64'));
  const reset = '2030-09-25T03:59:58.821852+00:00';
  let limits: unknown[] | null = [{ kind: 'weekly_scoped', percent: 31.5, resets_at: reset, scope: { model: { display_name: 'Fable' } } }];
  let failure: ProviderError | undefined;
  const engine = new Engine(store, vault, { execute: async () => {
    if (failure) throw failure;
    return parseClaudeUsage({ five_hour: { utilization: 12, resets_at: reset }, seven_day: { utilization: 25, resets_at: reset }, limits });
  } });
  const app = await createApi(store, vault, engine, 'test_bot');
  try {
    const url = await app.listen({ host: '127.0.0.1', port: 0 });
    const token = secret();
    store.run("INSERT INTO users(id,telegram_id,timezone) VALUES('owner','1','UTC')");
    store.run('INSERT INTO tokens(hash,user_id,created,expires) VALUES(?,?,?,?)', hash(token), 'owner', Date.now(), Date.now() + 60_000);
    store.run("INSERT INTO accounts(id,user_id,provider,category,credentials) VALUES('fable','owner','claude','personal',?)",
      vault.seal({ email: 'fable@example.com', claudeAiOauth: {} }, 'fable'));
    const configDir = join(home, '.config', 'acadence');
    await mkdir(configDir, { recursive: true });
    await writeFile(join(configDir, 'client.json'), JSON.stringify({ url, token }));
    const cli = () => runCli(['see'], { ...process.env, HOME: home, TZ: 'UTC' });
    const output = await cli();
    assert.match(output, /5h: 12% used/);
    assert.match(output, /Week: 25% used/);
    assert.match(output, /Week \(Fable\): 31\.5% used; resets 2030-09-25 03:59/);
    assert.doesNotMatch(output, /last known/);
    const messages: string[] = [];
    const telegram = new Telegram(store, async (_method, data) => { messages.push((data as { text: string }).text); }, undefined,
      user => seeAccounts(store, vault, engine, user.id));
    await telegram.accept({ update_id: 1, message: { chat: { type: 'private', id: 1 }, from: { id: 1 }, text: '/see' } });
    await telegram.send();
    assert.equal(messages.join('') + '\n', output, 'Telegram /see and CLI see must show the same fresh account information');
    const saved = (await app.inject({ url: '/v1/accounts', headers: { authorization: `Bearer ${token}` } })).json()[0].limits;
    assert.deepEqual(saved.find((limit: any) => limit.kind === 'weekly_fable'), {
      kind: 'weekly_fable', used: 31.5, resetsAt: Date.parse(reset), sampledAt: store.get<{ sampled_at: number }>("SELECT sampled_at FROM windows WHERE kind='weekly_fable'")!.sampled_at
    });
    engine.busy.add('fable');
    assert.match(await cli(), /Week \(Fable\): 31\.5% used; resets 2030-09-25 03:59 \(last known; checked /);
    engine.busy.clear();
    for (const absent of [null, []]) {
      limits = absent;
      assert.doesNotMatch(await cli(), /Fable|last known/);
      assert.equal(store.get<{ present: number }>("SELECT present FROM windows WHERE kind='weekly_fable'")!.present, 0);
    }
    limits = [{ kind: 'weekly_scoped', percent: 0, resets_at: null, scope: { model: { display_name: 'Fable' } } }];
    assert.match(await cli(), /Week \(Fable\): 0% used; not active/);
    failure = new ProviderError('auth');
    assert.doesNotMatch(await cli(), /Fable|last known/);
  } finally { await app.close(); store.close(); await rm(home, { recursive: true, force: true }); }
});

test('see fetches owned accounts and labels saved usage only when refresh fails', async () => {
  const home = await mkdtemp(join(tmpdir(), 'acadence-usage-test-'));
  const store = new Store(':memory:');
  const vault = new Vault(Buffer.alloc(32, 4).toString('base64'));
  let providerCalls = 0;
  const engine = new Engine(store, vault, { execute: async (_provider, credentials, action) => {
    providerCalls++;
    assert.equal(action, 'poll');
    return { windows: 'tokens' in credentials && credentials.tokens.id_token !== 'unavailable' ? [
      { kind: 'five_hour', used: 30, resetsAt: Date.parse('2030-09-08T17:00:00Z') },
      { kind: 'weekly', used: 45, resetsAt: null }
    ] : [] };
  } });
  const app = await createApi(store, vault, engine, 'test_bot');
  try {
    const url = await app.listen({ host: '127.0.0.1', port: 0 });
    const env = { ...process.env, HOME: home, TZ: 'UTC', LANG: 'en_US.UTF-8' };
    const cli = (...args: string[]) => runCli(args.length ? args : ['see'], env);
    const choose = (action: string, input: string) => runCli([action], env, input);
    await assert.rejects(cli(), /Run acadence login first/);
    const token = secret();
    store.run("INSERT INTO users(id,telegram_id,timezone) VALUES('owner','1','UTC'),('other','2','UTC')");
    store.run('INSERT INTO tokens(hash,user_id,created,expires) VALUES(?,?,?,?)', hash(token), 'owner', Date.now(), Date.now() + 60_000);
    const configDir = join(home, '.config', 'acadence');
    await mkdir(configDir, { recursive: true });
    await writeFile(join(configDir, 'client.json'), JSON.stringify({ url, token }));
    assert.equal((await cli()).trim(), 'No accounts connected');
    for (const [id, user, provider, category, status, error] of [
      ['personal', 'owner', 'codex', 'personal', 'active', null],
      ['work', 'owner', 'claude', 'work', 'reauth_required', 'auth'],
      ['new', 'owner', 'codex', 'personal', 'active', null],
      ['foreign', 'other', 'codex', 'personal', 'active', null]
    ]) {
      store.run('INSERT INTO accounts(id,user_id,provider,category,status,last_error,credentials) VALUES(?,?,?,?,?,?,?)',
        id!, user!, provider!, category!, status!, error!, vault.seal(provider === 'claude'
          ? { claudeAiOauth: {}, email: 'work@example.com' }
          : { tokens: { id_token: id === 'personal' ? `header.${Buffer.from(JSON.stringify({ email: 'personal@example.com' })).toString('base64url')}.signature` : 'unavailable' } }, id!));
    }
    const sampledAt = Date.parse('2026-09-08T12:00:00Z');
    const resetsAt = Date.parse('2026-09-08T17:00:00Z');
    for (const [id, kind, used, reset, present] of [
      ['personal', 'five_hour', 25, resetsAt, 1],
      ['personal', 'weekly', 42.5, null, 1],
      ['work', 'weekly', 100, resetsAt, 1],
      ['work', 'five_hour', 99, resetsAt, 0],
      ['foreign', 'weekly', 88, resetsAt, 1]
    ] as const) {
      store.run('INSERT INTO windows(account_id,kind,used,resets_at,sampled_at,present) VALUES(?,?,?,?,?,?)', id, kind, used, reset, sampledAt, present);
    }
    const output = await cli();
    assert.match(output, /codex \/ personal \/ personal@example.com\n    active/);
    assert.match(output, /5h: 30% used; resets 2030-09-08 17:00/);
    assert.match(output, /Week: 45% used; resets not active/);
    assert.doesNotMatch(output, /Fable/);
    assert.doesNotMatch(output, /\b(?:AM|PM|checked)\b/);
    assert.match(output, /claude \/ work \/ work@example.com\n    reauth required \(authentication expired or rejected; run acadence reauth\)/);
    assert.match(output, /Usage unavailable: reauthentication required/);
    assert.match(output, /codex \/ personal \/ email unavailable\n    active\n    5h: usage unavailable\n    Week: usage unavailable/);
    assert.doesNotMatch(output, /private-other-user|25%|42\.5%|100%|88%|99%|credential-must-not-appear/);
    assert.equal(providerCalls, 2);
    assert.equal(await cli('see'), output);
    assert.equal(providerCalls, 4);
    engine.busy.add('personal');
    const busyOutput = await cli();
    assert.match(busyOutput, /Usage unavailable: account operation in progress/);
    assert.match(busyOutput, /Week: 45% used; resets not active \(last known; checked \d{4}-/);
    assert.doesNotMatch(busyOutput, /100%|88%|99%/);
    engine.busy.clear();
    const execute = engine.providers.execute;
    engine.providers.execute = async () => { throw new Error('offline'); };
    assert.match(await cli(), /Week: 45% used; resets not active \(last known; checked /);
    engine.providers.execute = execute;

    engine.providers.execute = async () => { throw new ProviderError('quota_schema'); };
    const inactiveOutput = await cli();
    const inactiveAccount = '3 / codex / personal / personal@example.com\n    inactive\n    subscription unavailable; run acadence reauth';
    assert.ok(inactiveOutput.trim().split('\n\n').includes(inactiveAccount));
    assert.equal(await cli(), inactiveOutput);
    assert.ok(inactiveOutput.trim().split('\n\n').includes('2 / codex / personal / email unavailable\n    inactive\n    subscription unavailable; run acadence reauth'));
    assert.doesNotMatch(inactiveOutput, /monitoring paused|last known/);
    store.run("UPDATE accounts SET status='active', last_error=NULL WHERE id IN ('personal','new')");
    engine.providers.execute = execute;

    store.run('UPDATE accounts SET credentials=? WHERE id=?', vault.seal({ tokens: { id_token: `header.${Buffer.from(JSON.stringify({ email: 'work@example.com' })).toString('base64url')}.signature` } }, 'new'), 'new');
    for (const action of ['disconnect', 'reauth']) {
      await assert.rejects(cli(action, 'new'), /too many arguments/);
      await assert.rejects(cli(action, '--provider', 'codex'), /unknown option/);
      assert.match(await choose(action, '\x1b'), /Cancelled/);
      assert.match(await choose(action, ''), /Cancelled/);
    }
    assert.equal(store.all('SELECT id FROM accounts').length, 4);
    const selection = await choose('disconnect', '0299abc\x1b[B\r');
    assert.doesNotMatch(selection, /Account number|Enter a number|\d\. /);
    assert.match(selection, /❯ codex \/ personal \/ work@example.com/);
    assert.match(selection, /❯ claude \/ work \/ work@example.com/);
    assert.doesNotMatch(selection, /private-other-user|foreign/);
    assert.equal(store.get('SELECT id FROM accounts WHERE id=?', 'new'), undefined);
    await choose('disconnect', '\r');
    assert.match(await choose('disconnect', '\x1b'), /Choose an account/);
    assert.equal(store.all('SELECT id FROM accounts').length, 2);
    await choose('disconnect', '\r');
    assert.equal((await choose('disconnect', '')).trim(), 'No accounts connected');
    assert.equal((await choose('reauth', '')).trim(), 'No accounts connected');
    assert.equal((await cli()).trim(), 'No accounts connected');
    assert.equal(store.all('SELECT id FROM accounts').length, 1);
    store.run('DELETE FROM tokens');
    await assert.rejects(cli(), /Sign in with acadence login/);
  } finally { await app.close(); store.close(); await rm(home, { recursive: true, force: true }); }
});

test('CLI completes login, isolated provider connection, scheduling, trigger and logout', async () => {
  const home = await mkdtemp(join(tmpdir(), 'acadence-cli-test-'));
  const store = new Store(':memory:');
  const vault = new Vault(Buffer.alloc(32, 4).toString('base64'));
  const engine = new Engine(store, vault, { execute: async () => ({ windows: [] }) });
  const telegram = new Telegram(store, async () => ({}));
  const app = await createApi(store, vault, engine, 'test_bot');
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  try {
    const bin = join(home, 'bin');
    await mkdir(bin);
    await writeFile(join(bin, 'codex'), `#!${process.execPath}
const fs = require('node:fs');
if (process.argv[2] !== 'login') process.exit(1);
fs.writeFileSync(process.env.CODEX_HOME + '/auth.json', JSON.stringify({auth_mode:'chatgpt', tokens:{access_token:'test-access',refresh_token:'test-refresh',id_token:'header.' + Buffer.from(JSON.stringify({email:'test@example.com','https://api.openai.com/auth':{chatgpt_plan_type:'plus'}})).toString('base64url') + '.signature'}}));
`, { mode: 0o700 });
    await writeFile(join(bin, 'xdg-open'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    const env = { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}` };
    const base = ['--import', 'tsx', resolve('src/cli.ts')];
    const child = spawn(process.execPath, [...base, 'login', '--api', url], { env, stdio: ['ignore','pipe','pipe'] });
    let output = '';
    let errors = '';
    child.stdout.on('data', chunk => {
      output += chunk.toString();
      const match = /https:\/\/t.me\/test_bot\?start=([A-Za-z0-9_-]{43})/.exec(output);
      if (match) telegram.accept({ message: { chat: { type: 'private', id: 123 }, from: { id: 123 }, text: `/start ${match[1]}` } });
    });
    child.stderr.on('data', chunk => { errors += chunk.toString(); });
    const exit = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('CLI login timed out')); }, 15_000);
      child.on('exit', code => { clearTimeout(timer); resolve(code); });
      child.on('error', reject);
    });
    assert.equal(exit, 0, errors);
    assert.match(output, /Signed in/);
    assert.match(output, /Next, run acadence connect/);
    const file = join(home, '.config/acadence/client.json');
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    const cli = async (...args: string[]) => (await promisify(execFile)(process.execPath, [...base, ...args], { env })).stdout;
    assert.match(await runCli(['connect'], env, '\x1b'), /Cancelled/);
    assert.match(await runCli(['connect'], env, '\x03'), /Cancelled/);
    assert.match(await runCli(['connect'], env), /Cancelled/);
    assert.equal(store.all('SELECT * FROM accounts').length, 0);
    const connected = await runCli(['connect'], env, '\x1b[B\x1b[A\x1b[A\r');
    assert.match(connected, /❯ Codex/);
    assert.doesNotMatch(connected, /Provider number/);
    assert.match(connected, /Connected codex \/ personal \/ test@example.com/);
    assert.ok(!connected.includes('test-access'));
    await assert.rejects(cli('connect', 'codex', '--label', 'second'), /unknown option/);
    await assert.rejects(cli('connect', 'codex', '--type', 'other'), /Invalid input/);
    await assert.rejects(cli('connect', 'codex', '--type', 'personal'), /already connected/);
    assert.doesNotMatch(connected, /Choose an account type/);
    const providerScript = join(bin, 'codex');
    await writeFile(providerScript, (await readFile(providerScript, 'utf8')).replace("chatgpt_plan_type:'plus'", "chatgpt_plan_type:'future-plan'"));
    assert.match(await runCli(['connect', 'codex'], env, '\x1b'), /Cancelled/);
    assert.equal(store.all('SELECT * FROM accounts').length, 1);
    const work = await runCli(['connect', 'codex'], env, '\x1b[B\r');
    assert.match(work, /Could not detect account type/);
    assert.match(work, /Connected codex \/ work \/ test@example.com/);
    await runCli(['disconnect'], env, '\x1b[B\r');
    await writeFile(providerScript, (await readFile(providerScript, 'utf8')).replace("chatgpt_plan_type:'future-plan'", "chatgpt_plan_type:'business'"));
    const detectedWork = await cli('connect', 'codex');
    assert.match(detectedWork, /Connected codex \/ work \/ test@example.com/);
    assert.doesNotMatch(detectedWork, /Choose an account type/);
    await assert.rejects(cli('connect', 'codex', '--type', 'personal'), /already connected/);
    await runCli(['disconnect'], env, '\x1b[B\r');
    await cli('schedule','add','06:00');
    await cli('schedule','remove','06:00');
    await cli('schedule','add','07:00');
    assert.match(await cli('schedule','show'), /07:00/);
    assert.match(await cli('trigger'), /Queued 1/);
    assert.match(await cli('see'), /codex \/ personal \/ test@example.com/);
    const id = store.get<{ id: string }>('SELECT id FROM accounts')!.id;
    const reauth = await runCli(['reauth'], env, '\r');
    assert.match(reauth, /Authentication updated/);
    assert.doesNotMatch(reauth, new RegExp(id));
    const disconnected = await runCli(['disconnect'], env, '\r');
    assert.match(disconnected, /Disconnected/);
    assert.doesNotMatch(disconnected, new RegExp(id));
    assert.equal(store.get('SELECT id FROM accounts WHERE id=?', id), undefined);
    await cli('logout','--all');
    assert.equal(store.all('SELECT * FROM tokens').length, 0);
  } finally { await app.close(); store.close(); await rm(home, { recursive: true, force: true }); }
});

test('CLI request errors show destination, status and cause, including usage refresh failures', async () => {
  const { createServer } = await import('node:http');
  const home = await mkdtemp(join(tmpdir(), 'acadence-errors-test-'));
  let savedLimits: object[] | undefined;
  let status = 502;
  let body = '<html>upstream-private-detail</html>';
  const server = createServer((request, response) => {
    if (request.url === '/v1/accounts') {
      response.end(JSON.stringify([{ id: 'test', provider: 'claude', category: 'personal', status: 'active', pending: [], limits: savedLimits }]));
    } else { response.writeHead(status); response.end(body); }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  const env = { ...process.env, HOME: home };
  try {
    await assert.rejects(runCli(['login', '--api', url], env), error => {
      assert.ok(error instanceof Error);
      assert.ok(error.message.includes(`POST ${url}/v1/auth/device: HTTP 502; expected a JSON response`));
      assert.doesNotMatch(error.message, /upstream-private-detail/);
      return true;
    });
    status = 401; body = JSON.stringify({ error: 'Sign in with acadence login' });
    await assert.rejects(runCli(['login', '--api', url], env), /HTTP 401; Sign in with acadence login/);
    status = 503; body = JSON.stringify({ error: 'credential secret-value' });
    await assert.rejects(runCli(['login', '--api', url], env), error => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /HTTP 503/);
      assert.doesNotMatch(error.message, /secret-value/);
      return true;
    });
    const dir = join(home, '.config', 'acadence');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'client.json'), JSON.stringify({ url, token: 'a'.repeat(43) }));
    assert.match(await runCli(['see'], env), /Usage unavailable: POST http:\/\/127\.0\.0\.1:\d+\/v1\/accounts\/test\/usage: HTTP 503/);
    savedLimits = [{ kind: 'weekly', used: 100, resetsAt: null, sampledAt: Date.now() }];
    status = 200;
    body = JSON.stringify({ limits: [], refreshError: 'reauthentication required' });
    const expired = await runCli(['see'], env);
    assert.match(expired, /Usage unavailable: reauthentication required/);
    assert.match(expired, /Week: usage unavailable/);
    assert.doesNotMatch(expired, /last known|100%/);
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await assert.rejects(runCli(['login', '--api', url], env), /POST http:\/\/127\.0\.0\.1:\d+\/v1\/auth\/device: connection refused \(ECONNREFUSED\)/);
  } finally {
    server.close();
    await rm(home, { recursive: true, force: true });
  }
});

test('connect routes provider browser opens through the user desktop environment while keeping provider login isolated', { skip: process.platform === 'darwin' }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'acadence-browser-test-'));
  const store = new Store(':memory:');
  const vault = new Vault(Buffer.alloc(32, 4).toString('base64'));
  const engine = new Engine(store, vault, { execute: async () => ({ windows: [] }) });
  const app = await createApi(store, vault, engine, 'test_bot');
  try {
    const url = await app.listen({ host: '127.0.0.1', port: 0 });
    const token = secret();
    store.run("INSERT INTO users(id,telegram_id,timezone) VALUES('owner','1','UTC')");
    store.run('INSERT INTO tokens(hash,user_id,created,expires) VALUES(?,?,?,?)', hash(token), 'owner', Date.now(), Date.now() + 60_000);
    const configDir = join(home, '.config', 'acadence');
    await mkdir(configDir, { recursive: true });
    await writeFile(join(configDir, 'client.json'), JSON.stringify({ url, token }));
    const bin = join(home, 'bin');
    const opensFile = join(home, 'opens.jsonl');
    const childEnvFile = join(home, 'child-env.json');
    await mkdir(bin);
    await writeFile(join(bin, 'xdg-open'), `#!${process.execPath}
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(opensFile)}, JSON.stringify({
  url: process.argv[2],
  HOME: process.env.HOME,
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  XDG_DATA_HOME: process.env.XDG_DATA_HOME,
  XDG_CURRENT_DESKTOP: process.env.XDG_CURRENT_DESKTOP,
  HYPRLAND_INSTANCE_SIGNATURE: process.env.HYPRLAND_INSTANCE_SIGNATURE
}) + '\\n');
`, { mode: 0o700 });
    await writeFile(join(bin, 'codex'), `#!${process.execPath}
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
if (process.argv[2] !== 'login') process.exit(1);
fs.writeFileSync(${JSON.stringify(childEnvFile)}, JSON.stringify({
  HOME: process.env.HOME,
  CODEX_HOME: process.env.CODEX_HOME,
  BROWSER: process.env.BROWSER,
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  XDG_DATA_HOME: process.env.XDG_DATA_HOME,
  XDG_CURRENT_DESKTOP: process.env.XDG_CURRENT_DESKTOP,
  HYPRLAND_INSTANCE_SIGNATURE: process.env.HYPRLAND_INSTANCE_SIGNATURE
}));
if (process.env.DISPLAY || process.env.WAYLAND_DISPLAY) {
  const viaPath = spawnSync('xdg-open', ['https://auth.example.com/via-path']);
  if (viaPath.status !== 0) process.exit(2);
  const viaBrowser = spawnSync(process.env.BROWSER, ['https://auth.example.com/via-browser']);
  if (viaBrowser.status !== 0) process.exit(3);
  const blocked = spawnSync('xdg-open', ['file:///etc/passwd']);
  if (blocked.status === 0) process.exit(4);
}
fs.writeFileSync(process.env.CODEX_HOME + '/auth.json', JSON.stringify({auth_mode:'chatgpt', tokens:{access_token:'test-access',refresh_token:'test-refresh',id_token:'header.' + Buffer.from(JSON.stringify({email:'browser@example.com','https://api.openai.com/auth':{chatgpt_plan_type:'plus'}})).toString('base64url') + '.signature'}}));
`, { mode: 0o700 });
    const desktopEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      PATH: `${bin}:${process.env.PATH}`,
      DISPLAY: ':0',
      XDG_CONFIG_HOME: join(home, '.config'),
      XDG_DATA_HOME: join(home, '.local', 'share'),
      XDG_CURRENT_DESKTOP: 'Hyprland',
      HYPRLAND_INSTANCE_SIGNATURE: 'test-sig'
    };
    delete desktopEnv.BROWSER;
    assert.match(await runCli(['connect', 'codex'], desktopEnv), /Connected codex \/ personal \/ browser@example\.com/);
    const childEnv = JSON.parse(await readFile(childEnvFile, 'utf8'));
    assert.notEqual(childEnv.HOME, home);
    assert.equal(childEnv.CODEX_HOME, join(childEnv.HOME, '.codex'));
    assert.equal(childEnv.XDG_CONFIG_HOME, undefined);
    assert.equal(childEnv.XDG_DATA_HOME, undefined);
    assert.equal(childEnv.XDG_CURRENT_DESKTOP, undefined);
    assert.equal(childEnv.HYPRLAND_INSTANCE_SIGNATURE, undefined);
    assert.match(childEnv.BROWSER, /acadence-open$/);
    let opens: Array<Record<string, string>> = [];
    for (let attempt = 0; attempt < 40; attempt++) {
      try {
        opens = (await readFile(opensFile, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
        if (opens.length === 2) break;
      } catch {}
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.deepEqual(opens.map(entry => entry.url).sort(), ['https://auth.example.com/via-browser', 'https://auth.example.com/via-path']);
    for (const entry of opens) {
      assert.equal(entry.HOME, home);
      assert.equal(entry.XDG_CONFIG_HOME, join(home, '.config'));
      assert.equal(entry.XDG_DATA_HOME, join(home, '.local', 'share'));
      assert.equal(entry.XDG_CURRENT_DESKTOP, 'Hyprland');
      assert.equal(entry.HYPRLAND_INSTANCE_SIGNATURE, 'test-sig');
    }
    store.run('DELETE FROM accounts');
    const headlessEnv: NodeJS.ProcessEnv = { ...desktopEnv };
    delete headlessEnv.DISPLAY;
    delete headlessEnv.WAYLAND_DISPLAY;
    delete headlessEnv.BROWSER;
    assert.match(await runCli(['connect', 'codex'], headlessEnv), /Connected codex \/ personal \/ browser@example\.com/);
    const headlessChildEnv = JSON.parse(await readFile(childEnvFile, 'utf8'));
    assert.equal(headlessChildEnv.BROWSER, undefined);
  } finally {
    await app.close();
    store.close();
    await rm(home, { recursive: true, force: true });
  }
});
