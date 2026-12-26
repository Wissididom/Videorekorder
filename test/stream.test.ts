/** The `stream` source against a fake tuner: endless MPEG-TS over HTTP, as Tvheadend and HDHomeRun send it. */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Settings } from '../src/config.ts';
import type { Recording } from '../src/db.ts';
import { finish, record } from '../src/recorder.ts';
import stream from '../src/sources/stream.ts';

test('records DVB-style MPEG-2 video from a tuner and reconnects after a drop-out', async (t) => {
  const recordingsDir = mkdtempSync(join(tmpdir(), 'videorekorder-stream-'));
  let connections = 0;
  const tuner = createServer((_, response) => {
    const encoder = spawn('ffmpeg', ['-v', 'error', '-re', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=25', '-f', 'lavfi', '-i', 'sine',
      '-c:v', 'mpeg2video', '-g', '12', '-c:a', 'mp2', '-f', 'mpegts', 'pipe:1'], { stdio: ['ignore', 'pipe', 'ignore'] });
    encoder.stdout.pipe(response);
    response.on('close', () => encoder.kill('SIGKILL'));
    if (++connections === 1) setTimeout(() => response.destroy(), 6000);
  }).listen(0, '127.0.0.1');
  t.after(() => {
    tuner.closeAllConnections();
    tuner.close();
    rmSync(recordingsDir, { recursive: true, force: true });
  });
  await once(tuner, 'listening');

  const url = `http://127.0.0.1:${(tuner.address() as AddressInfo).port}/channel`;
  const source = { type: 'stream', url };
  stream.validate(source);
  const settings = { recordingsDir, maxHeight: 1080, minFreeDiskGB: 0 } as Settings;
  const start = Date.now();
  const stop = start + 18_000;
  const recording = { id: 1, channel_name: 'Tuner', title: 'Show', subtitle: '', start, stop, rec_from: start, rec_to: stop } as Recording;

  const error = await record(recording, { id: 't', name: 'Tuner', source }, stream, settings, AbortSignal.timeout(45_000));
  const result = await finish(recording, settings, error);
  assert.equal(connections, 2);
  assert.equal(result.status, 'done', result.error ?? '');
  assert.match(result.file!, /\.mkv$/); // browsers can't play these codecs
  const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_name', '-of', 'json', join(recordingsDir, result.file!)]);
  const info = JSON.parse(String(probe.stdout));
  assert.deepEqual(info.streams.map((s: { codec_name: string }) => s.codec_name), ['mpeg2video', 'mp2']);
  // The seconds spent reconnecting are lost, everything else must be there.
  const seconds = Number(info.format.duration);
  assert.ok(seconds > 10 && seconds < 20, `got ${seconds} s`);
});
