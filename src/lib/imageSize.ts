import { readFileSync } from 'node:fs';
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
