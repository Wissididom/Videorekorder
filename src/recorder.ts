/** Turns one recording row into a video file, surviving stream drop-outs and restarts. */
import { spawn } from 'node:child_process';
import { mkdir, readdir, rename, rm, stat, statfs, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Settings } from './config.ts';
import type { Recording } from './db.ts';
import type { Channel, SourceType } from './sources/types.ts';

export interface Outcome { status: 'done' | 'partial' | 'failed'; file: string | null; size: number; error: string | null }
/** `start` and `end` are broadcast times; `firstTimestamp` is where the file's own clock begins, in seconds. */
interface Part { file: string; start: number; end: number; firstTimestamp: number }

const STALL_MS = 60_000;
/** Dropped seconds at the edges (keyframes, live delay) that don't make a recording incomplete. */
const TOLERANCE_MS = 15_000;

function run(command: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err = (err + d).slice(-2000)));
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(err.trim() || `${command} exited with ${code}`))));
  });
}

/** Runs ffmpeg into `file`; resolves when it exits, is aborted, or stops producing data. */
async function capture(args: string[], file: string, signal: AbortSignal): Promise<string> {
  const child = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-2000)));
  const exited = new Promise<void>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', () => resolve());
  });

  const stop = () => {
    child.kill('SIGINT'); // lets ffmpeg flush the file
    setTimeout(() => child.kill('SIGKILL'), 5000).unref();
  };
  if (signal.aborted) stop();
  signal.addEventListener('abort', stop, { once: true });

  let lastSize = -1;
  let lastGrowth = Date.now();
  const watchdog = setInterval(async () => {
    const size = await stat(file).then((s) => s.size, () => 0);
    if (size !== lastSize) {
      lastSize = size;
      lastGrowth = Date.now();
    } else if (Date.now() - lastGrowth > STALL_MS) {
      stderr += '\nNo data for a minute';
      stop();
    }
  }, 5000);
  try {
    await exited;
  } finally {
    clearInterval(watchdog);
    signal.removeEventListener('abort', stop);
  }
  return stderr.trim().split('\n').at(-1) ?? '';
}

async function probe(file: string): Promise<{ duration: number; firstTimestamp: number }> {
  try {
    const out = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=start_time,duration', '-of', 'json', file]);
    const { format } = JSON.parse(out) as { format: { start_time?: string; duration?: string } };
    return { duration: (parseFloat(format.duration ?? '') || 0) * 1000, firstTimestamp: parseFloat(format.start_time ?? '') || 0 };
  } catch {
    return { duration: 0, firstTimestamp: 0 }; // empty or unreadable part
  }
}

/** Parts are named `<start ms>.ts`, so a restarted server knows what it already has. */
async function readParts(workDir: string): Promise<Part[]> {
  const parts: Part[] = [];
  for (const name of await readdir(workDir)) {
    const start = Number(name.match(/^(\d+)\.ts$/)?.[1]);
    if (!start) continue;
    const file = join(workDir, name);
    const { duration, firstTimestamp } = await probe(file);
    if (duration > 0) parts.push({ file, start, end: start + duration, firstTimestamp });
  }
  return parts.sort((a, b) => a.start - b.start);
}

