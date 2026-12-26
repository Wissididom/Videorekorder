/** Sends a test message to the configured "notifyUrl". */
import { loadSettings } from '../src/config.ts';
import { notify } from '../src/notifier.ts';

try {
  const { notifyUrl, notifyToken } = loadSettings();
  if (!notifyUrl) throw new Error('No "notifyUrl" is set, see "Notifications" in the README');
  await notify(notifyUrl, { title: 'Videorekorder', text: 'Notifications work. You will be told when a recording fails.' }, notifyToken);
  console.log('Sent. It should arrive within seconds.');
} catch (error) {
  console.error(`Not sent: ${(error as Error).message}`);
  process.exitCode = 1;
}
