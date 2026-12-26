/** Fetches programme pictures on behalf of the browser, so that it never contacts their host itself. */

const MAX_BYTES = 5_000_000;
// No SVG: it can contain scripts, which would run as part of our own page.
const TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif']);

/** Returns null if there is no usable picture. */
export async function fetchImage(url: string): Promise<{ type: string; data: Buffer } | null> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    const type = response.headers.get('content-type')?.split(';')[0]!.trim().toLowerCase() ?? '';
    if (!response.ok || !response.body || !TYPES.has(type)) {
      await response.body?.cancel();
      return null;
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > MAX_BYTES) return null; // leaving the loop also ends the download
      chunks.push(chunk);
    }
    return { type, data: Buffer.concat(chunks) };
  } catch {
    return null; // a missing picture is not worth an error
  }
}
