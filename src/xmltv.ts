/** Minimal reader for XMLTV programme guides. */
export interface GuideChannel { id: string; name: string }
export interface Programme {
  epgId: string;
  start: number;
  stop: number;
  title: string;
  subtitle: string;
  description: string;
  category: string;
  episode: string;
  image: string;
}

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

const decode = (text: string) =>
  text.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(\w+));/gi, (all, hex, dec, name) =>
    hex ? String.fromCodePoint(parseInt(hex, 16)) : dec ? String.fromCodePoint(Number(dec)) : (NAMED[name] ?? all));

const element = (xml: string, tag: string) =>
  decode(xml.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([^<]*)</${tag}>`))?.[1] ?? '').trim();

const attr = (xml: string, name: string) => decode(xml.match(new RegExp(`\\s${name}="([^"]*)"`))?.[1] ?? '');

/** "20261226201500 +0100" to milliseconds. */
export function parseTime(text: string): number {
  const m = text.match(/^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)?\s*(?:([+-])(\d\d)(\d\d))?/);
  if (!m) return NaN;
  const utc = Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +(m[6] ?? 0));
  const offset = m[7] ? (Number(m[8]) * 60 + Number(m[9])) * 60_000 * (m[7] === '-' ? -1 : 1) : 0;
  return utc - offset;
}

export function parseXmltv(xml: string): { channels: GuideChannel[]; programmes: Programme[] } {
  const channels: GuideChannel[] = [];
  for (const [, head, body] of xml.matchAll(/<channel(\s[^>]*)>([\s\S]*?)<\/channel>/g)) {
    channels.push({ id: attr(head!, 'id'), name: element(body!, 'display-name') });
  }
  const programmes: Programme[] = [];
  for (const [, head, body] of xml.matchAll(/<programme(\s[^>]*)>([\s\S]*?)<\/programme>/g)) {
    const start = parseTime(attr(head!, 'start'));
    const stop = parseTime(attr(head!, 'stop'));
    if (!(stop > start)) continue;
    const image = attr(body!.match(/<icon(\s[^>]*)>/)?.[1] ?? '', 'src');
    programmes.push({
      epgId: attr(head!, 'channel'),
      start,
      stop,
      title: element(body!, 'title') || 'Unknown',
      subtitle: element(body!, 'sub-title'),
      description: element(body!, 'desc').replaceAll('\\n', '\n'),
      category: element(body!, 'category'),
      episode: element(body!, 'episode-num'),
      image: /^https?:/.test(image) ? image : '',
    });
  }
  return { channels, programmes };
}
