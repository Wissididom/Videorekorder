/** Login, and automatic deletion of old recordings. */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Auth } from '../src/auth.ts';
import { loadSettings, type ChannelList, type Settings } from '../src/config.ts';
import { openDatabase } from '../src/db.ts';
import { Guide } from '../src/guide.ts';
import { Scheduler } from '../src/scheduler.ts';
import { createApp } from '../src/server.ts';

const DAY = 24 * 3_600_000;

function temporaryDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'videorekorder-access-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function create(settings: Partial<Settings>, dataDir = ':memory:') {
  const db = openDatabase(dataDir);
  const channels = { all: [], get: () => undefined } as unknown as ChannelList;
  const guide = new Guide(db, () => channels.all);
  return { db, channels, guide, scheduler: new Scheduler(db, guide, channels, settings as Settings), settings: settings as Settings };
}

async function serve(t: TestContext, host: string) {
  const { db, channels, guide, scheduler, settings } = create({});
  const auth = new Auth(db, host);
  const app = createApp(channels, guide, scheduler, settings, auth).listen(0, '127.0.0.1');
  t.after(() => { app.closeAllConnections(); app.close(); });
  await once(app, 'listening');
  const { port } = app.address() as AddressInfo;
  const api = (path: string, cookie = '', body?: unknown, headers = {}) =>
    fetch(`http://127.0.0.1:${port}/api/${path}`, { headers: { cookie, ...headers }, ...(body !== undefined && { method: 'POST', body: JSON.stringify(body) }) });
  return { auth, api, port };
}

test('without a password only this computer gets in', async (t) => {
  const local = await serve(t, '127.0.0.1');
  assert.equal((await local.api('recordings')).status, 200);
  const rebound = request({ port: local.port, host: '127.0.0.1', path: '/api/recordings', headers: { Host: 'evil.example' } }).end();
  assert.equal((await once(rebound, 'response'))[0].statusCode, 401);

  const exposed = await serve(t, '0.0.0.0');
  assert.equal((await exposed.api('recordings')).status, 401);
  assert.equal((await exposed.api('login', '', { password: '' })).status, 403);
});

test('login, logout, password change and lockout', async (t) => {
  const { auth, api } = await serve(t, '0.0.0.0');
  await assert.rejects(auth.setPassword('short'), /at least 8/);
  await auth.setPassword('correct horse');
  for (const path of ['recordings', 'channels', 'guide?from=1&to=2', 'recordings/1/video', 'rules']) {
    assert.equal((await api(path)).status, 401, path);
  }
  assert.equal((await api('recordings', 'videorekorder_session=')).status, 401);

  const login = async (headers = {}) => {
    const response = await api('login', '', { password: 'correct horse' }, headers);
    assert.equal(response.status, 200);
    return response.headers.get('set-cookie')!;
  };
  const issued = await login();
  assert.match(issued, /HttpOnly; SameSite=Lax/);
  assert.doesNotMatch(issued, /Secure/);
  assert.match(await login({ 'X-Forwarded-Proto': 'https' }), /; Secure/);
  const cookie = `other=1; ${issued.split(';')[0]}`;
  assert.equal((await api('recordings', cookie)).status, 200);
  await api('logout', cookie, {});
  assert.equal((await api('recordings', cookie)).status, 401);

  const old = (await login()).split(';')[0]!;
  await auth.setPassword('correct horse');
  assert.equal((await api('recordings', old)).status, 401);

  const guesses = await Promise.all(Array.from({ length: 8 }, () => api('login', '', { password: 'wrong' })));
  assert.deepEqual(guesses.map((r) => r.status).sort(), [401, 401, 401, 401, 401, 429, 429, 429]);
  assert.equal((await api('login', '', { password: 'correct horse' })).status, 429);
});

test('old recordings are deleted, except kept, recent and unfinished ones', async (t) => {
  const recordingsDir = temporaryDir(t);
  const { db, scheduler, settings } = create({ recordingsDir, deleteAfterDays: 0 });
  const add = (title: string, status: string, age: number, keep = 0) => {
    const stop = Date.now() - age * DAY;
    writeFileSync(join(recordingsDir, title), 'x');
    db.prepare(`INSERT INTO recordings (channel_id, channel_name, title, subtitle, description, image, start, stop, rec_from, rec_to, status, file, keep)
      VALUES (?, 'c', ?, '', '', '', ?, ?, 0, 0, ?, ?, ?)`).run(title, title, stop - 1000, stop, status, title, keep);
  };
  add('old', 'done', 31);
  add('incomplete', 'partial', 31);
  add('kept', 'done', 31, 1);
  add('recent', 'done', 29);
  add('running', 'recording', 31);
  const left = () => scheduler.recordings().map((r) => r.title).sort();

  await scheduler.deleteExpired();
  assert.equal(left().length, 5, '0 means never');
  settings.deleteAfterDays = 30;
  await scheduler.deleteExpired();
  assert.deepEqual(left(), ['kept', 'recent', 'running']);
  assert.deepEqual(['old', 'incomplete', 'kept', 'recent', 'running'].filter((f) => existsSync(join(recordingsDir, f))), ['kept', 'recent', 'running']);

  scheduler.setKeep(scheduler.recordings().find((r) => r.title === 'kept')!.id, false);
  await scheduler.deleteExpired();
  assert.deepEqual(left(), ['recent', 'running']);
});

test('settings.local.json overrides single settings', (t) => {
  const dir = temporaryDir(t);
  writeFileSync(join(dir, 'settings.json'), '{ "host": "127.0.0.1", "port": 1, "dataDir": "data", "recordingsDir": "recordings" }');
  assert.equal(loadSettings(dir).host, '127.0.0.1');
  writeFileSync(join(dir, 'settings.local.json'), '{ "host": "0.0.0.0", "recordingsDir": "/mnt/x" }');
  const { host, port, recordingsDir } = loadSettings(dir);
  writeFileSync(join(dir, 'settings.local.json'), '{ "pictures": "aks" }');
  assert.throws(() => loadSettings(dir), /"pictures" must be/);
  assert.deepEqual([host, port, recordingsDir], ['0.0.0.0', 1, '/mnt/x']);
});

test('databases of the first version are upgraded without losing recordings', (t) => {
  const dir = temporaryDir(t);
  openDatabase(dir).close();
  const old = new DatabaseSync(join(dir, 'videorekorder.db'));
  old.exec(`ALTER TABLE recordings DROP COLUMN keep; ALTER TABLE recordings DROP COLUMN notify; DROP TABLE sessions;
    INSERT INTO recordings (channel_id, channel_name, title, subtitle, description, image, start, stop, rec_from, rec_to)
    VALUES ('a', 'a', 'Old one', '', '', '', 1, 2, 1, 2)`);
  old.close();
  const { scheduler } = create({}, dir);
  assert.deepEqual(scheduler.recordings().map((r) => [r.title, r.keep, r.notify]), [['Old one', 0, 0]]);
});
