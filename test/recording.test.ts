/** Records from a local fake sender, using real ffmpeg. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createReadStream, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Auth } from '../src/auth.ts';
import type { ChannelList, Settings } from '../src/config.ts';
import { openDatabase } from '../src/db.ts';
import { Guide } from '../src/guide.ts';
import { Scheduler } from '../src/scheduler.ts';
import { createApp } from '../src/server.ts';
import { loadSourceTypes } from '../src/sources/index.ts';
import type { Channel } from '../src/sources/types.ts';

const dir = mkdtempSync(join(tmpdir(), 'videorekorder-test-'));
let sender: Server;
let base = '';

before(async () => {
  assert.equal(spawnSync('ffmpeg', ['-version']).status, 0, 'ffmpeg is required');
  const made = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=25', '-f', 'lavfi', '-i', 'sine',
    '-t', '60', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '25', '-c:a', 'aac', '-f', 'hls', '-hls_time', '2', '-hls_list_size', '0',
    '-hls_segment_filename', join(dir, 's%03d.ts'), join(dir, 'all.m3u8')]);
  assert.equal(made.status, 0, String(made.stderr));
  const startedAt = Date.now() - 40_000; // 40 s of the broadcast are already in the rewind window
  sender = createServer((request, response) => {
    const path = request.url!.slice(1);
    if (path === 'live.m3u8') {
      const count = Math.min(30, Math.floor((Date.now() - startedAt) / 2000));
      const segments = Array.from({ length: count }, (_, i) =>
        `#EXT-X-PROGRAM-DATE-TIME:${new Date(startedAt + i * 2000).toISOString()}\n#EXTINF:2.0,\ns${String(i).padStart(3, '0')}.ts\n`);
      response.end(`#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:0\n${segments.join('')}`);
    } else if (/^s\d+\.ts$/.test(path)) {
      createReadStream(join(dir, path)).pipe(response);
    } else {
      response.writeHead(404).end();
    }
  }).listen(0, '127.0.0.1');
  await once(sender, 'listening');
  base = `http://127.0.0.1:${(sender.address() as AddressInfo).port}`;
});

after(() => {
  sender?.closeAllConnections();
  sender?.close();
  rmSync(dir, { recursive: true, force: true });
});

const xmlTime = (ms: number) => new Date(ms).toISOString().replace(/\D/g, '').slice(0, 14) + ' +0000';
const programme = (title: string, start: number, stop: number) =>
  `<programme start="${xmlTime(start)}" stop="${xmlTime(stop)}" channel="t"><title>${title}</title></programme>`;
const feed = (...programmes: string[]) => `<tv><channel id="t"><display-name>Test HD</display-name></channel>${programmes.join('')}</tv>`;
const second = (ms: number) => Math.floor(ms / 1000) * 1000;

async function setup(name: string) {
  const types = await loadSourceTypes();
  const list: Channel[] = [{ id: 'test', name: 'Test', rewindMinutes: 1, source: { type: 'hls', url: `${base}/live.m3u8` } }];
  const channels = {
    all: list, get: (id: string) => list.find((c) => c.id === id), sourceType: (c: Channel) => types.get(c.source.type)!,
  } as unknown as ChannelList;
  const recordingsDir = mkdtempSync(join(dir, name));
  const settings = { recordingsDir, maxHeight: 1080, paddingBeforeMinutes: 0, paddingAfterMinutes: 0, minFreeDiskGB: 0 } as Settings;
  const db = openDatabase(':memory:');
  const guide = new Guide(db, () => channels.all);
  const create = () => new Scheduler(db, guide, channels, settings);
  return { channels, guide, settings, create, recordingsDir, db };
}

async function until(condition: () => boolean, ms = 40_000) {
  const end = Date.now() + ms;
  while (!condition()) {
    assert.ok(Date.now() < end, 'timed out');
    await sleep(100);
  }
}

function duration(file: string): number {
  return Number(String(spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]).stdout));
}

test('records a running programme from its beginning, across a server restart, and serves it', async (t) => {
  const { channels, guide, settings, create, recordingsDir, db } = await setup('a');
  const start = second(Date.now() - 20_000);
  const stop = start + 30_000;
  guide.import(feed(programme('Show', start, stop)));

  let scheduler = create();
  t.after(() => scheduler.shutdown()); // also after a failure, or its timer keeps the test alive
  scheduler.start();
  const { id } = scheduler.add('test', start);
  await sleep(4000);
  await scheduler.shutdown();
  assert.equal(scheduler.get(id)!.status, 'recording');

  scheduler = create();
  scheduler.start();
  await until(() => !['scheduled', 'recording', 'finishing'].includes(scheduler.get(id)!.status));
  const result = scheduler.get(id)!;
  assert.equal(result.status, 'done', result.error ?? '');
  const seconds = duration(join(recordingsDir, result.file!));
  assert.ok(seconds > 27 && seconds < 35, `expected about 30 s, got ${seconds}`);

  const app = createApp(channels, guide, scheduler, settings, new Auth(db, '127.0.0.1')).listen(0, '127.0.0.1');
  t.after(() => { app.closeAllConnections(); app.close(); });
  await once(app, 'listening');
  const url = `http://127.0.0.1:${(app.address() as AddressInfo).port}/api/recordings`;
  const part = await fetch(`${url}/${id}/video`, { headers: { Range: 'bytes=4-7' } });
  assert.equal(part.status, 206);
  assert.equal(await part.text(), 'ftyp');
  const foreign = await fetch(`${url}/${id}`, { method: 'DELETE', headers: { Origin: 'https://evil.example' } });
  assert.equal(foreign.status, 403);
  assert.equal((await fetch(`${url}/${id}`, { method: 'DELETE' })).status, 200);
  assert.deepEqual(readdirSync(recordingsDir).filter((f) => f !== '.parts'), []);
});

test('series rules plan future episodes, follow guide changes and respect cancellations', async () => {
  const { guide, create } = await setup('b');
  const scheduler = create();
  const t = second(Date.now() + 3_600_000);
  guide.import(feed(programme('Älska', t, t + 60_000), programme('Other', t + 60_000, t + 120_000), programme('älska', t + 7_200_000, t + 7_260_000)));
  assert.equal(guide.search('ÄLSKA').length, 2);
  scheduler.addRule('Älska', 'test');
  assert.deepEqual(scheduler.recordings().map((r) => r.start), [t + 7_200_000, t]);

  await scheduler.remove(scheduler.recordings()[1]!.id);
  scheduler.applyRules();
  assert.deepEqual(scheduler.recordings().map((r) => r.start), [t + 7_200_000]);

  // The second episode starts 10 minutes later than announced.
  guide.import(feed(programme('Other', t, t + 60_000), programme('älska', t + 7_800_000, t + 7_860_000)));
  scheduler.guideChanged();
  assert.deepEqual(scheduler.recordings().map((r) => [r.start, r.stop]), [[t + 7_800_000, t + 7_860_000]]);

  // Channels without guide data can still be recorded by time.
  assert.equal(scheduler.addManual('test', t, t + 60_000, ' ').title, 'Recording');
  assert.throws(() => scheduler.addManual('test', t, t, 'x'), /end must be after/);
  await scheduler.remove(scheduler.recordings().find((r) => r.start === t)!.id);

  scheduler.removeRule(scheduler.rules()[0]!.id);
  assert.equal(scheduler.recordings().length, 0);
});
