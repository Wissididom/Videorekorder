import type { Channel } from './sources/types.ts';

export interface PlaylistConfig {
  /** URL or file path (relative to the project) of an M3U playlist. */
  url: string;
  /** Source type used for its entries. Default: hls for .m3u8 URLs, otherwise stream. */
  type?: string;
  /** Only import entries with these names. Default: all. */
  include?: string[];
}

export const slug = (text: string) =>
  text.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

export function parseM3u(text: string, playlist: PlaylistConfig): Channel[] {
  const channels: Channel[] = [];
  let info: string | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('#EXTINF:')) {
      info = line;
    } else if (line && !line.startsWith('#') && info) {
      // The name follows the first comma outside quoted attributes.
      const name = info.replace(/"[^"]*"/g, '').split(',').slice(1).join(',').trim();
      const tvgId = info.match(/tvg-id="([^"]+)"/)?.[1];
      info = undefined;
      if (!name || (playlist.include && !playlist.include.includes(name))) continue;
      const type = playlist.type ?? (/\.m3u8(\?|$)/.test(line) ? 'hls' : 'stream');
      channels.push({ id: slug(name), name, ...(tvgId && { epgId: tvgId }), source: { type, url: line } });
    }
  }
  return channels;
}
