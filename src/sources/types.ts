/** One sender as written in config/channels.json (or imported from an M3U playlist). */
export interface Channel {
  id: string;
  name: string;
  /** Channel id in the XMLTV guide. If omitted, the guide is matched by name. */
  epgId?: string;
  /** How far back the source can be rewound, so a programme can be recorded after it started. */
  rewindMinutes?: number;
  source: SourceConfig;
}

export interface SourceConfig {
  type: string;
  [option: string]: unknown;
}

export interface OpenRequest {
  /** Broadcast time (ms) from which video is wanted. May lie in the past. */
  from: number;
  maxHeight: number;
  /** Private scratch directory of this recording. */
  workDir: string;
}

export interface OpenedSource {
  /** ffmpeg arguments up to and including `-i <input>`. */
  inputArgs: string[];
  /** Broadcast time (ms) at which the input actually begins. */
  startsAt: number;
}

/**
 * A way of receiving television. To support a new one, add a file to src/sources
 * whose default export implements this; it is picked up automatically by `type`.
 */
export interface SourceType {
  type: string;
  /** Throw with a readable message if the options in channels.json are wrong. */
  validate(source: SourceConfig): void;
  open(source: SourceConfig, request: OpenRequest): Promise<OpenedSource>;
}
