/** Push messages through ntfy (https://ntfy.sh, or a server of your own). */
import type { Recording } from './db.ts';

export interface Message { title: string; text: string }

export function validateNotifyUrl(url: string): void {
  const parsed = URL.canParse(url) ? new URL(url) : undefined;
  if (!parsed || !/^https?:$/.test(parsed.protocol) || !/^\/([^/]+\/)*[\w-]+$/.test(parsed.pathname)) {
    throw new Error('settings: "notifyUrl" must be an ntfy topic address like https://ntfy.sh/my-secret-topic');
  }
}

/** Pause after the given number of failed attempts in a row: 1, 2, 4 … up to 60 minutes. */
export const retryDelay = (failures: number) => Math.min(60, 2 ** (failures - 1)) * 60_000;

export async function notify(topicUrl: string, message: Message, token?: string): Promise<void> {
  // Published as JSON to the server's root, because HTTP headers can't carry umlauts.
  const url = new URL(topicUrl);
  const slash = url.pathname.lastIndexOf('/');
  const topic = url.pathname.slice(slash + 1);
  url.pathname = url.pathname.slice(0, slash + 1);
  const response = await fetch(url, {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: JSON.stringify({ topic, title: message.title, message: message.text, tags: ['warning'] }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${url.host}`);
}

export function problemMessage(r: Recording): Message {
  const when = new Date(r.start).toLocaleString('de-DE', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  return {
    title: `Recording ${r.status === 'failed' ? 'failed' : 'incomplete'}: ${r.title}`,
    text: `${r.channel_name}, ${when}\n${r.error ?? 'Unknown reason'}`,
  };
}
