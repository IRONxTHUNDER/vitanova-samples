// =========================================================
// PDF PAGE & COVER TEXTURE CACHE (pdfBookCache.js)
// Renders pdf.js pages once into offscreen HiDPI canvases
// with LRU eviction, safe DPR capping, and task cancellation.
// =========================================================

import * as pdfjsLib from "pdfjs-dist";
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { normalizeHttpsUrl } from "./sheetCatalog.js";

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

/**
 * Determine whether a URL points directly to a PDF file.
 * Does NOT rewrite URLs to Google Drive /preview or external viewers.
 */
export function isPdfUrl(rawUrl) {
  const safe = normalizeHttpsUrl(rawUrl);
  if (!safe) return false;
  try {
    const parsed = new URL(safe);
    if (/\.pdf$/i.test(parsed.pathname)) return true;
    const fmt = (parsed.searchParams.get("format") || "").toLowerCase();
    if (fmt === "pdf") return true;
    return false;
  } catch {
    return false;
  }
}

/**
 * Blit an offscreen rendered PDF canvas (or vertical slice of it)
 * directly onto a visible DOM canvas with zero JPG/data-URL conversion.
 */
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
    this.docs = new Map(); // url -> { doc, loadingTask, numPages, aspectRatio }
    this.docPromises = new Map(); // url -> Promise
    this.pageCanvases = new Map(); // cacheKey -> canvas (insertion order = LRU)
    this.inFlightPages = new Map(); // cacheKey -> { promise, renderTask }
  }

  getSafeDpr() {
    const rawDpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
    const isCompact = typeof window !== "undefined" ? window.innerWidth <= 1024 : false;
    return Math.min(rawDpr, isCompact ? 1.5 : 2);
  }

  getCacheBucketWidth(requestedWidth) {
    const safeW = Math.max(220, Math.min(900, Number.isFinite(requestedWidth) ? requestedWidth : 460));
    return Math.ceil(safeW / 64) * 64;
  }

  getPageKey(url, pageNum, bucketWidth, dpr) {
    return `${url}#p${pageNum}@${bucketWidth}x${dpr.toFixed(2)}`;
  }

  bumpSession() {
    this.sessionId += 1;
    this.cancelAllPageRenders();
    return this.sessionId;
  }

  cancelAllPageRenders() {
    for (const entry of this.inFlightPages.values()) {
      if (entry.renderTask) {
        try {
          entry.renderTask.cancel();
        } catch {
          // ignore cancellation errors
        }
      }
    }
    this.inFlightPages.clear();
  }

  evictIfNeeded() {
    while (this.pageCanvases.size > this.maxCachedPages) {
      const oldestKey = this.pageCanvases.keys().next().value;
      if (!oldestKey) break;
      const canvas = this.pageCanvases.get(oldestKey);
      this.pageCanvases.delete(oldestKey);
      if (canvas) {
        canvas.width = 0;
        canvas.height = 0;
      }
    }
  }

  touchKey(key, canvas) {
    if (this.pageCanvases.has(key)) {
      this.pageCanvases.delete(key);
    }
    this.pageCanvases.set(key, canvas);
    this.evictIfNeeded();
  }

  async loadDocument(rawUrl, expectedSessionId = this.sessionId) {
    const url = normalizeHttpsUrl(rawUrl);
    if (!url) throw new Error("Invalid PDF URL");

    if (this.docs.has(url)) {
      return this.docs.get(url);
    }
    if (this.docPromises.has(url)) {
      return this.docPromises.get(url);
    }

    const loadingTask = pdfjsLib.getDocument({
      url,
      withCredentials: false,
      isEvalSupported: false
    });

    const promise = (async () => {
      try {
        const doc = await loadingTask.promise;
        if (expectedSessionId !== this.sessionId) {
          try {
            doc.destroy();
          } catch {
            // ignore
          }
          throw new Error("PDF load cancelled");
        }

        const firstPage = await doc.getPage(1);
        const vp = firstPage.getViewport({ scale: 1 });
        const aspectRatio = vp.width > 0 && vp.height > 0 ? vp.width / vp.height : 6 / 9;

        const record = {
          url,
          doc,
          loadingTask,
          numPages: doc.numPages,
          aspectRatio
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
    const dpr = this.getSafeDpr();
    const bucket = this.getCacheBucketWidth(targetWidth);
    const key = this.getPageKey(url, pageNum, bucket, dpr);
    const existing = this.pageCanvases.get(key);
    if (existing) {
      this.touchKey(key, existing);
      return existing;
    }
    return null;
  }

  async getPageCanvas(rawUrl, pageNum, targetWidth, expectedSessionId = this.sessionId) {
    const url = normalizeHttpsUrl(rawUrl);
    if (!url || pageNum < 1) return null;

    const record = await this.loadDocument(url, expectedSessionId);
    if (expectedSessionId !== this.sessionId) return null;
    if (pageNum > record.numPages) return null;

    const dpr = this.getSafeDpr();
    const bucket = this.getCacheBucketWidth(targetWidth);
    const key = this.getPageKey(url, pageNum, bucket, dpr);

    const cached = this.pageCanvases.get(key);
    if (cached) {
      this.touchKey(key, cached);
      return cached;
    }

    const existingFlight = this.inFlightPages.get(key);
    if (existingFlight) {
      return existingFlight.promise;
    }

    let renderTaskRef = null;
    const promise = (async () => {
      try {
        const page = await record.doc.getPage(pageNum);
        if (expectedSessionId !== this.sessionId) return null;

        const baseVp = page.getViewport({ scale: 1 });
        const scale = (bucket * dpr) / Math.max(1, baseVp.width);
        const vp = page.getViewport({ scale });

        const offscreen = document.createElement("canvas");
        offscreen.width = Math.max(1, Math.ceil(vp.width));
        offscreen.height = Math.max(1, Math.ceil(vp.height));

        const ctx = offscreen.getContext("2d");
        if (!ctx) return null;
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, offscreen.width, offscreen.height);

        renderTaskRef = page.render({ canvasContext: ctx, viewport: vp });
        const flight = this.inFlightPages.get(key);
        if (flight) flight.renderTask = renderTaskRef;

        await renderTaskRef.promise;
        if (expectedSessionId !== this.sessionId) {
          offscreen.width = 0;
          offscreen.height = 0;
          return null;
        }

        this.touchKey(key, offscreen);
        return offscreen;
      } catch (err) {
        if (err?.name === "RenderingCancelledException" || expectedSessionId !== this.sessionId) {
          return null;
        }
        throw err;
      } finally {
        this.inFlightPages.delete(key);
      }
    })();

    this.inFlightPages.set(key, { promise, renderTask: renderTaskRef });
    return promise;
  }

  prefetchNeighbors(rawUrl, centerPage, targetWidth, expectedSessionId = this.sessionId) {
    const url = normalizeHttpsUrl(rawUrl);
    if (!url) return;
    const record = this.docs.get(url);
    if (!record) return;

    const candidates = [centerPage, centerPage + 1, centerPage + 2, centerPage + 3, centerPage - 1];
    for (const p of candidates) {
      if (p >= 1 && p <= record.numPages) {
        this.getPageCanvas(url, p, targetWidth, expectedSessionId).catch(() => {
          // silent background prefetch failure
        });
      }
    }
  }

  destroy() {
    this.sessionId += 1;
    this.cancelAllPageRenders();

    for (const record of this.docs.values()) {
      try {
        record.loadingTask?.destroy();
      } catch {
        // ignore
      }
      try {
        record.doc?.destroy();
      } catch {
        // ignore
      }
    }
    this.docs.clear();
    this.docPromises.clear();

    for (const canvas of this.pageCanvases.values()) {
      canvas.width = 0;
      canvas.height = 0;
    }
    this.pageCanvases.clear();
  }
}

/**
 * Dedicated lightweight cache for PDF book covers rendered on shelf cards
 * and sidebar thumbnails without reloading the same cover PDF repeatedly.
 */
export const shelfCoverPdfCache = new PdfBookTextureCache({ maxCachedPages: 12 });
