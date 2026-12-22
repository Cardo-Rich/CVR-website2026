import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Pixel size of a site image under public/, read from the file header at
 * build time (JPEG or PNG). Returns null for external URLs, other formats or
 * a missing file, so callers can leave width/height out rather than guess.
 */
export function publicImageSize(src: string): { width: number; height: number } | null {
  if (!src.startsWith('/') || src.startsWith('//')) return null;
  let buf: Buffer;
  try {
    buf = readFileSync(join(process.cwd(), 'public', decodeURIComponent(src.split(/[?#]/)[0])));
  } catch {
    return null;
  }
  // PNG: IHDR width/height at bytes 16-23.
  if (buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  // JPEG: walk the segments to the first start-of-frame marker.
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const marker = buf[i + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
      const len = buf.readUInt16BE(i + 2);
      const isSOF = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isSOF) return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
      i += 2 + len;
    }
  }
  return null;
}

/**
 * A smaller copy of a public/ photo for card-sized slots: `photo-1600.jpg`
 * becomes `photo-800.jpg` when that file exists. Returns null when there is
 * no such file (CMS-edited or external images), so callers keep the original.
 */
export function publicImageVariant(src: string, width: number): string | null {
  if (!src || !src.startsWith('/') || src.startsWith('//')) return null;
  const clean = src.split(/[?#]/)[0];
  const m = clean.match(/^(.*?)(?:-\d{3,4})?\.(jpe?g|png|webp)$/i);
  if (!m) return null;
  const candidate = `${m[1]}-${width}.${m[2]}`;
  if (candidate === clean) return null;
  return existsSync(join(process.cwd(), 'public', decodeURIComponent(candidate))) ? candidate : null;
}

/**
 * src/srcset/sizes for a card-sized slot: the 800px copy of a public/ photo
 * as src, with the full photo offered in srcset for wide, high-density
 * screens. Falls back to the original alone when there is no 800px copy or
 * the photo is already 800px wide or less.
 */
export function cardImageAttrs(src: string, sizes: string): { src: string; srcset?: string; sizes?: string } {
  const small = publicImageVariant(src, 800);
  const full = publicImageSize(src);
  if (!small || !full || full.width <= 800) return { src };
  return { src: small, srcset: `${small} 800w, ${src} ${full.width}w`, sizes };
}
