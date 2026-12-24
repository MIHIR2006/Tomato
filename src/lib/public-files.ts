import type { FastifyInstance } from 'fastify';
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { brotliCompress, constants, gzip } from 'node:zlib';

const TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8',
  svg: 'image/svg+xml',
  woff2: 'font/woff2',
};

type Packed = { changed: number; etag: string; plain: Buffer; br?: Buffer; gzip?: Buffer };

const toBrotli = promisify(brotliCompress);
const toGzip = promisify(gzip);

async function pack(path: string, changed: number, compress: boolean): Promise<Packed> {
  const plain = await readFile(path);
  const etag = `W/"${createHash('sha256').update(plain).digest('base64url').slice(0, 22)}"`;
  if (!compress) return { changed, etag, plain };
  const [br, gz] = await Promise.all([
    toBrotli(plain, { params: { [constants.BROTLI_PARAM_QUALITY]: 10, [constants.BROTLI_PARAM_SIZE_HINT]: plain.length } }),
    toGzip(plain, { level: 9 }),
  ]);
  return { changed, etag, plain, br, gzip: gz };
}

function accepts(header: string | undefined, encoding: string): boolean {
  return (header ?? '').split(',').some((part) => {
    const [name, ...params] = part.trim().toLowerCase().split(/\s*;\s*/);
    return name === encoding && !params.some((p) => /^q=0(\.0*)?$/.test(p));
  });
}

/**
 * Serves one file from public/. It is read and compressed once, again only when it
 * changes, and a browser that already has it gets a 304. The path is fixed here:
 * nothing from a request is ever used to open a file.
 */
export function servePublic(app: FastifyInstance, url: string, file: string, headers: Record<string, string> = {}): void {
  const path = fileURLToPath(new URL(`../../public/${file}`, import.meta.url));
  const extension = file.split('.').at(-1)!;
  let packed: Promise<Packed> | null = null;

  async function current(): Promise<Packed> {
    const changed = (await stat(path)).mtimeMs;
    if (!packed || (await packed).changed !== changed) {
      packed = pack(path, changed, extension !== 'woff2');
      packed.catch(() => { packed = null; });
    }
    return packed;
  }
  app.addHook('onReady', async () => void (await current())); // so that the first visitor does not wait for it

  app.get(url, { schema: { hide: true } }, async (req, reply) => {
    const { etag, plain, br, gzip: gz } = await current();
    reply.headers({ 'content-type': TYPES[extension]!, 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff', etag, vary: 'accept-encoding', ...headers });
    if (req.headers['if-none-match']?.split(/\s*,\s*/).includes(etag)) return reply.status(304).send();
    const encoding = req.headers['accept-encoding'];
    if (br && accepts(encoding, 'br')) return reply.header('content-encoding', 'br').send(br);
    if (gz && accepts(encoding, 'gzip')) return reply.header('content-encoding', 'gzip').send(gz);
    return reply.send(plain);
  });
}

const FONTS = ['khand-latin-500', 'khand-latin-600', 'mukta-latin-400', 'mukta-latin-500', 'mukta-latin-600'];

/** Used by the API docs as well as the demo pages. */
export function serveFonts(app: FastifyInstance): void {
  servePublic(app, '/fonts.css', 'fonts.css');
  for (const name of FONTS.flatMap((f) => [f, f.replace('latin', 'latin-ext')])) {
    servePublic(app, `/fonts/${name}.woff2`, `fonts/${name}.woff2`, { 'cache-control': 'public, max-age=31536000, immutable' });
  }
}
