# Videorekorder

A self-hosted personal TV recorder in the spirit of youtv.de: browse the programme guide, click a show, watch or
download it later. Prototype.

Depending on your use case, [Tvheadend](https://tvheadend.org) may be the better choice: it is far more mature, and made
for TV tuners, private channels and clients like Kodi. This project aims to be simpler, with the public German web
streams ready to use and recording from the beginning after a programme has started.

## Start

Needs Node.js 24 or newer and `ffmpeg`. There is nothing to install or build.

```sh
npm start          # http://127.0.0.1:8080
npm run check      # does every sender deliver video? (or: npm run check -- zdf arte)
npm test
```

## Features

- Guide for 18 public German channels, with search
- Record single programmes, every episode of a series, or a time span
- Record programmes **from the beginning after they have started**, as far back as the broadcaster's stream allows
- Recordings survive stream drop-outs and server restarts, and follow schedule changes in the guide
- Old recordings are deleted automatically, unless marked “Keep”
- Optional login, for use from other devices
- Watch in the browser or download, in original quality (nothing is re-encoded)

## Adding a sender

Add one line to `config/channels.json`. The running server picks it up within seconds.

```json
{ "id": "mychannel", "name": "My Channel", "source": { "type": "hls", "url": "https://example.org/live.m3u8" } }
```

| Field | Meaning |
|---|---|
| `id` | Unique, never change it later |
| `source.type` | `hls` for `.m3u8` streams, `stream` for any other live input ffmpeg reads (`http`, `rtsp`, `udp`, `rtp`) |
| `epgId` | Optional: channel id in the XMLTV guide. Without it, the guide is matched by `name` |
| `rewindMinutes` | Optional: how far back the stream reaches; `npm run check` measures it |

### Many at once, and private channels

RTL, ProSieben and the like have no free official web stream, but a tuner you own can supply them if they are
unencrypted. Tvheadend, HDHomeRun and FRITZ!Box Cable all offer an M3U playlist, which can be imported whole:

```json
"playlists": [{ "url": "http://tvheadend.local:9981/playlist", "include": ["RTL", "VOX"] }]
```

`url` may also be a file. Without `include`, everything is imported. DRM-protected streams are not supported.

Tuners often deliver MPEG-2 video or MP2/AC-3 sound, which browsers can't play. Such recordings are saved as MKV, to
download and watch in a player like VLC. This path has only been tested against a simulated tuner.

### A new kind of source

Add a file to `src/sources/` with a default export implementing `SourceType` (see `types.ts`; `stream.ts` is a short
example). It is found automatically, and its `type` can be used in `channels.json` after a restart.

## Using it from other devices

1. `npm run set-password` (add `-- --remove` to remove it again). This also logs out all devices.
2. Set `"host": "0.0.0.0"` in `config/settings.json` and restart. Without a password the server refuses to start this way.

The connection is not encrypted. That is acceptable in a home network, but don't forward the port to the internet:
use a VPN, or a reverse proxy with HTTPS that sets `X-Forwarded-Proto`. Five wrong passwords lock an address out for a
minute; behind a proxy, all visitors share one address.

## Settings

`config/settings.json`: port, folders, maximum picture height, minutes recorded before and after a programme,
the XMLTV guide URLs, and `deleteAfterDays`: how long after broadcast a recording is deleted, 0 for never. Changes need a
restart. Several guides can be listed.

## Limits

- Broadcasters black out some films and sports in their livestreams ("Aus rechtlichen Gründen …"). The recording then
  contains that notice. Only a tuner helps.
- Some streams only work from within Germany.
- The guide comes from epgshare01.online, a third party that covers about three days ahead.
- Expect roughly 1.5 to 2.5 GB per hour.
- Meant for private use on your own machine. Offering it to others as a service is a different legal matter.

## Layout

```
config/            senders and settings
src/sources/       ways to receive video (one file each)
src/recorder.ts    ffmpeg handling: capture, resume, join
src/scheduler.ts   what is recorded when, series rules
src/guide.ts       programme guide storage and matching; xmltv.ts parses it
src/auth.ts        password and sessions
src/server.ts      HTTP API; public/ is the web interface
```
