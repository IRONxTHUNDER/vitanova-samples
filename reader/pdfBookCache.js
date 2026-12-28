import { normalizeHttpsUrl } from "./sheetCatalog.js";

const PDFJS_ESM_URL = "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.min.mjs";
const PDFJS_WORKER_URL = "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.worker.min.mjs";

let pdfjsPromise = null;

async function getPdfJs() {
  if (typeof window === "undefined") return null;
  if (window.__vitanovaPdfJs) return window.__vitanovaPdfJs;
  if (!pdfjsPromise) {
    pdfjsPromise = import(PDFJS_ESM_URL)
      .then((lib) => {
        if (lib?.GlobalWorkerOptions) {
          lib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_URL;
        }
        window.__vitanovaPdfJs = lib;
        return lib;
      })
      .catch(() => null);
  }
  return pdfjsPromise;
}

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
    this.docPromises = new Map();
    this.pageCanvases = new Map();
    this.inFlight = new Map();
  }

  getSafeDpr() {
    const rawDpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
    return Math.min(rawDpr, 1.5);
  }

  getBucketWidth(requestedWidth) {
    const w = Math.max(220, Math.min(820, Number.isFinite(requestedWidth) ? requestedWidth : 460));
    return Math.ceil(w / 64) * 64;
  }

  getKey(url, pageNum, bucket, dpr) {
    return `${url}#p${pageNum}@${bucket}x${dpr.toFixed(2)}`;
  }

  bumpSession() {
    this.sessionId += 1;
    this.inFlight.clear();
    return this.sessionId;
  }

  cancelAllPageRenders() {
    this.inFlight.clear();
  }

  touch(key, canvas) {
    if (this.pageCanvases.has(key)) this.pageCanvases.delete(key);
    this.pageCanvases.set(key, canvas);
    while (this.pageCanvases.size > this.maxCachedPages) {
      const oldest = this.pageCanvases.keys().next().value;
      if (!oldest) break;
      const c = this.pageCanvases.get(oldest);
      this.pageCanvases.delete(oldest);
      if (c) {
        c.width = 0;
        c.height = 0;
      }
    }
  }

  async loadDocument(rawUrl, expectedSessionId = this.sessionId) {
    const url = normalizeHttpsUrl(rawUrl);
    if (!url) throw new Error("Invalid PDF URL");
    if (this.docs.has(url)) return this.docs.get(url);
    if (this.docPromises.has(url)) return this.docPromises.get(url);

    const promise = (async () => {
      try {
        const pdfjs = await getPdfJs();
        if (!pdfjs) throw new Error("PDF engine unavailable");
        const task = pdfjs.getDocument({ url, withCredentials: false, isEvalSupported: false });
        const doc = await task.promise;
        if (expectedSessionId !== this.sessionId) {
          try { doc.destroy(); } catch {}
          throw new Error("PDF load cancelled");
        }
        const firstPage = await doc.getPage(1);
        const vp = firstPage.getViewport({ scale: 1 });
        const record = {
          url,
          doc,
          task,
          numPages: doc.numPages,
          aspectRatio: vp.width > 0 && vp.height > 0 ? vp.width / vp.height : 6 / 9
        };
        this.docs.set(url, record);
        return record;
      } finally {
        this.docPromises.delete(url);
      }
    })();

    this.docPromises.set(url, promise);
    return promise;
  }

  getCachedPageCanvas(rawUrl, pageNum, targetWidth) {
    const url = normalizeHttpsUrl(rawUrl);
    if (!url || !pageNum) return null;
    const key = this.getKey(url, pageNum, this.getBucketWidth(targetWidth), this.getSafeDpr());
    const found = this.pageCanvases.get(key);
    if (found) {
      this.touch(key, found);
      return found;
    }
    return null;
  }

  async getPageCanvas(rawUrl, pageNum, targetWidth, expectedSessionId = this.sessionId) {
    const url = normalizeHttpsUrl(rawUrl);
    if (!url || pageNum < 1) return null;
    const record = await this.loadDocument(url, expectedSessionId);
    if (expectedSessionId !== this.sessionId || pageNum > record.numPages) return null;

    const dpr = this.getSafeDpr();
    const bucket = this.getBucketWidth(targetWidth);
    const key = this.getKey(url, pageNum, bucket, dpr);
    if (this.pageCanvases.has(key)) {
      const c = this.pageCanvases.get(key);
      this.touch(key, c);
      return c;
    }
    if (this.inFlight.has(key)) return this.inFlight.get(key);

    const p = (async () => {
      try {
        const page = await record.doc.getPage(pageNum);
        if (expectedSessionId !== this.sessionId) return null;
        const baseVp = page.getViewport({ scale: 1 });
        const vp = page.getViewport({ scale: (bucket * dpr) / Math.max(1, baseVp.width) });
        const offscreen = document.createElement("canvas");
        offscreen.width = Math.max(1, Math.ceil(vp.width));
        offscreen.height = Math.max(1, Math.ceil(vp.height));
        const ctx = offscreen.getContext("2d");
        if (!ctx) return null;
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, offscreen.width, offscreen.height);
        await page.render({ canvasContext: ctx, viewport: vp }).promise;
        if (expectedSessionId !== this.sessionId) return null;
        this.touch(key, offscreen);
        return offscreen;
      } finally {
        this.inFlight.delete(key);
      }
    })();

    this.inFlight.set(key, p);
    return p;
  }

  prefetchNeighbors(rawUrl, centerPage, targetWidth, expectedSessionId = this.sessionId) {
    const url = normalizeHttpsUrl(rawUrl);
    const record = this.docs.get(url);
    if (!record) return;
    for (const p of [centerPage, centerPage + 1, centerPage - 1]) {
      if (p >= 1 && p <= record.numPages) {
        this.getPageCanvas(url, p, targetWidth, expectedSessionId).catch(() => {});
      }
    }
  }

  destroy() {
    this.sessionId += 1;
    this.inFlight.clear();
    for (const r of this.docs.values()) {
      try { r.task?.destroy(); } catch {}
      try { r.doc?.destroy(); } catch {}
    }
    this.docs.clear();
    this.docPromises.clear();
    for (const c of this.pageCanvases.values()) {
      c.width = 0;
      c.height = 0;
    }
    this.pageCanvases.clear();
  }
}

export const shelfCoverPdfCache = new PdfBookTextureCache({ maxCachedPages: 12 });
