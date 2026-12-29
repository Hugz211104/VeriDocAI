import * as pdfjsLib from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl;

export interface ParsedPdfPage {
  page_number: number;
  text: string;
}

interface TextItemLike {
  str?: string;
  transform?: number[];
  hasEOL?: boolean;
}

/**
 * Extracts text per page from any PDF (including Chrome/Skia FlateDecode + ToUnicode CMap Vietnamese PDFs)
 * directly in the browser before uploading to the lightweight Edge Worker API.
 */
export async function extractPdfPages(file: File): Promise<ParsedPdfPage[]> {
  const data = new Uint8Array(await file.arrayBuffer());
  const loadingTask = pdfjsLib.getDocument({ data, useSystemFonts: true });
  const pdf = await loadingTask.promise;

  const pages: ParsedPdfPage[] = [];
  const total = Math.min(pdf.numPages, 300);

  for (let pageNum = 1; pageNum <= total; pageNum += 1) {
    const page = await pdf.getPage(pageNum);
    const content = await page.getTextContent();

    const lines: string[] = [];
    let currentLine = '';
    let lastY: number | null = null;

    for (const rawItem of content.items) {
      const item = rawItem as TextItemLike;
      const str = item.str ?? '';
      const y = Array.isArray(item.transform) ? item.transform[5] : null;

      if (y !== null && lastY !== null && Math.abs(y - lastY) > 4) {
        if (currentLine.trim()) lines.push(currentLine.trim());
        currentLine = str;
      } else {
        if (currentLine && str && !currentLine.endsWith(' ') && !str.startsWith(' ')) {
          currentLine += ' ';
        }
        currentLine += str;
      }

      if (item.hasEOL) {
        if (currentLine.trim()) lines.push(currentLine.trim());
        currentLine = '';
        lastY = null;
      } else if (y !== null) {
        lastY = y;
      }
    }

    if (currentLine.trim()) lines.push(currentLine.trim());
    const text = lines.join('\n').trim();
    pages.push({
      page_number: pageNum,
      text: text || `[Page ${pageNum}: no embedded text detected]`,
    });
  }

  return pages;
}
