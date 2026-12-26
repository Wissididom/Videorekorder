/** HLS livestreams (.m3u8), including rewinding into the broadcaster's DVR window. */
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { SourceType } from './types.ts';

export interface Variant { url: string; bandwidth: number; height: number; audioGroup?: string; attributes: string }
export interface Audio { url: string; group: string; isDefault: boolean }
export interface Segment { start: number; duration: number }

const lines = (text: string) => text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

function attribute(line: string, name: string): string | undefined {
  const match = line.match(new RegExp(`[:,]${name}=(?:"([^"]*)"|([^,]*))`));
  return match?.[1] ?? match?.[2];
}

export function parseMaster(text: string, baseUrl: string): { variants: Variant[]; audios: Audio[] } {
  const variants: Variant[] = [];
  const audios: Audio[] = [];
  let pending: string | undefined;
  for (const line of lines(text)) {
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      pending = line;
    } else if (line.startsWith('#EXT-X-MEDIA:') && attribute(line, 'TYPE') === 'AUDIO') {
      const uri = attribute(line, 'URI');
      if (uri) {
        audios.push({
          url: new URL(uri, baseUrl).href,
          group: attribute(line, 'GROUP-ID') ?? '',
          isDefault: attribute(line, 'DEFAULT') === 'YES',
        });
      }
    } else if (!line.startsWith('#') && pending) {
      variants.push({
        url: new URL(line, baseUrl).href,
        bandwidth: Number(attribute(pending, 'BANDWIDTH') ?? 0),
        height: Number(attribute(pending, 'RESOLUTION')?.split('x')[1] ?? 0),
        audioGroup: attribute(pending, 'AUDIO'),
        attributes: pending.slice('#EXT-X-STREAM-INF:'.length),
      });
      pending = undefined;
    }
  }
  return { variants, audios };
}

/** Best picture not taller than maxHeight; the first listed wins ties (later ones are backup CDNs). */
export function pickVariant(variants: Variant[], maxHeight: number): Variant {
  const better = (a: Variant, b: Variant) => b.height - a.height || b.bandwidth - a.bandwidth;
  const fitting = variants.filter((v) => v.height <= maxHeight).sort(better);
  const choice = fitting[0] ?? [...variants].sort((a, b) => -better(a, b))[0];
  if (!choice) throw new Error('Stream offers no video variants');
  return choice;
}

/** Segments with broadcast times. Without PROGRAM-DATE-TIME the live edge is assumed to be `now`. */
export function parseMedia(text: string, now: number): Segment[] {
  const segments: Segment[] = [];
  let clock: number | undefined;
  let duration = 0;
  for (const line of lines(text)) {
    if (line.startsWith('#EXT-X-KEY:') && !['NONE', 'AES-128'].includes(attribute(line, 'METHOD') ?? '')) {
      throw new Error('Stream is DRM-protected, which is not supported');
    } else if (line.startsWith('#EXT-X-PROGRAM-DATE-TIME:')) {
      clock = Date.parse(line.slice('#EXT-X-PROGRAM-DATE-TIME:'.length));
    } else if (line.startsWith('#EXTINF:')) {
      duration = parseFloat(line.slice('#EXTINF:'.length)) * 1000;
    } else if (!line.startsWith('#')) {
      segments.push({ start: clock ?? NaN, duration });
      if (clock !== undefined) clock += duration;
    }
  }
  // Fill in times for segments that precede the first timestamp, or all of them if there is none.
  let next = now;
  for (const segment of segments.toReversed()) {
    if (Number.isNaN(segment.start)) segment.start = next - segment.duration;
    next = segment.start;
  }
  return segments;
}

/** Index of the segment being broadcast at `from`, clamped to what is available. */
export function segmentIndexAt(segments: Segment[], from: number): number {
  const index = segments.findIndex((s) => s.start + s.duration > from);
  // Stay a few segments behind the live edge, as players are expected to.
  const newest = Math.max(0, segments.length - 3);
  return index < 0 ? newest : Math.min(index, newest);
}

async function fetchText(url: string): Promise<{ text: string; url: string }> {
  const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
  return { text: await response.text(), url: response.url };
}

const hls: SourceType = {
  type: 'hls',

  validate(source) {
    if (typeof source.url !== 'string' || !URL.canParse(source.url)) throw new Error('needs a valid "url"');
  },

  async open(source, { from, maxHeight, workDir }) {
    const master = await fetchText(source.url as string);
    let input = master.url;
    let media = master.text;

    if (master.text.includes('#EXT-X-STREAM-INF:')) {
      const { variants, audios } = parseMaster(master.text, master.url);
      const variant = pickVariant(variants, maxHeight);
      const group = audios.filter((a) => a.group === variant.audioGroup);
      const audio = group.find((a) => a.isDefault) ?? group[0];
      media = (await fetchText(variant.url)).text;

      // Give ffmpeg a master playlist with just our choice. Otherwise it downloads every
      // quality, and opening video and audio as separate inputs would lose their sync.
      input = join(workDir, 'input.m3u8');
      await writeFile(input, [
        '#EXTM3U',
        ...(audio ? [`#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="main",DEFAULT=YES,URI="${audio.url}"`] : []),
        `#EXT-X-STREAM-INF:BANDWIDTH=${variant.bandwidth || 1}${audio ? ',AUDIO="audio"' : ''}`,
        variant.url,
        '',
      ].join('\n'));
    }

    const segments = parseMedia(media, Date.now());
    if (!segments.length) throw new Error('Stream has no segments (off air?)');
    const index = segmentIndexAt(segments, from);
    return {
      startsAt: segments[index]!.start,
      inputArgs: [
        '-protocol_whitelist', 'file,http,https,tcp,tls,crypto',
        '-rw_timeout', '20000000',
        // Counted from the live edge, so it is unaffected by the start of the window moving on.
        '-live_start_index', String(index - segments.length),
        '-i', input,
      ],
    };
  },
};

export default hls;
