// Share links that need no server: the design, deflated and base64url-encoded, rides in the URL hash.
// The part after # never leaves the browser, so nothing is stored or logged anywhere.

const MAX_LINK = 256 * 1024; // characters of hash we are willing to decode
const MAX_JSON = 512 * 1024; // same cap as the server's share endpoint (a tiny link can inflate to gigabytes)

const toBase64Url = (bytes: Uint8Array) => {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const fromBase64Url = (text: string) => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

/** Throws 'too large' when the link could not be opened again (export the design as a file instead). */
export async function packDesign(design: unknown): Promise<string> {
  const json = new TextEncoder().encode(JSON.stringify(design));
  if (json.byteLength > MAX_JSON) throw new Error('design too large for a link');
  const zipped = new Blob([json]).stream().pipeThrough(new CompressionStream('deflate-raw'));
  const link = toBase64Url(new Uint8Array(await new Response(zipped).arrayBuffer()));
  if (link.length > MAX_LINK) throw new Error('design too large for a link');
  return link;
}

/** The design inside a link made by packDesign. Still untrusted: run it through sanitizeDesign. */
export async function unpackDesign(text: string): Promise<unknown> {
  if (text.length > MAX_LINK) throw new Error('link too long');
  // fed 1 KB at a time, only when asked: a browser inflates a whole input chunk before we can stop it, and
  // 1 KB of deflate inflates to 1 MB at most
  const bytes = fromBase64Url(text);
  let at = 0;
  const source = new ReadableStream<BufferSource>({ pull: (c) => (at < bytes.length ? c.enqueue(bytes.subarray(at, (at += 1024))) : c.close()) }, { highWaterMark: 0 });
  const reader = source.pipeThrough(new DecompressionStream('deflate-raw')).getReader();
  const utf8 = new TextDecoder();
  let json = '';
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_JSON) {
      await reader.cancel();
      throw new Error('design too large');
    }
    json += utf8.decode(value, { stream: true });
  }
  return JSON.parse(json + utf8.decode());
}
