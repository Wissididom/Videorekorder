/** Decides what gets recorded and when: single recordings, series rules, guide changes. */
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { ChannelList, Settings } from './config.ts';
import type { Recording, Rule } from './db.ts';
import type { ChannelProgramme, Guide } from './guide.ts';
import { notify, problemMessage, retryDelay } from './notifier.ts';
import { finish, record, workDirOf } from './recorder.ts';

const MINUTE = 60_000;
const GIVE_UP_NOTIFYING_AFTER = 3 * 24 * 60 * MINUTE;
type StopReason = 'stop' | 'delete' | 'shutdown';

export class UserError extends Error {}

export class Scheduler {
  #db: DatabaseSync;
  #guide: Guide;
  #channels: ChannelList;
  #settings: Settings;
  #active = new Map<number, { controller: AbortController; finished: Promise<void> }>();
  #timer: NodeJS.Timeout | undefined;
  #cleanupTimer: NodeJS.Timeout | undefined;
  #notifyTimer: NodeJS.Timeout | undefined;
  #notifying = false;
  #notifyFailures = 0;
  #notifyAgainAt = 0;

  constructor(db: DatabaseSync, guide: Guide, channels: ChannelList, settings: Settings) {
    this.#db = db;
    this.#guide = guide;
    this.#channels = channels;
    this.#settings = settings;
  }

  start(): void {
    // Whatever was running when the server went down continues where it left off.
    this.#db.exec("UPDATE recordings SET status = 'scheduled' WHERE status IN ('recording', 'finishing')");
    this.tick();
    this.#timer = setInterval(() => this.tick(), 5000);
    void this.deleteExpired();
    void this.sendNotifications();
    this.#notifyTimer = setInterval(() => this.sendNotifications(), MINUTE);
    this.#cleanupTimer = setInterval(() => this.deleteExpired(), 60 * MINUTE);
  }

