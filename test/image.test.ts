import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { Auth } from '../src/auth.ts';
import type { ChannelList, Settings } from '../src/config.ts';
import { openDatabase } from '../src/db.ts';
import { Guide } from '../src/guide.ts';
import { Scheduler } from '../src/scheduler.ts';
import { createApp } from '../src/server.ts';

test('programme pictures come through our server, and only pictures do', async (t) => {
  const seen: (string | undefined)[] = [];
  const host = createServer((request, response) => {
    seen.push(request.headers['user-agent']);
    if (request.url === '/ok') response.writeHead(200, { 'Content-Type': 'image/jpeg' }).end('picture');
    else if (request.url === '/svg') response.writeHead(200, { 'Content-Type': 'image/svg+xml' }).end('<svg/>');
    else if (request.url === '/html') response.writeHead(200, { 'Content-Type': 'text/html' }).end('secret');
    else if (request.url === '/big') response.writeHead(200, { 'Content-Type': 'image/png' }).end(Buffer.alloc(5_000_001));
    else response.writeHead(404, { 'Content-Type': 'image/png' }).end();
  }).listen(0, '127.0.0.1');
  await once(host, 'listening');
  const base = `http://127.0.0.1:${(host.address() as AddressInfo).port}`;

  const all = [{ id: 'a', name: 'A', source: { type: 'x' } }];
  const channels = { all, get: () => all[0] } as unknown as ChannelList;
  const db = openDatabase(':memory:');
  const guide = new Guide(db, () => all);
  const hour = Math.floor(Date.now() / 3_600_000) * 3_600_000;
  const time = (i: number) => new Date(hour + i * 3_600_000).toISOString().replace(/\D/g, '').slice(0, 14) + ' +0000';
  const pictures = ['/ok', '/svg', '/html', '/big', '/missing'];
  guide.import(`<tv><channel id="a"><display-name>A</display-name></channel>${pictures.map((path, i) =>
    `<programme start="${time(i)}" stop="${time(i + 1)}" channel="a"><title>x</title><icon src="${base}${path}" /></programme>`).join('')}</tv>`);
  const auth = new Auth(db, '127.0.0.1');
  const app = createApp(channels, guide, new Scheduler(db, guide, channels, {} as Settings), {} as Settings, auth).listen(0, '127.0.0.1');
  t.after(() => { for (const s of [app, host]) { s.closeAllConnections(); s.close(); } });
  await once(app, 'listening');
  const root = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  const image = (i: number, channel = 'a') =>
    fetch(`${root}/api/channels/${channel}/programmes/${hour + i * 3_600_000}/image`, { headers: { 'User-Agent': 'My Browser' } });

  const ok = await image(0);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('content-type'), 'image/jpeg');
  assert.equal(await ok.text(), 'picture');
  assert.ok(!seen.includes('My Browser'), 'nothing about the browser is passed on');
  for (const i of [1, 2, 3, 4, 99]) assert.equal((await image(i)).status, 404, pictures[i] ?? 'unknown programme');
  assert.equal((await image(0, 'b')).status, 404);
  assert.match((await fetch(root)).headers.get('content-security-policy')!, /default-src 'self'/);

  await auth.setPassword('correct horse');
  assert.equal((await image(0)).status, 401);
});
