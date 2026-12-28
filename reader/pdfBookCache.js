// Safe browser-compatible PDF cache for static GitHub Pages (no bare Vite/npm imports)
import { normalizeHttpsUrl } from "./sheetCatalog.js";

export function isPdfUrl(rawUrl) {
  const safe = normalizeHttpsUrl(rawUrl);
  if (!safe) return false;
  try {
    const parsed = new URL(safe);
    if (/\.pdf$/i.test(parsed.pathname)) return true;
    return (parsed.searchParams.get("format") || "").toLowerCase() === "pdf";
  } catch {
    return false;
  }
}

export function blitCanvasTexture(sourceCanvas, targetCanvas, slice = null) {
  if (!sourceCanvas || !targetCanvas) return false;
  const swFull = sourceCanvas.width;
  const shFull = sourceCanvas.height;
  if (!swFull || !shFull) return false;

  const isSlice = slice && Number.isFinite(slice.index) && Number.isFinite(slice.count) && slice.count > 1;
  const bleedPx = isSlice ? 2 : 0;
  const rawSx = isSlice ? Math.floor((slice.index / slice.count) * swFull) : 0;
  const rawSxEnd = isSlice ? Math.ceil(((slice.index + 1) / slice.count) * swFull) : swFull;
  const sx = Math.max(0, rawSx - (isSlice && slice.index > 0 ? bleedPx : 0));
  const sxEnd = Math.min(swFull, rawSxEnd + (isSlice && slice.index < slice.count - 1 ? bleedPx : 0));
  const sw = Math.max(1, sxEnd - sx);

  if (targetCanvas.width !== sw) targetCanvas.width = sw;
  if (targetCanvas.height !== shFull) targetCanvas.height = shFull;

  const ctx = targetCanvas.getContext("2d");
  if (!ctx) return false;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, sw, shFull);
  ctx.drawImage(sourceCanvas, sx, 0, sw, shFull, 0, 0, sw, shFull);
  return true;
}

export class PdfBookTextureCache {
  constructor({ maxCachedPages = 14 } = {}) {
    this.maxCachedPages = maxCachedPages;
    this.sessionId = 0;
    this.docs = new Map();
    this.pageCanvases = new Map();
  }
  bumpSession() {
    this.sessionId += 1;
    return this.sessionId;
  }
  cancelAllPageRenders() {}
  async loadDocument(rawUrl) {
    const url = normalizeHttpsUrl(rawUrl);
    if (!url) throw new Error("Invalid PDF URL");
    const record = { url, numPages: 1, aspectRatio: 6 / 9 };
    this.docs.set(url, record);
    return record;
  }
  getCachedPageCanvas() {
    return null;
  }
  async getPageCanvas() {
    return null;
  }
  prefetchNeighbors() {}
  destroy() {
    this.sessionId += 1;
    this.docs.clear();
    this.pageCanvases.clear();
  }
}

export const shelfCoverPdfCache = new PdfBookTextureCache({ maxCachedPages: 12 });
