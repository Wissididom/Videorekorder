import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { extname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Auth } from './auth.ts';
import { ROOT, type ChannelList, type Settings } from './config.ts';
import type { Guide } from './guide.ts';
import { fetchImage } from './image.ts';
import { preview, PreviewError } from './preview.ts';
import { type Scheduler, UserError } from './scheduler.ts';

const STATIC: Record<string, [file: string, type: string]> = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};

/** Makes the browser itself refuse to load anything from other servers. */
const CONTENT_POLICY = "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  let body = '';
  for await (const chunk of request) {
    body += chunk;
    if (body.length > 10_000) throw new UserError('Request too large');
  }
  try {
    return JSON.parse(body) as Record<string, unknown>;
  } catch {
    throw new UserError('Invalid JSON');
  }
}

async function sendVideo(request: IncomingMessage, response: ServerResponse, path: string, name: string, download: boolean) {
  const { size } = await stat(path);
  const headers: Record<string, string | number> = {
    'Content-Type': extname(path) === '.mp4' ? 'video/mp4' : 'video/x-matroska',
    'Accept-Ranges': 'bytes',
    'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(name)}`,
  };
  let start = 0;
  let end = size - 1;
  const range = request.headers.range?.match(/^bytes=(\d*)-(\d*)$/);
  if (range && (range[1] || range[2])) {
    if (range[1]) {
      start = Number(range[1]);
      if (range[2]) end = Math.min(end, Number(range[2]));
    } else {
      start = Math.max(0, size - Number(range[2]));
    }
    if (start > end) {
      response.writeHead(416, { 'Content-Range': `bytes */${size}` }).end();
      return;
    }
    headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  }
  response.writeHead(range ? 206 : 200, { ...headers, 'Content-Length': end - start + 1 });
  // Players abort requests all the time while seeking.
  await pipeline(createReadStream(path, { start, end }), response).catch(() => {});
}

