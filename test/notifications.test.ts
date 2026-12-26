import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ChannelList, Settings } from '../src/config.ts';
import { openDatabase } from '../src/db.ts';
import { Guide } from '../src/guide.ts';
import { validateNotifyUrl } from '../src/notifier.ts';
import { Scheduler } from '../src/scheduler.ts';
import type { Channel, SourceType } from '../src/sources/types.ts';

test('failed recordings are reported once, also if ntfy is unreachable at first', async (t) => {
  const received: { path: string; body: { topic: string; title: string; message: string } }[] = [];
  let online = false;
  const ntfy = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    if (online) received.push({ path: request.url!, body: JSON.parse(body) });
    response.writeHead(online ? 200 : 503).end();
  }).listen(0, '127.0.0.1');
  const recordingsDir = mkdtempSync(join(tmpdir(), 'videorekorder-notify-'));
  t.after(() => { ntfy.closeAllConnections(); ntfy.close(); rmSync(recordingsDir, { recursive: true, force: true }); });
  await once(ntfy, 'listening');

  // A sender that no longer has the programme.
  const source: SourceType = { type: 'gone', validate() {}, open: async () => ({ inputArgs: [], startsAt: Date.now() + 9e9 }) };
  const list: Channel[] = [{ id: 'a', name: 'Sender Ä', source: { type: 'gone' } }];
  const channels = { all: list, get: (id: string) => list.find((c) => c.id === id), sourceType: () => source } as unknown as ChannelList;
  const settings = {
    recordingsDir, minFreeDiskGB: 0, paddingBeforeMinutes: 0, paddingAfterMinutes: 0, maxHeight: 1080,
    notifyUrl: `http://127.0.0.1:${(ntfy.address() as AddressInfo).port}/base/my-topic`,
  } as Settings;
  const db = openDatabase(':memory:');
  const scheduler = new Scheduler(db, new Guide(db, () => list), channels, settings);

  const { id } = scheduler.addManual('a', Date.now() - 1000, Date.now() + 60_000, 'Käse');
  for (let i = 0; i < 50 && scheduler.get(id)!.status !== 'failed'; i++) await sleep(50);
  await sleep(200);
  assert.equal(scheduler.get(id)!.status, 'failed');
  assert.equal(scheduler.get(id)!.notify, 1);
  assert.equal(received.length, 0);

  online = true;
  await scheduler.sendNotifications();
  await scheduler.sendNotifications();
  assert.equal(received.length, 1);
  assert.equal(received[0]!.path, '/base/');
  assert.equal(received[0]!.body.topic, 'my-topic');
  assert.equal(received[0]!.body.title, 'Recording failed: Käse');
  assert.match(received[0]!.body.message, /^Sender Ä, .*\nThe programme is no longer available/);

  // A recording whose sender was removed from channels.json is reported as well.
  const planned = scheduler.addManual('a', Date.now() + 100, Date.now() + 60_000, 'Later');
  list.length = 0;
  await sleep(150);
  scheduler.tick();
  for (let i = 0; i < 50 && received.length < 2; i++) await sleep(50);
  assert.equal(scheduler.get(planned.id)!.status, 'failed');
  assert.match(received[1]!.body.message, /no longer configured/);
  await scheduler.shutdown();
});

test('only topic addresses are accepted', () => {
  for (const url of ['https://ntfy.sh/topic', 'http://192.168.0.2:8080/a_b-c', 'https://example.org/ntfy/topic']) validateNotifyUrl(url);
  for (const url of ['ntfy.sh/topic', 'https://ntfy.sh', 'https://ntfy.sh/', 'ftp://x/topic']) assert.throws(() => validateNotifyUrl(url), /notifyUrl/);
});
