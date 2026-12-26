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

- Guide for 17 public German channels, with search
- Watch any sender live, by clicking its name in the guide
- Record single programmes, every episode of a series, or a time span
- Record programmes **from the beginning after they have started**, as far back as the broadcaster's stream allows
- Recordings survive stream drop-outs and server restarts, and follow schedule changes in the guide
- Old recordings are deleted automatically, unless marked “Keep”
- Optional push notifications when a recording fails
- Optional login, for use from other devices
- Your browser only talks to your own server; programme pictures are fetched by the server too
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
2. Create `config/settings.local.json` with `{ "host": "0.0.0.0" }` and restart. Without a password the server refuses to start this way.

The connection is not encrypted. That is acceptable in a home network, but don't forward the port to the internet:
use a VPN, or a reverse proxy with HTTPS that sets `X-Forwarded-Proto`. Five wrong passwords lock an address out for a
minute; behind a proxy, all visitors share one address.

## Notifications

Get a push message when a recording failed or is incomplete, through the free service [ntfy](https://ntfy.sh):

1. Install the ntfy app and subscribe to a topic with a long random name. Whoever knows the name can read along, and the
   messages (programme, channel, time, reason) pass through ntfy's servers, unless you host your own.
2. Add the topic to `config/settings.local.json`, which git ignores: `{ "notifyUrl": "https://ntfy.sh/<topic>" }`
3. `npm run test-notification`, then restart the server.

If ntfy requires a login for your topic or stops accepting anonymous messages, add an access token from your ntfy account
as `"notifyToken": "tk_..."`.

Without internet, messages are sent once it is back: attempts are repeated at growing intervals of up to an hour, for three
days. If the recorder is switched off, you only hear about missed
recordings once it runs again.

## Running it on a Raspberry Pi

An always-on device can record at night. Needs a Pi with at least 1 GB of memory (3, 4 or 5) and the **64-bit** Raspberry
Pi OS. Not yet tested on a real Pi. The same steps work on other Debian or Ubuntu machines.

1. Install Node.js and ffmpeg. The Node.js version that comes with the system may be too old:

   ```sh
   curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
   sudo apt install -y nodejs ffmpeg git
   ```

2. Get the project and check that the senders work. As long as the repository is private, the Pi needs its own access:
   run `ssh-keygen -t ed25519` and add `~/.ssh/id_ed25519.pub` as a read-only deploy key in the GitHub repository settings.

   ```sh
   git clone git@github.com:Wissididom/Videorekorder.git ~/videorekorder
   cd ~/videorekorder
   npm run check
   ```

3. Attach a USB drive for the recordings, since they would soon fill and wear out an SD card. Mount it permanently
   through `/etc/fstab` (with `nofail`, so the Pi still boots without it), here at `/mnt/recordings`, and make it
   writable for your user.

4. Create `config/settings.local.json`. It overrides `settings.json` on this machine and is ignored by git:

   ```json
   { "host": "0.0.0.0", "recordingsDir": "/mnt/recordings" }
   ```

5. Set a password: `npm run set-password`

6. Install the service from [`deploy/videorekorder.service`](deploy/videorekorder.service). This fills in your user and
   folder. If you use a different drive or none, adjust or remove the `RequiresMountsFor` line first.

   ```sh
   sed "s|/home/pi/videorekorder|$PWD|; s|^User=pi|User=$USER|" deploy/videorekorder.service \
     | sudo tee /etc/systemd/system/videorekorder.service
   sudo systemctl enable systemd-time-wait-sync   # a Pi has no clock of its own, so wait for the right time
   sudo systemctl daemon-reload
   sudo systemctl enable --now videorekorder
   ```

Then open `http://<address of the Pi>:8080`.

| | |
|---|---|
| Status and log | `systemctl status videorekorder`, `journalctl -u videorekorder -f` |
| Update | `git pull && sudo systemctl restart videorekorder` |
| Move existing recordings here | With both servers stopped, copy the contents of `data/` and `recordings/` |

## Settings

`config/settings.json`, or `config/settings.local.json` for this machine only: port, folders, maximum picture height, minutes recorded before and after a programme,
the XMLTV guide URLs, and `deleteAfterDays`: how long after broadcast a recording is deleted, 0 for never. With
`"pictures": "ask"`, a programme's picture is only fetched from the guide's provider after a click on "Show picture", instead
of whenever its details are opened (`"auto"`). Changes need a restart. Several guides can be listed.

## Limits

- Broadcasters black out some films and sports in their livestreams ("Aus rechtlichen Gründen …"). The recording then
  contains that notice. Only a tuner helps.
- The live view runs about half a minute behind, so that it plays smoothly. It is a separate connection. With a tuner it may occupy a second one, and MPEG-2 channels can't be shown.
- Some streams only work from within Germany.
- The guide comes from epgshare01.online, a third party that covers about three days ahead.
- Expect roughly 1.5 to 2.5 GB per hour.
- Meant for private use on your own machine. Offering it to others as a service is a different legal matter.

## Layout

```
config/            senders and settings
deploy/            example systemd service
src/sources/       ways to receive video (one file each)
src/recorder.ts    ffmpeg handling: capture, resume, join
src/scheduler.ts   what is recorded when, series rules
src/guide.ts       programme guide storage and matching; xmltv.ts parses it
src/image.ts       programme pictures
src/preview.ts     live view
src/notifier.ts    push messages
src/auth.ts        password and sessions
src/server.ts      HTTP API; public/ is the web interface
```
