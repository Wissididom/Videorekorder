import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Auth } from '../src/auth.ts';
import type { ChannelList, Settings } from '../src/config.ts';
import { openDatabase } from '../src/db.ts';
import { Guide } from '../src/guide.ts';
import { Scheduler } from '../src/scheduler.ts';
import { createApp } from '../src/server.ts';
import stream from '../src/sources/stream.ts';

test('live view streams MP4, stops with the viewer, and reports problems', async (t) => {
  let watching = 0;
  const tuner = createServer((request, response) => {
    if (request.url === '/off') return void response.writeHead(404).end();
    watching++;
    const encoder = spawn('ffmpeg', ['-v', 'error', '-re', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=25', '-f', 'lavfi', '-i', 'sine',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '10', '-c:a', 'mp2', '-f', 'mpegts', 'pipe:1'], { stdio: ['ignore', 'pipe', 'ignore'] });
    encoder.stdout.pipe(response);
    response.on('close', () => { watching--; encoder.kill('SIGKILL'); });
  }).listen(0, '127.0.0.1');
  await once(tuner, 'listening');
  const base = `http://127.0.0.1:${(tuner.address() as AddressInfo).port}`;
  const all = [{ id: 'on', name: 'On', source: { type: 'stream', url: `${base}/on` } }, { id: 'off', name: 'Off', source: { type: 'stream', url: `${base}/off` } }];
  const channels = { all, get: (id: string) => all.find((c) => c.id === id), sourceType: () => stream } as unknown as ChannelList;
  const db = openDatabase(':memory:');
  const guide = new Guide(db, () => all);
  const settings = { maxHeight: 1080 } as Settings;
  const auth = new Auth(db, '127.0.0.1');
  const app = createApp(channels, guide, new Scheduler(db, guide, channels, settings), settings, auth).listen(0, '127.0.0.1');
  t.after(() => { for (const s of [app, tuner]) { s.closeAllConnections(); s.close(); } });
  await once(app, 'listening');
  const live = (id: string, signal?: AbortSignal) => fetch(`http://127.0.0.1:${(app.address() as AddressInfo).port}/api/channels/${id}/live`, { signal });

  const leave = new AbortController();
  const response = await live('on', leave.signal);
  assert.equal(response.status, 200);
  // Picture and sound have to keep coming, not just start.
  const chunks: Uint8Array[] = [];
  const reader = response.body!.getReader();
  for (const end = Date.now() + 5000; Date.now() < end;) chunks.push((await reader.read()).value!);
  const probe = spawnSync('ffprobe', ['-v', 'quiet', '-show_entries', 'packet=codec_type,pts_time:stream=codec_name,extradata_size', '-of', 'json', '-'], { input: Buffer.concat(chunks) });
  const { packets, streams } = JSON.parse(String(probe.stdout)) as {
    packets: { codec_type: string; pts_time: string }[]; streams: { codec_name: string; extradata_size?: number }[];
  };
  // Browsers ignore sound that is not described in the header, and most don't know the MP2 of this tuner.
  assert.deepEqual(streams.map((s) => [s.codec_name, (s.extradata_size ?? 0) > 0]), [['h264', true], ['aac', true]]);
  for (const type of ['video', 'audio']) {
    const last = Math.max(0, ...packets.filter((p) => p.codec_type === type).map((p) => Number(p.pts_time)));
    assert.ok(last > 2, `${type} ends after ${last} s`);
  }
  assert.equal(watching, 1);
  leave.abort();
  for (let i = 0; i < 40 && watching; i++) await sleep(50);
  assert.equal(watching, 0, 'the sender is released when the viewer leaves');

  const off = await live('off');
  assert.equal(off.status, 503);
  assert.match((await off.json()).error, /^Off could not be played: .*404/);
  assert.equal((await live('nope')).status, 404);
  await auth.setPassword('correct horse');
  assert.equal((await live('on')).status, 401);
});
