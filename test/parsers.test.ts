import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseM3u } from '../src/m3u.ts';
import { fileName } from '../src/recorder.ts';
import { parseMaster, parseMedia, pickVariant, segmentIndexAt } from '../src/sources/hls.ts';
import { parseTime, parseXmltv } from '../src/xmltv.ts';

test('M3U: CRLF, quoted commas, include filter and type detection', () => {
  const text = [
    '#EXTM3U', '#EXTINF:-1 tvg-id="rtl.de" group-title="A,B",RTL Köln', '#EXTVLCOPT:x=y', 'rtsp://192.0.2.1/?freq=1',
    '#EXTINF:-1,Other', 'https://example.org/live.m3u8',
  ].join('\r\n');
  assert.deepEqual(parseM3u(text, { url: '' }), [
    { id: 'rtl-koln', name: 'RTL Köln', epgId: 'rtl.de', source: { type: 'stream', url: 'rtsp://192.0.2.1/?freq=1' } },
    { id: 'other', name: 'Other', source: { type: 'hls', url: 'https://example.org/live.m3u8' } },
  ]);
  assert.deepEqual(parseM3u(text, { url: '', include: ['Other'] }).map((c) => c.id), ['other']);
});

test('HLS master: best variant within the limit, primary before backup', () => {
  const { variants, audios } = parseMaster(`#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="x, y",DEFAULT=YES,URI="audio.m3u8"
#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=9,RESOLUTION=1920x1080,URI="iframe.m3u8"
#EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=1,BANDWIDTH=100,RESOLUTION=640x360,AUDIO="a"
low.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=300,RESOLUTION=1280x720,AUDIO="a"
/abs/mid.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=300,RESOLUTION=1280x720,AUDIO="a"
backup.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=900,RESOLUTION=1920x1080,AUDIO="a"
high.m3u8`, 'https://example.org/tv/master.m3u8');
  assert.equal(variants.length, 4);
  assert.equal(variants[0]!.bandwidth, 100);
  assert.equal(pickVariant(variants, 720).url, 'https://example.org/abs/mid.m3u8');
  assert.equal(pickVariant(variants, 1080).url, 'https://example.org/tv/high.m3u8');
  assert.equal(pickVariant(variants, 100).url, 'https://example.org/tv/low.m3u8');
  assert.deepEqual(audios, [{ url: 'https://example.org/tv/audio.m3u8', group: 'a', isDefault: true }]);
});

test('HLS media: broadcast times with, partly with and without timestamps', () => {
  const at = Date.UTC(2026, 0, 1);
  const segment = '#EXTINF:4.0,\nx.ts\n';
  const stamp = '#EXT-X-PROGRAM-DATE-TIME:2026-01-01T01:00:00.000+01:00\n';
  assert.deepEqual(parseMedia(segment + stamp + segment + segment, 0).map((s) => s.start - at), [-4000, 0, 4000]);
  assert.deepEqual(parseMedia(segment + segment, at).map((s) => s.start - at), [-8000, -4000]);
  assert.throws(() => parseMedia('#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://x"\n' + segment, at), /DRM/);
});

test('HLS rewind position is clamped to the available window', () => {
  const segments = Array.from({ length: 10 }, (_, i) => ({ start: i * 4000, duration: 4000 }));
  assert.equal(segmentIndexAt(segments, -99), 0);
  assert.equal(segmentIndexAt(segments, 9000), 2);
  assert.equal(segmentIndexAt(segments, 1e9), 7);
});

test('XMLTV: times, entities, missing fields', () => {
  assert.equal(parseTime('20261226201500 +0100'), Date.UTC(2026, 11, 26, 19, 15));
  assert.equal(parseTime('202612262015'), Date.UTC(2026, 11, 26, 20, 15));
  const { channels, programmes } = parseXmltv(`<tv><channel id="A&amp;B"><display-name lang="de">A &amp; B</display-name></channel>
    <programme start="20260101000000 +0000" stop="20260101010000 +0000" channel="A&amp;B">
      <title lang="de">Käse &#38; Brot &lt;3</title><desc>one\\ntwo</desc><icon src="javascript:x" /></programme>
    <programme start="20260101000000 +0000" stop="broken" channel="A"><title>x</title></programme></tv>`);
  assert.deepEqual(channels, [{ id: 'A&B', name: 'A & B' }]);
  assert.equal(programmes.length, 1);
  assert.equal(programmes[0]!.title, 'Käse & Brot <3');
  assert.equal(programmes[0]!.description, 'one\ntwo');
  assert.equal(programmes[0]!.image, '');
});

test('file names contain nothing a file system would object to', () => {
  const name = fileName({ id: 7, channel_name: 'SWR/SR', title: '../a:b?', subtitle: 'ü'.repeat(300), start: 0 });
  assert.doesNotMatch(name, /[/\\:?]/);
  assert.ok(Buffer.byteLength(name) < 250);
});
