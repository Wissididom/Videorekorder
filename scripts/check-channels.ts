/** Tests every configured sender (or those named as arguments): does video arrive, and how far can it rewind? */
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelList, loadSettings } from '../src/config.ts';
import type { Channel } from '../src/sources/types.ts';
import { loadSourceTypes } from '../src/sources/index.ts';

const settings = loadSettings();
const channels = new ChannelList(await loadSourceTypes());
await channels.load();

function probe(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,height', '-of', 'csv=p=0', ...args], { timeout: 30_000 });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', reject);
    child.on('close', (code) => {
      const codecs = [...new Set(out.trim().split(/\s+/))].filter(Boolean).join(' ');
      if (code === 0 && codecs) resolve(codecs);
      else reject(new Error(err.trim().split('\n').at(-1) || 'no video within 30 s'));
    });
  });
}

async function check(channel: Channel): Promise<boolean> {
  const workDir = await mkdtemp(join(tmpdir(), 'videorekorder-'));
  try {
    const source = channels.sourceType(channel);
    const oldest = await source.open(channel.source, { from: 0, maxHeight: settings.maxHeight, workDir });
    const rewind = Math.floor((Date.now() - oldest.startsAt) / 60_000);
    const { inputArgs } = await source.open(channel.source, { from: Date.now(), maxHeight: settings.maxHeight, workDir });
    console.log(`ok    ${channel.id.padEnd(16)} ${(await probe(inputArgs)).padEnd(20)} rewind ${rewind} min`);
    return true;
  } catch (error) {
    console.log(`FAIL  ${channel.id.padEnd(16)} ${(error as Error).message}`);
    return false;
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

if (spawnSync('ffprobe', ['-version']).error) throw new Error('ffprobe was not found. Please install ffmpeg.');
const wanted = process.argv.slice(2);
const queue = channels.all.filter((c) => !wanted.length || wanted.includes(c.id));
if (!queue.length) console.log('No such channel');
let ok = queue.length > 0;
await Promise.all(Array.from({ length: 6 }, async () => {
  for (let channel = queue.shift(); channel; channel = queue.shift()) ok = (await check(channel)) && ok;
}));
process.exitCode = ok ? 0 : 1;