export function fileName(r: Pick<Recording, 'id' | 'channel_name' | 'title' | 'subtitle' | 'start'>): string {
  const d = new Date(r.start);
  const two = (n: number) => String(n).padStart(2, '0');
  const date = `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}${two(d.getMinutes())}`;
  const title = [r.title, r.subtitle].filter(Boolean).join(' - ');
  const clean = (text: string) => text.replace(/[\p{Cc}<>:"/\\|?*]+/gu, ' ').replace(/\s+/g, ' ').trim();
  // Slicing by character count keeps the name below the 255 byte limit even if all are umlauts.
  return `${date} ${clean(r.channel_name).slice(0, 30)} - ${[...clean(title)].slice(0, 80).join('')} [${r.id}]`;
}

export const workDirOf = (settings: Settings, id: number) => join(settings.recordingsDir, '.parts', String(id));

/**
 * Records until rec_to or until `signal` aborts. Always leaves the parts on disk;
 * call `finish` to turn them into the final file.
 */
export async function record(
  recording: Recording, channel: Channel, source: SourceType, settings: Settings, signal: AbortSignal,
): Promise<string | null> {
  const workDir = workDirOf(settings, recording.id);
  await mkdir(workDir, { recursive: true });
  let position = Math.max(recording.rec_from, (await readParts(workDir)).at(-1)?.end ?? 0);
  let error: string | null = null;

  for (let failures = 0; !signal.aborted && recording.rec_to - position > 1000;) {
    let progressed = false;
    try {
      const disk = await statfs(workDir);
      if (disk.bavail * disk.bsize < settings.minFreeDiskGB * 1e9) return 'Not enough free disk space';

      const input = await source.open(channel.source, { from: position, maxHeight: settings.maxHeight, workDir });
      const startsAt = Math.round(input.startsAt);
      if (startsAt >= recording.rec_to) return error ?? 'The programme is no longer available from this source';
      const file = join(workDir, `${startsAt}.ts`);
      const problem = await capture([
        '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
        ...input.inputArgs,
        '-map', '0:v:0', '-map', '0:a:0?', '-c', 'copy',
        '-t', String((recording.rec_to - startsAt) / 1000),
        '-f', 'mpegts', file,
      ], file, signal);
      const { duration } = await probe(file);
      if (duration > 0) {
        progressed = startsAt + duration > position + 1000;
        position = Math.max(position, startsAt + duration);
      } else {
        error = problem || 'Stream delivered no video';
        await rm(file, { force: true });
      }
    } catch (e) {
      error = (e as Error).message;
    }
    if (signal.aborted || recording.rec_to - position <= 1000) break;
    failures = progressed ? 0 : failures + 1;
    // Once the programme is over, a source that still yields nothing has nothing more to give.
    if (failures >= 5 && Date.now() > recording.rec_to) break;
    console.warn(`Recording ${recording.id}: interrupted, retrying (${error ?? 'stream ended'})`);
    await sleep(Math.min(30_000, 2000 * 2 ** failures), undefined, { signal }).catch(() => {});
  }
  return error;
}

/** Browsers play H.264 with AAC. Tuners often deliver MPEG-2 video or MP2/AC-3 sound instead. */
async function playsInBrowser(file: string): Promise<boolean> {
  const codecs = await run('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', file]).catch(() => '');
  return codecs.split(/\s+/).filter(Boolean).every((codec) => codec === 'h264' || codec === 'aac');
}

/** Joins the parts into one MP4 if browsers can play it, otherwise into an MKV for desktop players. */
export async function finish(recording: Recording, settings: Settings, error: string | null): Promise<Outcome> {
  const workDir = workDirOf(settings, recording.id);
  const parts = await readParts(workDir).catch(() => []);
  if (!parts.length) {
    await rm(workDir, { recursive: true, force: true });
    return { status: 'failed', file: null, size: 0, error: error ?? 'Nothing was recorded' };
  }

  const list = join(workDir, 'parts.txt');
  await writeFile(list, parts.map((part, i) => {
    // A resumed part starts at a segment boundary, slightly before the previous one ended.
    const next = parts[i + 1];
    const cut = next && next.start < part.end ? `outpoint ${part.firstTimestamp + (next.start - part.start) / 1000}\n` : '';
    return `file '${part.file.replaceAll("'", "'\\''")}'\n${cut}`;
  }).join(''));
  let name = '';
  let lastError = '';
  for (const extension of (await playsInBrowser(parts[0]!.file)) ? ['mp4', 'mkv'] : ['mkv']) {
    const temporary = join(workDir, `joined.${extension}`);
    try {
      await run('ffmpeg', [
        '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
        '-f', 'concat', '-safe', '0', '-i', list, '-map', '0', '-c', 'copy',
        ...(extension === 'mp4' ? ['-movflags', '+faststart'] : []), temporary,
      ]);
      name = `${fileName(recording)}.${extension}`;
      await rename(temporary, join(settings.recordingsDir, name));
      break;
    } catch (e) {
      name = '';
      lastError = (e as Error).message;
    }
  }
  // Keep the raw parts if they could not be joined, rather than losing the recording.
  if (!name) return { status: 'failed', file: null, size: 0, error: `Could not join ${workDir}: ${lastError}` };
  await rm(workDir, { recursive: true, force: true });

  const { size } = await stat(join(settings.recordingsDir, name));
  // Judged against the programme itself: missing padding is no loss.
  let missing = Math.max(0, parts[0]!.start - recording.start) + Math.max(0, recording.stop - parts.at(-1)!.end);
  for (let i = 1; i < parts.length; i++) missing += Math.max(0, parts[i]!.start - parts[i - 1]!.end);
  missing = Math.min(missing, recording.stop - recording.start);
  if (missing <= TOLERANCE_MS) return { status: 'done', file: name, size, error: null };
  return { status: 'partial', file: name, size, error: `About ${Math.max(1, Math.round(missing / 60_000))} min of the programme are missing` };
}
