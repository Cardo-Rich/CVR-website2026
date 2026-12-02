// Table of contents for Journal articles. Gives every <h2> in the article
// body a stable id and returns the list the article sidebar renders.
// src/scripts/article-tools.js applies the same rules in the browser after
// CMS hydration replaces the body, so the two must stay in step.

export interface TocItem { id: string; text: string }

const stripTags = (s: string) =>
  s.replace(/<[^>]*>/g, '')
    .replace(/&amp;/g, '&').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"')
    .replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();

export const headingSlug = (text: string) =>
  text.toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64) || 'section';

export function withHeadingIds(html: string): { html: string; toc: TocItem[] } {
  const toc: TocItem[] = [];
  const seen = new Set<string>();
  const out = (html || '').replace(/<h2(\s[^>]*)?>([\s\S]*?)<\/h2>/gi, (whole, attrs = '', inner) => {
    const text = stripTags(inner);
    if (!text) return whole;
    const existing = /\sid=["']([^"']+)["']/i.exec(attrs);
    let id = existing ? existing[1] : headingSlug(text);
    if (!existing) {
      let n = 2; const base = id;
      while (seen.has(id)) id = `${base}-${n++}`;
    }
    seen.add(id);
    toc.push({ id, text });
    return existing ? whole : `<h2 id="${id}"${attrs}>${inner}</h2>`;
  });
  return { html: out, toc };
}
