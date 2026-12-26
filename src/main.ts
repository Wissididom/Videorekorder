import { mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { Auth, isLoopback } from './auth.ts';
import { ChannelList, loadSettings } from './config.ts';
import { openDatabase } from './db.ts';
import { Guide } from './guide.ts';
import { Scheduler } from './scheduler.ts';
import { createApp } from './server.ts';
import { loadSourceTypes } from './sources/index.ts';

for (const tool of ['ffmpeg', 'ffprobe']) {
  if (spawnSync(tool, ['-version']).error) {
    console.error(`${tool} was not found. Please install ffmpeg.`);
    process.exit(1);
  }
}

const settings = loadSettings();
mkdirSync(settings.recordingsDir, { recursive: true });
const db = openDatabase(settings.dataDir);
const auth = new Auth(db, settings.host);
if (!auth.hasPassword && !isLoopback(settings.host)) {
  console.error(`"host" is ${settings.host}, so other devices could reach the recorder. Set a password first: npm run set-password`);
  process.exit(1);
}
const channels = new ChannelList(await loadSourceTypes());
await channels.load();
const guide = new Guide(db, () => channels.all);
const scheduler = new Scheduler(db, guide, channels, settings);

const app = createApp(channels, guide, scheduler, settings, auth);
app.on('error', (error) => {
  console.error(`Cannot listen on ${settings.host}:${settings.port}: ${error.message}`);
  process.exit(1);
});
app.listen(settings.port, settings.host, () => {
  console.log(`Videorekorder: http://${settings.host}:${settings.port} (${channels.all.length} channels)`);
  // Only once the port is ours: a second instance must not touch running recordings.
  scheduler.start();
  channels.watch(() => scheduler.guideChanged());
  void refreshGuide();
  setInterval(refreshGuide, 15 * 60_000);
});

async function refreshGuide(): Promise<void> {
  if (Date.now() - guide.lastRefresh < settings.epg.refreshHours * 3_600_000) return;
  await guide.refresh(settings.epg.xmltv);
  scheduler.guideChanged();
}

let stopping = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, async () => {
    if (stopping) return;
    stopping = true;
    console.log('Shutting down; running recordings continue at the next start');
    app.close();
    app.closeAllConnections(); // live views never end by themselves
    await scheduler.shutdown();
    process.exit(0);
  });
}
