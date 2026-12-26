/**
 * Any continuous live input ffmpeg can read: DVB via Tvheadend or HDHomeRun (http://…),
 * FRITZ!Box Cable (rtsp://…), multicast (udp://…). Cannot be rewound.
 */
import type { SourceType } from './types.ts';

const stream: SourceType = {
  type: 'stream',

  validate(source) {
    if (typeof source.url !== 'string' || !/^(https?|rtsp|udp|rtp):\/\//.test(source.url)) {
      throw new Error('needs a "url" starting with http(s)://, rtsp://, udp:// or rtp://');
    }
    const args = source.inputArgs ?? [];
    if (!Array.isArray(args) || args.some((a) => typeof a !== 'string')) {
      throw new Error('"inputArgs" must be a list of strings');
    }
  },

  async open(source) {
    const url = source.url as string;
    return {
      startsAt: Date.now(),
      inputArgs: [
        ...(url.startsWith('rtsp:') ? ['-timeout', '20000000'] : url.startsWith('http') ? ['-rw_timeout', '20000000'] : []),
        ...((source.inputArgs as string[] | undefined) ?? []),
        '-i', url,
      ],
    };
  },
};

export default stream;
