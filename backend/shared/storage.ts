// Local-disk replacement for the two S3 buckets. PUBLIC_DIR is served by Caddy
// at https://decenza.coffee/ (thumbnails, screensaver JSON); TRANSLATIONS_DIR is
// private and read only through the API.
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'fs/promises';
import { dirname, join } from 'path';

const DATA_DIR = process.env.DATA_DIR || './data';
export const PUBLIC_DIR = process.env.PUBLIC_DIR || join(DATA_DIR, 'public');
export const TRANSLATIONS_DIR = join(DATA_DIR, 'translations');

/** Write via a temp file and rename, so a reader never sees a partial file. */
async function writeAtomic(path: string, body: string | Buffer): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, body);
  await rename(tmp, path);
}

export function thumbnailPath(id: string, size: 'full' | 'compact'): string {
  return join(PUBLIC_DIR, 'library', 'thumbnails', `${id}_${size}.png`);
}

export async function putThumbnail(id: string, size: 'full' | 'compact', png: Buffer): Promise<void> {
  await writeAtomic(thumbnailPath(id, size), png);
}

export async function deleteThumbnails(id: string): Promise<void> {
  await Promise.all([rm(thumbnailPath(id, 'full'), { force: true }), rm(thumbnailPath(id, 'compact'), { force: true })]);
}

export async function putPublicJson(relativePath: string, body: string): Promise<void> {
  await writeAtomic(join(PUBLIC_DIR, relativePath), body);
}

/** Callers validate `code` against LANG_CODE_RE, which excludes path separators. */
function translationPath(code: string): string {
  return join(TRANSLATIONS_DIR, `${code.toLowerCase()}.json`);
}

export async function getTranslation(code: string): Promise<string | null> {
  try {
    return await readFile(translationPath(code), 'utf-8');
  } catch (error: unknown) {
    if ((error as { code?: string }).code === 'ENOENT') return null;
    throw error;
  }
}

export async function putTranslation(code: string, body: string): Promise<void> {
  await writeAtomic(translationPath(code), body);
}

export async function listTranslationFiles(): Promise<string[]> {
  try {
    return (await readdir(TRANSLATIONS_DIR)).filter(name => name.endsWith('.json')).map(name => join(TRANSLATIONS_DIR, name));
  } catch (error: unknown) {
    if ((error as { code?: string }).code === 'ENOENT') return [];
    throw error;
  }
}
