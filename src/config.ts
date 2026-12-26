import { existsSync, readFileSync, watchFile } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseM3u, type PlaylistConfig } from './m3u.ts';
import { validateNotifyUrl } from './notifier.ts';
import type { Channel, SourceType } from './sources/types.ts';

export const ROOT = resolve(import.meta.dirname, '..');
const CHANNELS_FILE = resolve(ROOT, 'config/channels.json');

export interface Settings {
  host: string;
  port: number;
  dataDir: string;
  recordingsDir: string;
  maxHeight: number;
  paddingBeforeMinutes: number;
  paddingAfterMinutes: number;
  minFreeDiskGB: number;
  /** Recordings are deleted this many days after broadcast. 0 or missing: never. */
  deleteAfterDays?: number;
  /** Programme pictures: load them with the details ("auto", the default), or only on a click ("ask"). */
  pictures?: 'auto' | 'ask';
  /** ntfy topic that is told about failed and incomplete recordings. Missing: no notifications. */
  notifyUrl?: string;
  /** ntfy access token, only needed for protected topics or if anonymous messages are refused. */
  notifyToken?: string;
  epg: { refreshHours: number; xmltv: string[] };
}

/** config/settings.json, overridden by the optional settings.local.json of this machine. */
export function loadSettings(configDir = resolve(ROOT, 'config')): Settings {
  const read = (name: string) => JSON.parse(readFileSync(resolve(configDir, name), 'utf8')) as Partial<Settings>;
  const local = existsSync(resolve(configDir, 'settings.local.json')) ? read('settings.local.json') : {};
  const settings = { ...read('settings.json'), ...local } as Settings;
  const days = settings.deleteAfterDays ?? 0;
  if (typeof days !== 'number' || !(days >= 0)) throw new Error('settings: "deleteAfterDays" must be a number, 0 for never');
  if (!['auto', 'ask'].includes(settings.pictures ?? 'auto')) throw new Error('settings: "pictures" must be "auto" or "ask"');
  if (settings.notifyUrl) validateNotifyUrl(settings.notifyUrl);
  if (settings.notifyToken !== undefined && !/^[\w-]+$/.test(settings.notifyToken)) {
    throw new Error('settings: "notifyToken" must be an ntfy access token like tk_...');
  }
  settings.dataDir = resolve(ROOT, settings.dataDir);
  settings.recordingsDir = resolve(ROOT, settings.recordingsDir);
  return settings;
}

export function validateChannels(channels: Channel[], types: Map<string, SourceType>): void {
  const seen = new Set<string>();
  for (const channel of channels) {
    const label = `Channel "${channel.id ?? channel.name}"`;
    if (!channel.id || !channel.name) throw new Error(`${label} needs an "id" and a "name"`);
    if (seen.has(channel.id)) throw new Error(`${label} is defined twice`);
    seen.add(channel.id);
    const type = types.get(channel.source?.type);
    if (!type) throw new Error(`${label} has unknown source type "${channel.source?.type}" (known: ${[...types.keys()].join(', ')})`);
    try {
      type.validate(channel.source);
    } catch (error) {
      throw new Error(`${label} ${(error as Error).message}`);
    }
  }
}

/** The current list of senders. Follows edits to config/channels.json without a restart. */
export class ChannelList {
  #channels: Channel[] = [];
  #types: Map<string, SourceType>;

  constructor(types: Map<string, SourceType>) {
    this.#types = types;
  }

  get all(): readonly Channel[] {
    return this.#channels;
  }

  get(id: string): Channel | undefined {
    return this.#channels.find((c) => c.id === id);
  }

  sourceType(channel: Channel): SourceType {
    return this.#types.get(channel.source.type)!;
  }

  async load(): Promise<void> {
    const file = JSON.parse(await readFile(CHANNELS_FILE, 'utf8')) as { channels: Channel[]; playlists?: PlaylistConfig[] };
    const channels = [...file.channels];
    for (const playlist of file.playlists ?? []) {
      try {
        for (const channel of parseM3u(await readPlaylist(playlist.url), playlist)) {
          // Hand-written entries, and earlier playlists, take precedence.
          if (!channels.some((c) => c.id === channel.id)) channels.push(channel);
        }
      } catch (error) {
        console.error(`Playlist ${playlist.url} skipped: ${(error as Error).message}`);
      }
    }
    validateChannels(channels, this.#types);
    this.#channels = channels;
  }

  watch(onChange: () => void): void {
    watchFile(CHANNELS_FILE, { interval: 2000 }, async () => {
      try {
        await this.load();
        console.log(`Channels reloaded: ${this.#channels.length}`);
        onChange();
      } catch (error) {
        console.error(`channels.json not reloaded, keeping the previous list: ${(error as Error).message}`);
      }
    });
  }
}

async function readPlaylist(url: string): Promise<string> {
  if (!/^https?:/.test(url)) return readFile(resolve(ROOT, url), 'utf8');
  const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.text();
}
