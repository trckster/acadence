#!/usr/bin/env node
import { Command, Option } from 'commander';
import { spawn } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile, rename, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { anchorSchema, timezoneSchema, type Provider, type Schedule } from './domain.js';
import { accountCategory, accountEmail, claudeAccountEmail, cleanEnvironment, parseCredentials, runProcess } from './providers.js';
import { accountHeading, formatAccounts } from './format.js';
import { type AccountView, refreshAccountViews } from './account-view.js';
import { select } from './select.js';
import { withSpinner } from './spinner.js';
import { fetchWithContext, responseJson, requestTarget, RequestError, formatError } from './errors.js';
import { updateAcadence } from './update.js';

process.umask(0o077);
const version = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version;
const program = new Command().name('acadence').description('Manage Claude Code and Codex usage windows')
  .addHelpText('before', `Acadence ${version}\n`);
const configDir = join(homedir(), '.config', 'acadence');
const configFile = join(configDir, 'client.json');
const production = 'https://acadence.daniil.online';
const configSchema = z.object({ token: z.string().length(43), url: z.string().url() });
type Config = z.infer<typeof configSchema>;
function validateUrl(value: string): string {
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/' ||
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname)))) throw new Error('API must use HTTPS (HTTP allowed only on localhost)');
  return url.origin;
}
async function config(): Promise<Config> {
  try { const value = configSchema.parse(JSON.parse(await readFile(configFile, 'utf8'))); validateUrl(value.url); return value; }
  catch { throw new Error('Run acadence login first'); }
}
async function request(path: string, method = 'GET', body?: unknown, auth?: Config, timeout = 30_000) {
  const current = auth ?? await config();
  const url = validateUrl(current.url) + path;
  const response = await fetchWithContext(url, {
    method, headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(current.token ? { authorization: `Bearer ${current.token}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), redirect: 'error', signal: AbortSignal.timeout(timeout)
  });
  const result = await responseJson(response, url, method);
  if (!response.ok) {
    const detail = typeof result?.error === 'string' ? `; ${formatError(new Error(result.error)).replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').slice(0, 500)}` : '';
    throw new RequestError(`${requestTarget(url, method)}: HTTP ${response.status}${detail}`);
  }
  return result;
}
function openBrowser(url: string): Promise<boolean> {
  const command = process.platform === 'darwin' ? 'open' : 'xdg-open';
  return new Promise(resolve => {
    const child = spawn(command, [url], { stdio: 'ignore', detached: true });
    child.once('error', () => resolve(false));
    child.once('spawn', () => { child.unref(); resolve(true); });
  });
}
function browser(url: string) {
  void openBrowser(url);
}
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
async function withBrowserBridge<T>(home: string, run: (env: NodeJS.ProcessEnv) => Promise<T>): Promise<T> {
  if (process.platform === 'darwin' || (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY && !process.env.BROWSER)) {
    return run({});
  }
  const token = randomBytes(32).toString('hex');
  const expected = Buffer.from(`Bearer ${token}`);
  const server = createServer((req, res) => {
    const actual = Buffer.from(req.headers.authorization ?? '');
    if (req.method !== 'POST' || actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      res.writeHead(403).end();
      return;
    }
    let body = '';
    let oversized = false;
    req.setEncoding('utf8');
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 16_384) {
        oversized = true;
        res.writeHead(413).end();
        req.destroy();
      }
    });
    req.on('end', () => {
      if (oversized) return;
      let target: string;
      try {
        const parsed = new URL(JSON.parse(body).url);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('unsupported');
        target = parsed.toString();
      } catch {
        res.writeHead(400).end();
        return;
      }
      void openBrowser(target).then(ok => { if (!res.writableEnded) res.writeHead(ok ? 204 : 502).end(); });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  try {
    const port = (server.address() as AddressInfo).port;
    const bin = join(home, '.acadence-bin');
    await mkdir(bin, { mode: 0o700 });
    const helper = join(bin, 'open.mjs');
    await writeFile(helper, `import http from 'node:http';
const url = process.argv.slice(2).find(arg => /^https?:\\/\\//i.test(arg));
if (!url) process.exit(1);
const body = JSON.stringify({ url });
const req = http.request({
  host: '127.0.0.1', port: ${port}, method: 'POST', agent: false,
  headers: { authorization: 'Bearer ${token}', 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), connection: 'close' },
  timeout: 5000
}, res => { res.resume(); res.on('end', () => process.exit(res.statusCode === 204 ? 0 : 1)); });
req.on('timeout', () => { req.destroy(); process.exit(1); });
req.on('error', () => process.exit(1));
req.end(body);
`, { mode: 0o600 });
    const wrapper = `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(helper)} "$@"\n`;
    const opener = join(bin, 'xdg-open');
    const alias = join(bin, 'acadence-open');
    await writeFile(opener, wrapper, { mode: 0o700 });
    await writeFile(alias, wrapper, { mode: 0o700 });
    return await run({
      PATH: process.env.PATH ? `${bin}:${process.env.PATH}` : bin,
      BROWSER: /[\s:]/.test(alias) ? 'acadence-open' : alias
    });
  } finally {
    server.close();
    server.closeAllConnections();
  }
}
async function interactive(command: string, args: string[], home: string) {
  await withBrowserBridge(home, bridgeEnv => new Promise<void>((resolve, reject) => {
    const env: NodeJS.ProcessEnv = {
      ...cleanEnvironment(home),
      DISPLAY: process.env.DISPLAY,
      WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY,
      DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
      XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
      TERM: process.env.TERM,
      ...bridgeEnv
    };
    const child = spawn(command, args, { env, cwd: home, stdio: 'inherit' });
    child.on('error', () => reject(new Error(`Install ${command} and make it available on PATH first`)));
    child.on('exit', code => code === 0 ? resolve() : reject(new Error(`${command} sign-in failed`)));
  }));
}
async function credentials(provider: Provider, consume: (data: unknown) => Promise<void>) {
  const home = await mkdtemp(join(tmpdir(), 'acadence-login-'));
  const dir = join(home, provider === 'codex' ? '.codex' : '.claude');
  await mkdir(dir, { mode: 0o700 });
  try {
    if (provider === 'codex') {
      await writeFile(join(dir, 'config.toml'), 'cli_auth_credentials_store = "file"\n', { mode: 0o600 });
      await interactive('codex', ['login'], home);
    } else await interactive('claude', ['auth', 'login'], home);
    let raw: string;
    try { raw = await readFile(join(dir, provider === 'codex' ? 'auth.json' : '.credentials.json'), 'utf8'); }
    catch {
      if (provider !== 'claude' || process.platform !== 'darwin') throw new Error('Provider did not save transferable subscription credentials');
      const suffix = createHash('sha256').update(dir).digest('hex').slice(0, 8);
      raw = await runProcess('security', ['find-generic-password', '-s', `Claude Code-credentials-${suffix}`, '-w'], cleanEnvironment(home), home);
    }
    const data = parseCredentials(provider, JSON.parse(raw));
    if ('claudeAiOauth' in data) data.email = await claudeAccountEmail(home);
    await consume(data);
  } finally {
    if (provider === 'claude' && process.platform === 'darwin') {
      const suffix = createHash('sha256').update(dir).digest('hex').slice(0, 8);
      await runProcess('security', ['delete-generic-password', '-s', `Claude Code-credentials-${suffix}`], cleanEnvironment(home), home).catch(() => {});
    }
    await rm(home, { recursive: true, force: true });
  }
}

program.command('update').description('Update this installation to the latest release').action(async () => updateAcadence());
program.command('login').description('Sign in and link Telegram notifications').option('--api <url>', 'API override for self-hosting', production).action(async options => {
  const url = validateUrl(options.api);
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const auth = { url, token: '' };
  const device = await request('/v1/auth/device', 'POST', { timezone }, auth);
  console.log(`Open Telegram to approve this sign-in:\n${device.url}`);
  browser(device.url);
  const deadline = Date.now() + device.expiresIn * 1000;
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 3000));
    const result = await request('/v1/auth/poll', 'POST', { device: device.device }, auth);
    if (!result.token) continue;
    await mkdir(configDir, { recursive: true, mode: 0o700 });
    const temporary = join(configDir, `client-${process.pid}.json`);
    await writeFile(temporary, JSON.stringify({ url, token: result.token }), { mode: 0o600 });
    await rename(temporary, configFile);
    console.log(`Signed in. Timezone: ${(await request('/v1/schedule')).timezone}`);
    console.log('\nNext, run acadence connect, choose Claude Code or Codex, and sign in to the account you want to connect.');
    return;
  }
  throw new Error('Sign-in expired; run acadence login again');
});
program.command('logout').option('--all', 'Revoke all CLI sessions').action(async options => {
  await request(`/v1/auth?all=${!!options.all}`, 'DELETE');
  await rm(configFile, { force: true });
  console.log('Signed out');
});
async function connectAccount(provider: string, options: { type?: string }) {
  const type = z.enum(['claude','codex']).parse(provider);
  await config();
  const explicitCategory = options.type === undefined ? undefined : z.enum(['personal','work']).parse(options.type);
  await credentials(type, async data => {
    const email = accountEmail(parseCredentials(type, data));
    if (!email) throw new Error('Could not determine account email; sign in again');
    const category = explicitCategory ?? accountCategory(parseCredentials(type, data)) ?? await select(
      'Could not detect account type from the subscription. Choose an account type:',
      [{ label: 'Personal', value: 'personal' }, { label: 'Work', value: 'work' }]
    );
    if (!category) { console.log('Cancelled'); return; }
    await request('/v1/accounts', 'POST', { provider: type, category, credentials: data });
    console.log(`Connected ${type} / ${category} / ${email}`);
  });
}
program.command('connect [provider]').description('Connect an account, optionally choosing the provider directly').option('--type <type>', 'Override detected account type: personal or work').action(async (selectedProvider: string | undefined, options) => {
  await config();
  const provider = selectedProvider ?? await select<Provider>('Choose an account provider:', [
    { label: 'Claude Code', value: 'claude' },
    { label: 'Codex', value: 'codex' }
  ]);
  if (!provider) { console.log('Cancelled'); return; }
  await connectAccount(provider, options);
});
async function showAccounts() {
  const rows = await withSpinner('Loading account usage…', async () => refreshAccountViews(
    await request('/v1/accounts'),
    row => request(`/v1/accounts/${encodeURIComponent(row.id)}/usage`, 'POST', {}, undefined, 120_000)
  ));
  console.log(formatAccounts(rows, Date.now()));
}
program.command('see').description('Fetch current usage and status for every connected account').action(showAccounts);
async function chooseAccount(action: string) {
  const rows = await request('/v1/accounts');
  if (!rows.length) { console.log('No accounts connected'); return; }
  const account = await select<{ id: string; provider: Provider }>(`Choose an account to ${action}:`, rows.map((row: any) => ({
    label: `${row.provider} / ${row.category} / ${row.email ?? 'email unavailable'} (${row.status.replaceAll('_', ' ')})`,
    value: row
  })));
  if (!account) console.log('Cancelled');
  return account;
}
program.command('disconnect').description('Choose an account to disconnect').action(async () => {
  const account = await chooseAccount('disconnect');
  if (!account) return;
  await request(`/v1/accounts/${encodeURIComponent(account.id)}`, 'DELETE');
  console.log('Disconnected');
});
program.command('reauth').description('Choose an account to reauthenticate').action(async () => {
  const account = await chooseAccount('reauthenticate');
  if (!account) return;
  await credentials(account.provider, async data => {
    await request(`/v1/accounts/${encodeURIComponent(account.id)}`, 'PUT', { credentials: data });
    console.log('Authentication updated');
  });
});
const notifications = program.command('notifications').description('Manage automatic Telegram notifications');
const state = (enabled: boolean) => enabled ? 'enabled' : 'disabled';
function alertStatus(enabled: boolean, fiveHour = enabled, weekly = enabled) {
  return enabled === fiveHour && enabled === weekly ? state(enabled)
    : `5h: ${state(fiveHour)}, weekly: ${state(weekly)}, account issues: ${state(enabled)}`;
}
function displayNotifications({ enabled, fiveHour, weekly }: { enabled: boolean; fiveHour?: boolean; weekly?: boolean }) {
  console.log(`Telegram notifications: ${alertStatus(enabled, fiveHour, weekly)}`);
}
notifications.command('status').description('Show Telegram notifications for each account').action(async () => {
  const rows: AccountView[] = await request('/v1/accounts');
  if (!rows.length || rows.every(row => row.notificationsEnabled === undefined)) {
    return displayNotifications(await request('/v1/notifications'));
  }
  rows.forEach((row, index) => console.log(`${accountHeading(row, index)} / ${alertStatus(!!row.notificationsEnabled, row.fiveHour, row.weekly)}`));
});
for (const command of ['enable', 'disable']) {
  notifications.command(`${command} [number]`).description(`${command === 'enable' ? 'Enable' : 'Disable'} alerts for all accounts or one number from acadence see`)
    .addOption(new Option('--window <type>', 'Only change one usage window').choices(['5h', 'weekly']))
    .action(async (number: string | undefined, options: { window?: '5h' | 'weekly' }) => {
      const enabled = command === 'enable';
      const payload = { enabled, window: options.window === '5h' ? 'five_hour' : options.window };
      const result = options.window ? `${options.window}: ${state(enabled)}` : state(enabled);
      if (number === undefined) {
        await request('/v1/notifications', 'PUT', payload);
        console.log(`Telegram notifications: ${result}`);
        return;
      }
      const rows: AccountView[] = await request('/v1/accounts');
      const index = Number(number) - 1;
      const row = rows[index];
      if (!/^[1-9]\d*$/.test(number) || !row) throw new Error('Invalid account number. Run acadence see to list accounts.');
      if (row.notificationsEnabled === undefined) throw new Error('Update the Acadence server to manage notifications by account.');
      await request(`/v1/accounts/${encodeURIComponent(row.id)}/notifications`, 'PUT', payload);
      console.log(`${accountHeading(row, index)} / ${result}`);
    });
}
const schedule = program.command('schedule').description('Manage shared daily anchors');
const display = (value: Schedule) => console.log(`${value.timezone}: ${value.anchors.join(', ') || 'no anchors'}`);
schedule.command('show').action(async () => display(await request('/v1/schedule')));
async function changeAnchors(change: (anchors: string[]) => string[]) {
  const current = await request('/v1/schedule');
  display(await request('/v1/schedule', 'PUT', { ...current, anchors: change(current.anchors) }));
}
schedule.command('add <time>').action(async time => { anchorSchema.parse(time); await changeAnchors(anchors => [...new Set([...anchors, time])]); });
schedule.command('remove <time>').action(async time => { anchorSchema.parse(time); await changeAnchors(anchors => anchors.filter(anchor => anchor !== time)); });
schedule.command('timezone <zone>').action(async zone => { timezoneSchema.parse(zone); display(await request('/v1/schedule', 'PUT', { ...await request('/v1/schedule'), timezone: zone })); });
program.command('trigger').description('Queue an immediate request for every connected account').action(async () => {
  const result = await request('/v1/trigger', 'POST', {});
  console.log(`Queued ${result.queued} account(s). Check acadence see for status.`);
});
function configureHelp(command: Command) {
  command.helpOption(false).addHelpCommand(false);
  for (const child of command.commands) configureHelp(child);
  command.command('help [command...]').description('Display help for a command').helpOption(false).addHelpCommand(false)
    .action((path: string[]) => {
      let target = command;
      for (const name of path) {
        const child = target.commands.find(item => item.name() === name);
        if (!child) throw new Error(`Unknown command: ${name}`);
        target = child;
      }
      target.outputHelp();
    });
}
configureHelp(program);
if (process.argv.length === 2) program.outputHelp();
else program.parseAsync().catch(error => {
  console.error(error instanceof z.ZodError ? 'Invalid input or unsupported provider credential format' : formatError(error));
  process.exitCode = 1;
});
