import type { DatabaseSync } from 'node:sqlite';
import { gunzipSync } from 'node:zlib';
import { transaction } from './db.ts';
import type { Channel } from './sources/types.ts';
import { parseXmltv, type Programme } from './xmltv.ts';

export interface ChannelProgramme extends Omit<Programme, 'epgId'> { channelId: string }

const HOUR = 3_600_000;
const KEEP = 14 * 24 * HOUR;
const COLUMNS = 'start, stop, title, subtitle, description, category, episode, image';

/** "RTL HD" and "rtl" are the same sender. */
export const normaliseName = (name: string) =>
  name.toLowerCase().replace(/\b(hd|sd|uhd|fernsehen)\b/g, '').replace(/[^\p{L}\p{N}]/gu, '');

export class Guide {
  #db: DatabaseSync;
  #channels: () => readonly Channel[];

  constructor(db: DatabaseSync, channels: () => readonly Channel[]) {
    this.#db = db;
    this.#channels = channels;
  }

  get lastRefresh(): number {
    const row = this.#db.prepare("SELECT value FROM meta WHERE key = 'epg_refresh'").get();
    return Number(row?.value ?? 0);
  }

  async refresh(urls: string[]): Promise<void> {
    let succeeded = false;
    for (const url of urls) {
      try {
        const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const bytes = Buffer.from(await response.arrayBuffer());
        const gzipped = bytes[0] === 0x1f && bytes[1] === 0x8b;
        const count = this.import((gzipped ? gunzipSync(bytes) : bytes).toString('utf8'));
        console.log(`Guide: ${count} programmes from ${url}`);
        succeeded = true;
      } catch (error) {
        console.error(`Guide ${url} failed: ${(error as Error).message}`);
      }
    }
    if (succeeded) {
      this.#db.prepare("INSERT OR REPLACE INTO meta VALUES ('epg_refresh', ?)").run(String(Date.now()));
    }
  }

  import(xml: string): number {
    const { channels, programmes } = parseXmltv(xml);
    if (!programmes.length) throw new Error('contains no programmes');
    // The feed replaces everything we knew from its first programme on, so moved shows don't linger.
    const firstStart = new Map<string, number>();
    for (const p of programmes) {
      firstStart.set(p.epgId, Math.min(p.start, firstStart.get(p.epgId) ?? Infinity));
    }
    const addChannel = this.#db.prepare('INSERT OR REPLACE INTO epg_channels VALUES (?, ?)');
    const clear = this.#db.prepare('DELETE FROM programmes WHERE epg_id = ? AND start >= ?');
    const add = this.#db.prepare('INSERT OR REPLACE INTO programmes VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    transaction(this.#db, () => {
      for (const c of channels) addChannel.run(c.id, c.name);
      for (const [epgId, start] of firstStart) clear.run(epgId, start);
      for (const p of programmes) {
        add.run(p.epgId, p.start, p.stop, p.title, p.subtitle, p.description, p.category, p.episode, p.image);
      }
      this.#db.prepare('DELETE FROM programmes WHERE stop < ?').run(Date.now() - KEEP);
    });
    return programmes.length;
  }

  /** Guide id for each of our channels: the configured one, or else the best match by name. */
  epgIds(): Map<string, string> {
    const rows = this.#db.prepare('SELECT id, name FROM epg_channels').all() as { id: string; name: string }[];
    const known = new Set(rows.map((r) => r.id));
    const byName = new Map(rows.map((r) => [normaliseName(r.name), r.id]));
    const result = new Map<string, string>();
    for (const channel of this.#channels()) {
      const id = channel.epgId && known.has(channel.epgId) ? channel.epgId : byName.get(normaliseName(channel.name));
      if (id) result.set(channel.id, id);
    }
    return result;
  }

  between(from: number, to: number): ChannelProgramme[] {
    const query = this.#db.prepare(`SELECT ${COLUMNS} FROM programmes WHERE epg_id = ? AND stop > ? AND start < ? ORDER BY start`);
    return [...this.epgIds()].flatMap(([channelId, epgId]) =>
      query.all(epgId, from, to).map((row) => ({ ...row, channelId }) as unknown as ChannelProgramme));
  }

  search(text: string, limit = 100): ChannelProgramme[] {
    const query = this.#db.prepare(`
      SELECT ${COLUMNS} FROM programmes
      WHERE epg_id = ? AND stop > ? AND instr(fold(title || ' ' || subtitle || ' ' || category), ?) > 0`);
    return [...this.epgIds()]
      .flatMap(([channelId, epgId]) =>
        query.all(epgId, Date.now(), text.toLowerCase()).map((row) => ({ ...row, channelId }) as unknown as ChannelProgramme))
      .sort((a, b) => a.start - b.start)
      .slice(0, limit);
  }

  find(channelId: string, start: number): ChannelProgramme | undefined {
    const epgId = this.epgIds().get(channelId);
    const row = epgId && this.#db.prepare(`SELECT ${COLUMNS} FROM programmes WHERE epg_id = ? AND start = ?`).get(epgId, start);
    return row ? ({ ...row, channelId } as unknown as ChannelProgramme) : undefined;
  }
}