export function createApp(channels: ChannelList, guide: Guide, scheduler: Scheduler, settings: Settings, auth: Auth): Server {
  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', 'http://localhost');
    const method = request.method ?? 'GET';
    const json = (data: unknown, status = 200) => {
      response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(data));
    };

    // Other websites must not be able to control the recorder through the user's browser.
    const { origin, host } = request.headers;
    if (method !== 'GET' && origin && (!URL.canParse(origin) || new URL(origin).host !== host)) {
      return json({ error: 'Cross-origin request refused' }, 403);
    }

    const page = STATIC[url.pathname];
    if (method === 'GET' && page) {
      const content = await readFile(join(ROOT, 'public', page[0]));
      response.writeHead(200, {
        'Content-Type': page[1], 'Cache-Control': 'no-cache', 'Content-Security-Policy': CONTENT_POLICY, 'Referrer-Policy': 'no-referrer',
      }).end(content);
      return;
    }

    // Everything above is the same for everyone; everything below needs a login.
    if (method === 'POST' && url.pathname === '/api/login') {
      const { password } = await readJson(request);
      const result = await auth.login(request, String(password ?? ''));
      if ('error' in result) return json({ error: result.error }, result.status);
      response.setHeader('Set-Cookie', result.cookie);
      return json({});
    }
    if (!auth.isAllowed(request)) return json({ error: 'Please log in' }, 401);

    const live = url.pathname.match(/^\/api\/channels\/([^/]+)\/live$/)?.[1];
    if (method === 'GET' && live) {
      const channel = channels.all.find((c) => encodeURIComponent(c.id) === live);
      if (!channel) return json({ error: 'Unknown channel' }, 404);
      try {
        return await preview(channel, channels.sourceType(channel), settings.maxHeight, response);
      } catch (error) {
        if (!(error instanceof PreviewError) || response.headersSent) throw error;
        return json({ error: error.message }, 503);
      }
    }

    const [, imageChannel, imageStart] = url.pathname.match(/^\/api\/channels\/([^/]+)\/programmes\/(\d+)\/image$/) ?? [];
    if (method === 'GET' && imageChannel) {
      // The address comes from the guide, never from the request, so this can't be used to fetch anything else.
      const channel = channels.all.find((c) => encodeURIComponent(c.id) === imageChannel);
      const address = channel && guide.find(channel.id, Number(imageStart))?.image;
      const image = address ? await fetchImage(address) : null;
      if (!image) return json({ error: 'No picture' }, 404);
      response.writeHead(200, {
        'Content-Type': image.type, 'Content-Length': image.data.length,
        'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff',
      }).end(image.data);
      return;
    }

    const [, resource, id, action] = url.pathname.match(/^\/api\/(\w+)(?:\/(\d+))?(?:\/(\w+))?$/) ?? [];
    switch (`${method} ${resource}${id ? '/:id' : ''}${action ? `/${action}` : ''}`) {
      case 'GET channels': {
        const matched = guide.epgIds();
        return json({
          guideUpdated: guide.lastRefresh,
          hasLogin: auth.hasPassword,
          askForPictures: settings.pictures === 'ask',
          channels: channels.all.map((c) => ({
            id: c.id, name: c.name, rewindMinutes: c.rewindMinutes ?? 0, hasGuide: matched.has(c.id),
          })),
        });
      }
      case 'GET guide': {
        const from = Number(url.searchParams.get('from'));
        const to = Number(url.searchParams.get('to'));
        if (!(from > 0 && to > from && to - from <= 48 * 3_600_000)) throw new UserError('Invalid time range');
        return json(guide.between(from, to));
      }
      case 'GET search': {
        const text = url.searchParams.get('q')?.trim() ?? '';
        return json(text.length < 2 ? [] : guide.search(text));
      }
      case 'GET recordings':
        return json(scheduler.recordings().map((r) => ({ ...r, expires: scheduler.expires(r) })));
      case 'POST recordings': {
        // With a stop time it is a manual recording, otherwise a programme from the guide.
        const { channelId, start, stop, title } = await readJson(request);
        return json(stop === undefined
          ? scheduler.add(String(channelId), Number(start))
          : scheduler.addManual(String(channelId), Number(start), Number(stop), String(title ?? '')), 201);
      }
      case 'POST recordings/:id/stop':
        scheduler.stop(Number(id));
        return json({});
      case 'POST recordings/:id/keep': {
        const { keep } = await readJson(request);
        scheduler.setKeep(Number(id), keep === true);
        return json({});
      }
      case 'POST logout':
        response.setHeader('Set-Cookie', auth.logout(request));
        return json({});
      case 'DELETE recordings/:id':
        await scheduler.remove(Number(id));
        return json({});
      case 'GET recordings/:id/video': {
        const recording = scheduler.get(Number(id));
        if (!recording?.file) return json({ error: 'No video' }, 404);
        return sendVideo(request, response, join(settings.recordingsDir, recording.file), recording.file, url.searchParams.has('download'));
      }
      case 'GET rules':
        return json(scheduler.rules());
      case 'POST rules': {
        const { title, channelId } = await readJson(request);
        if (typeof title !== 'string' || !title.trim()) throw new UserError('A title is required');
        scheduler.addRule(title.trim(), String(channelId));
        return json({}, 201);
      }
      case 'DELETE rules/:id':
        scheduler.removeRule(Number(id));
        return json({});
      default:
        return json({ error: 'Not found' }, 404);
    }
  }

  return createServer((request, response) => {
    handle(request, response).catch((error: Error) => {
      const expected = error instanceof UserError;
      if (!expected) console.error(`${request.method} ${request.url}:`, error);
      if (response.headersSent) return response.destroy();
      response.writeHead(expected ? 400 : 500, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ error: expected ? error.message : 'Internal error, see the server log' }));
    });
  });
}
