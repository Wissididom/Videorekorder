/** Live view: passes a sender on to the browser as an endless MP4, without converting the picture. */
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Channel, SourceType } from './sources/types.ts';

const MAX_VIEWERS = 5;
/** Enough for a preview, and gentler on the network than Full HD. */
const MAX_HEIGHT = 720;
/** Starting this far back gives the player a reserve. Right at the live edge, playback stutters. */
const RESERVE_MS = 30_000;
let viewers = 0;

export class PreviewError extends Error {}

/** Resolves when the viewer has left or the stream has ended. */
export async function preview(channel: Channel, source: SourceType, maxHeight: number, response: ServerResponse): Promise<void> {
  if (viewers >= MAX_VIEWERS) throw new PreviewError('Too many live views are open');
  viewers++;
  let workDir: string | undefined;
  try {
    workDir = await mkdtemp(join(tmpdir(), 'videorekorder-live-'));
    const input = await source.open(channel.source, { from: Date.now() - RESERVE_MS, maxHeight: Math.min(maxHeight, MAX_HEIGHT), workDir })
      .catch((error: Error) => { throw new PreviewError(`${channel.name} is not available: ${error.message}`); });
    if (response.destroyed) return;

    const child = spawn('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-nostdin', ...input.inputArgs,
      // The picture is passed on as it is. The sound is encoded anew: browsers need its description in the
      // header, which ffmpeg doesn't know in time when copying, and tuners may deliver MP2 or AC-3.
      '-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '160k', '-ac', '2',
      '-f', 'mp4', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', 'pipe:1',
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    let problem = '';
    child.stderr.on('data', (d) => (problem = (problem + d).slice(-500)));
    const stop = () => child.kill('SIGKILL');
    response.on('close', stop);

    // Headers go out with the first data, so that a stream that never starts can still be reported.
    child.stdout.once('data', () => {
      if (!response.headersSent) response.writeHead(200, { 'Content-Type': 'video/mp4', 'Cache-Control': 'no-store' });
    });
    // Pausing the player stops the reading, which in turn makes ffmpeg wait.
    child.stdout.pipe(response, { end: false });
    await new Promise<void>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', () => resolve());
    });
    if (response.headersSent) response.end();
    else if (!response.destroyed) {
      throw new PreviewError(`${channel.name} could not be played: ${problem.trim().split('\n').at(-1) || 'no data'}`);
    }
  } finally {
    viewers--;
    if (workDir) await rm(workDir, { recursive: true, force: true });
  }
}
