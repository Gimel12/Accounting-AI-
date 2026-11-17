// Extracts positioned text lines from a PDF using pdf.js (no OCR).
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';

/**
 * @param {Uint8Array} bytes
 * @returns {Promise<Array<{page:number, lines:Array<{y:number, x:number, text:string, items:Array<{x:number,text:string}>}>}>>}
 */
export async function extractPdfLines(bytes) {
  const doc = await getDocument({
    data: new Uint8Array(bytes),
    useSystemFonts: true,
    isEvalSupported: false,
    verbosity: 0,
  }).promise;
  const pages = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const content = await page.getTextContent();
    const rows = [];
    for (const it of content.items) {
      const text = it.str;
      if (!text || !text.trim()) continue;
      const [a, b, , , x, y] = it.transform;
      // Skip rotated text (margin barcodes / vertical print marks).
      if (Math.abs(b) > 0.01 && Math.abs(a) < 0.01) continue;
      rows.push({ x, y, text });
    }
    // Group into lines by y (tolerance 2pt), top of page first.
    rows.sort((r1, r2) => r2.y - r1.y || r1.x - r2.x);
    const lines = [];
    for (const r of rows) {
      const last = lines[lines.length - 1];
      if (last && Math.abs(last.y - r.y) <= 2) last.items.push(r);
      else lines.push({ y: r.y, items: [r] });
    }
    for (const ln of lines) {
      ln.items.sort((i1, i2) => i1.x - i2.x);
      ln.x = ln.items[0].x;
      ln.text = ln.items.map((i) => i.text.trim()).filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
    }
    pages.push({ page: p, lines: lines.filter((l) => l.text) });
  }
  await doc.destroy();
  return pages;
}