  async shutdown(): Promise<void> {
    clearInterval(this.#timer);
    clearInterval(this.#cleanupTimer);
    clearInterval(this.#notifyTimer);
    for (const job of this.#active.values()) job.controller.abort('shutdown' satisfies StopReason);
    await Promise.all([...this.#active.values()].map((job) => job.finished));
  }

  recordings(): Recording[] {
    return this.#db.prepare("SELECT * FROM recordings WHERE status != 'cancelled' ORDER BY start DESC").all() as unknown as Recording[];
  }

  get(id: number): Recording | undefined {
    return this.#db.prepare('SELECT * FROM recordings WHERE id = ?').get(id) as Recording | undefined;
  }

  rules(): Rule[] {
    return this.#db.prepare('SELECT * FROM rules ORDER BY title').all() as unknown as Rule[];
  }

  tick(): void {
    const due = this.#db.prepare("SELECT * FROM recordings WHERE status = 'scheduled' AND rec_from <= ?").all(Date.now());
    for (const recording of due as unknown as Recording[]) {
      if (this.#active.has(recording.id)) continue;
      const controller = new AbortController();
      const finished = this.#run(recording, controller.signal)
        .catch((error: Error) => {
          console.error(`Recording ${recording.id} failed:`, error);
          this.#update(recording.id, 'failed', error.message);
          this.#reportProblem(recording.id);
        })
        .finally(() => this.#active.delete(recording.id));
      this.#active.set(recording.id, { controller, finished });
    }
  }

  async #run(recording: Recording, signal: AbortSignal): Promise<void> {
    const channel = this.#channels.get(recording.channel_id);
    if (!channel) throw new Error('The channel is no longer configured');
    this.#update(recording.id, 'recording', null);
    console.log(`Recording ${recording.id} started: ${channel.name}, ${recording.title}`);
    const error = await record(recording, channel, this.#channels.sourceType(channel), this.#settings, signal);
    const reason = signal.reason as StopReason | undefined;
    if (reason === 'shutdown' || reason === 'delete') return;

    this.#update(recording.id, 'finishing', null);
    const result = await finish(recording, this.#settings, error);
    this.#db.prepare('UPDATE recordings SET status = ?, file = ?, size = ?, error = ? WHERE id = ?')
      .run(result.status, result.file, result.size, result.error, recording.id);
    console.log(`Recording ${recording.id} ${result.status}${result.error ? `: ${result.error}` : ''}`);
    // Whoever stops a recording early knows that it is incomplete.
    if (result.status === 'failed' || (result.status === 'partial' && reason !== 'stop')) this.#reportProblem(recording.id);
  }

  #reportProblem(id: number): void {
    if (!this.#settings.notifyUrl) return;
    this.#db.prepare('UPDATE recordings SET notify = ? WHERE id = ?').run(Date.now(), id);
    void this.sendNotifications();
  }

  /**
   * Unsent messages stay marked and are retried, since what broke a recording is often the internet
   * connection. The growing pauses avoid pestering a server that refuses them.
   */
  async sendNotifications(now = Date.now()): Promise<void> {
    const { notifyUrl: url, notifyToken: token } = this.#settings;
    if (!url || this.#notifying || now < this.#notifyAgainAt) return;
    this.#notifying = true;
    try {
      const next = this.#db.prepare('SELECT * FROM recordings WHERE notify > 0 ORDER BY id LIMIT 1');
      for (let r = next.get(); r; r = next.get()) {
        const recording = r as unknown as Recording;
        await notify(url, problemMessage(recording), token);
        this.#notifyFailures = 0;
        this.#notifyAgainAt = 0;
        this.#db.prepare('UPDATE recordings SET notify = 0 WHERE id = ?').run(recording.id);
      }
    } catch (error) {
      const delay = retryDelay(++this.#notifyFailures);
      this.#notifyAgainAt = now + delay;
      const { changes } = this.#db.prepare('UPDATE recordings SET notify = 0 WHERE notify > 0 AND notify < ?')
        .run(now - GIVE_UP_NOTIFYING_AFTER);
      console.error(`Notification not sent (${(error as Error).message}), next attempt in ${delay / MINUTE} min`
        + (changes ? `; gave up on ${changes} after three days` : ''));
    } finally {
      this.#notifying = false;
    }
  }

  #update(id: number, status: Recording['status'], error: string | null): void {
    this.#db.prepare('UPDATE recordings SET status = ?, error = ? WHERE id = ?').run(status, error, id);
  }

  add(channelId: string, start: number): Recording {
    const programme = this.#guide.find(channelId, start);
    if (!programme) throw new UserError('This programme is not in the guide');
    return this.#plan(programme);
  }

  /** Records a time span, for channels without guide data. */
  addManual(channelId: string, start: number, stop: number, title: string): Recording {
    if (!this.#channels.get(channelId)) throw new UserError('Unknown channel');
    if (!(start > 0 && stop > start && stop - start <= 24 * 60 * MINUTE)) {
      throw new UserError('The end must be after the start, and at most 24 hours later');
    }
    return this.#plan({
      channelId, start, stop, title: title.trim() || 'Recording', subtitle: '', description: '', category: '', episode: '', image: '',
    });
  }

  #plan(programme: ChannelProgramme): Recording {
    const { channelId, start } = programme;
    const rewind = (this.#channels.get(channelId)?.rewindMinutes ?? 0) * MINUTE;
    if (programme.stop < Date.now() - rewind) throw new UserError('This programme is over and can no longer be recorded');
    const existing = this.#db.prepare('SELECT * FROM recordings WHERE channel_id = ? AND start = ?')
      .get(channelId, start) as Recording | undefined;
    if (existing && !['cancelled', 'failed'].includes(existing.status)) return existing;
    if (existing) this.#db.prepare('DELETE FROM recordings WHERE id = ?').run(existing.id);
    const id = this.#insert(programme, null);
    this.tick();
    return this.get(id)!;
  }

  #insert(p: ChannelProgramme, ruleId: number | null): number {
    const { paddingBeforeMinutes, paddingAfterMinutes } = this.#settings;
    const result = this.#db.prepare(`
      INSERT INTO recordings (channel_id, channel_name, title, subtitle, description, image, start, stop, rec_from, rec_to, rule_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`)
      .run(p.channelId, this.#channels.get(p.channelId)!.name, p.title, p.subtitle, p.description, p.image, p.start, p.stop,
        p.start - paddingBeforeMinutes * MINUTE, p.stop + paddingAfterMinutes * MINUTE, ruleId);
    return Number(result.lastInsertRowid);
  }

  /** Ends a running recording early and keeps what is there. */
  stop(id: number): void {
    const job = this.#active.get(id);
    if (!job) throw new UserError('This recording is not running');
    job.controller.abort('stop' satisfies StopReason);
  }

  /** Cancels a planned recording, or deletes a finished one including its file. */
  async remove(id: number): Promise<void> {
    const job = this.#active.get(id);
    job?.controller.abort('delete' satisfies StopReason);
    await job?.finished;
    const recording = this.get(id);
    if (!recording) return;
    await rm(workDirOf(this.#settings, id), { recursive: true, force: true });
    if (recording.file) await rm(join(this.#settings.recordingsDir, recording.file), { force: true });
    if (recording.rule_id !== null && recording.stop > Date.now()) {
      // Remembered, so that the series rule does not schedule it again.
      this.#db.prepare("UPDATE recordings SET status = 'cancelled', file = NULL, size = 0 WHERE id = ?").run(id);
    } else {
      this.#db.prepare('DELETE FROM recordings WHERE id = ?').run(id);
    }
  }

  setKeep(id: number, keep: boolean): void {
    this.#db.prepare('UPDATE recordings SET keep = ? WHERE id = ?').run(keep ? 1 : 0, id);
  }

  /** When a recording will be deleted automatically, or null if it won't be. */
  expires(recording: Recording): number | null {
    const days = this.#settings.deleteAfterDays ?? 0;
    if (!days || recording.keep || !['done', 'partial', 'failed'].includes(recording.status)) return null;
    return recording.stop + days * 24 * 60 * MINUTE;
  }

  async deleteExpired(): Promise<void> {
    const now = Date.now();
    for (const recording of this.recordings()) {
      const expires = this.expires(recording);
      if (expires === null || expires > now) continue;
      try {
        await this.remove(recording.id);
        console.log(`Recording ${recording.id} deleted, it was too old: ${recording.title}`);
      } catch (error) {
        console.error(`Recording ${recording.id} could not be deleted: ${(error as Error).message}`);
      }
    }
    this.#db.prepare("DELETE FROM recordings WHERE status = 'cancelled' AND stop < ?").run(now);
  }

  addRule(title: string, channelId: string): void {
    if (!this.#channels.get(channelId)) throw new UserError('Unknown channel');
    this.#db.prepare('INSERT INTO rules (title, channel_id) VALUES (?, ?) ON CONFLICT DO NOTHING').run(title, channelId);
    this.applyRules();
  }

  /** Removes a rule and the recordings it planned; finished ones stay. */
  removeRule(id: number): void {
    this.#db.prepare("DELETE FROM recordings WHERE rule_id = ? AND status IN ('scheduled', 'cancelled')").run(id);
    this.#db.prepare('UPDATE recordings SET rule_id = NULL WHERE rule_id = ?').run(id);
    this.#db.prepare('DELETE FROM rules WHERE id = ?').run(id);
  }

  /** Call after the guide or the channel list has changed. */
  guideChanged(): void {
    this.#followMovedProgrammes();
    this.applyRules();
  }

  applyRules(): void {
    const now = Date.now();
    const rules = this.rules();
    if (!rules.length) return;
    for (const programme of this.#guide.between(now, now + 21 * 24 * 60 * MINUTE)) {
      const rule = rules.find((r) =>
        r.channel_id === programme.channelId && r.title.toLowerCase() === programme.title.toLowerCase());
      if (rule) this.#insert(programme, rule.id);
    }
    this.tick();
  }

  #followMovedProgrammes(): void {
    const planned = this.#db.prepare("SELECT * FROM recordings WHERE status = 'scheduled' AND rec_from > ?")
      .all(Date.now()) as unknown as Recording[];
    const { paddingBeforeMinutes, paddingAfterMinutes } = this.#settings;
    for (const r of planned) {
      const candidates = this.#guide.between(r.start - 180 * MINUTE, r.stop + 180 * MINUTE)
        .filter((p) => p.channelId === r.channel_id && p.title === r.title && p.subtitle === r.subtitle)
        .sort((a, b) => Math.abs(a.start - r.start) - Math.abs(b.start - r.start));
      const now = candidates[0];
      if (!now || (now.start === r.start && now.stop === r.stop)) continue;
      // OR IGNORE: the new slot may already have a recording of its own.
      this.#db.prepare('UPDATE OR IGNORE recordings SET start = ?, stop = ?, rec_from = ?, rec_to = ? WHERE id = ?')
        .run(now.start, now.stop, now.start - paddingBeforeMinutes * MINUTE, now.stop + paddingAfterMinutes * MINUTE, r.id);
      console.log(`Recording ${r.id} moved with the guide: ${r.title}`);
    }
  }
}
