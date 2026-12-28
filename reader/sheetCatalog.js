// =========================================================
// VITANOVA GOOGLE SHEETS CATALOG LOADER (sheetCatalog.js)
// Pure mapping, CSV parsing, status filtering & series grouping
// =========================================================

export const DEFAULT_SERIES = [
  "The Big Seasonal Laugh-Off for Kids",
  "Illustrated Short Stories Series",
  "Adventure & Novels Series"
];

const FALLBACK_COVER_GRADIENTS = [
  "linear-gradient(135deg, #c99746 0%, #8f6321 100%)",
  "linear-gradient(135deg, #4b745d 0%, #2f4d3c 100%)",
  "linear-gradient(135deg, #3b6f85 0%, #23495a 100%)",
  "linear-gradient(135deg, #7d5a4f 0%, #4e352d 100%)"
];

const MAX_CATALOG_ROWS = 200;
const FETCH_TIMEOUT_MS = 8000;

const EXCLUDED_STATUSES = new Set([
  "draft",
  "hidden",
  "archived",
  "unpublished",
  "coming_soon",
  "coming soon",
  "pending",
  "inactive"
]);

const ALLOWED_PUBLISHED_STATUSES = new Set([
  "published",
  "live",
  "active",
  "ready"
]);

function pickField(row, keys) {
  if (!row || typeof row !== "object") return "";
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(row, key) && row[key] !== undefined && row[key] !== null) {
      return row[key];
    }
  }
  return "";
}

function parseBooleanFlag(value) {
  if (typeof value === "boolean") return value;
  const normalized = String(value ?? "").trim().toLowerCase();
  return normalized === "true" || normalized === "yes" || normalized === "1" || normalized === "preview";
}

export const TRUSTED_CONTENT_HOSTS = Object.freeze([
  "ironxthunder.github.io",
  "drive.google.com",
  "docs.google.com"
]);

const AMAZON_HOST_PATTERN =
  /^(?:[a-z0-9-]+\.)*amazon\.(?:com|co\.uk|ca|com\.au|in|de|fr|es|it|co\.jp|com\.mx|com\.br|nl|se|pl|sg|ae|sa|com\.be|com\.tr|eg)$/i;

/**
 * Strictly match exact Amazon storefronts and their subdomains (blocks evilamazon.com and amazon.com.evil.com).
 */
export function isAllowedAmazonHost(hostname) {
  const host = String(hostname ?? "").trim().toLowerCase().replace(/\.$/, "");
  if (!host) return false;
  return AMAZON_HOST_PATTERN.test(host);
}

function matchesAllowedHosts(hostname, allowedHosts) {
  if (!allowedHosts) return true;
  const host = String(hostname ?? "").trim().toLowerCase().replace(/\.$/, "");
  if (!host) return false;
  if (typeof allowedHosts === "function") {
    return Boolean(allowedHosts(host));
  }
  if (!Array.isArray(allowedHosts) || allowedHosts.length === 0) return false;
  return allowedHosts.some((entry) => {
    const allowed = String(entry ?? "").trim().toLowerCase().replace(/\.$/, "");
    if (!allowed) return false;
    return host === allowed || host.endsWith(`.${allowed}`);
  });
}

/**
 * Strictly allow only valid https:// URLs (blocks javascript:, data:, http:, blob:, and malformed strings).
 * When `allowedHosts` is provided (array of hostnames or predicate), also enforces host allowlisting.
 */
export function normalizeHttpsUrl(value, allowedHosts = null) {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:") return "";
    if (!parsed.hostname) return "";
    if (!matchesAllowedHosts(parsed.hostname, allowedHosts)) return "";
    return parsed.href;
  } catch {
    return "";
  }
}

/**
 * Allow only simple hex colors, rgb()/rgba(), or linear-gradient(...) values without CSS breakout tokens.
 */
export function sanitizeCoverColor(value, fallback = "") {
  const raw = String(value ?? "").trim();
  if (!raw) return fallback;
  if (/[;<>{}"'`\\]|url\s*\(|expression\s*\(/i.test(raw)) return fallback;
  const isHex = /^#[0-9a-f]{3,8}$/i.test(raw);
  const isRgb = /^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)$/i.test(raw);
  const isGradient = /^linear-gradient\(\s*[0-9a-z.,%\s#()-]+\)$/i.test(raw);
  return isHex || isRgb || isGradient ? raw : fallback;
}

function parsePageContent(rawContent) {
  if (Array.isArray(rawContent)) {
    return rawContent
      .slice(0, 60)
      .map((item) => {
        if (typeof item === "string") {
          const text = item.trim();
          return text ? { heading: "", image: "", text } : null;
        }
        if (item && typeof item === "object") {
          const heading = String(item.heading ?? item.title ?? "").trim();
          const text = String(item.text ?? item.content ?? item.body ?? "").trim();
          const image = normalizeHttpsUrl(item.image ?? item.image_url ?? "");
          return heading || text || image ? { heading, image, text } : null;
        }
        return null;
      })
      .filter(Boolean);
  }

  const text = String(rawContent ?? "").trim();
  if (!text) return [];

  if (text.startsWith("[") || text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text);
      return parsePageContent(Array.isArray(parsed) ? parsed : [parsed]);
    } catch {
      // Fall through to plain-text splitting
    }
  }

  return text
    .split(/\n{2,}|---PAGE---/i)
    .slice(0, 60)
    .map((chunk) => chunk.trim())
    .filter(Boolean)
    .map((chunk) => ({
      heading: "",
      image: "",
      text: chunk
    }));
}

function extractAsinFromUrl(url) {
  if (!url) return "";
  const match = String(url).match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})/i);
  return match ? match[1].toUpperCase() : "";
}

function pickCoverGradient(seed) {
  const str = String(seed || "");
  let hash = 0;
  for (let i = 0; i < str.length; i += 1) {
    hash = (hash * 31 + str.charCodeAt(i)) >>> 0;
  }
  return FALLBACK_COVER_GRADIENTS[hash % FALLBACK_COVER_GRADIENTS.length];
}

/**
 * Fail-closed check: only rows explicitly marked published/live/active/ready are shown.
 * Blank, draft, coming soon, hidden, or unknown statuses are excluded.
 */
export function isPublishedStatus(rawStatus) {
  const normalized = String(rawStatus ?? "").trim().toLowerCase();
  if (!normalized || EXCLUDED_STATUSES.has(normalized)) return false;
  return ALLOWED_PUBLISHED_STATUSES.has(normalized);
}

/**
 * Maps a raw Google Sheet row (JSON object or parsed CSV row) into the app's public catalog schema.
 * Intentionally ignores sensitive/unlocks columns (full_pdf_url, unlock_code, email, etc.).
 * Expected public columns:
 *   book_id, series, title, author, cover_url, amazon_url, status, is_preview, page_content, preview_pdf_url
 * Returns null if the row has no title or is not explicitly published.
 */
export function mapSheetRowToBook(row) {
  if (!row || typeof row !== "object") return null;

  const title = String(pickField(row, ["title", "Title"])).trim();
  if (!title) return null;

  const rawStatus = pickField(row, ["status", "Status"]);
  if (!isPublishedStatus(rawStatus)) return null;

  const bookId = String(pickField(row, ["book_id", "Book_ID", "id", "ID"])).trim() ||
    title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const series = String(pickField(row, ["series", "Series"])).trim() || DEFAULT_SERIES[0];
  const author = String(pickField(row, ["author", "Author"])).trim();
  const coverUrl = normalizeHttpsUrl(pickField(row, ["cover_url", "Cover_URL"]));
  const amazonUrl = normalizeHttpsUrl(pickField(row, ["amazon_url", "Amazon_URL"]), isAllowedAmazonHost);
  const amazonAsin = String(pickField(row, ["amazon_asin", "Amazon_ASIN"])).trim().replace(/[^A-Z0-9]/gi, "") ||
    extractAsinFromUrl(amazonUrl);
  const isPreview = parseBooleanFlag(pickField(row, ["is_preview", "Is_Preview"]));
  // Only map preview_pdf_url (or pdf_url when the row is explicitly flagged is_preview); never full_pdf_url.
  const previewPdfCandidate = pickField(row, ["preview_pdf_url", "Preview_PDF_URL"]) ||
    (isPreview ? pickField(row, ["pdf_url", "PDF_URL", "pdf"]) : "");
  const previewPdfUrl = normalizeHttpsUrl(previewPdfCandidate, TRUSTED_CONTENT_HOSTS);
  const pages = parsePageContent(pickField(row, ["page_content", "Page_Content", "pages", "Pages"]));
  const trimSize = String(pickField(row, ["trim_size", "Trim_Size"])).trim() || "6x9";
  const coverColor = sanitizeCoverColor(
    pickField(row, ["cover_color", "Cover_Color"]),
    pickCoverGradient(bookId || title)
  );
  const freePagesRaw = Number.parseInt(String(pickField(row, ["free_pages", "Free_Pages"]) || ""), 10);
  const freePages = Number.isFinite(freePagesRaw) && freePagesRaw > 0 ? Math.min(freePagesRaw, 20) : 2;

  const editionCode = String(pickField(row, ["edition_code", "Edition_Code"])).trim();
  const flashcardsUrl = normalizeHttpsUrl(
    pickField(row, ["flashcards_url", "Flashcards_URL"]),
    TRUSTED_CONTENT_HOSTS
  );
  const printableActivitiesUrl = normalizeHttpsUrl(
    pickField(row, [
      "printable_activities_url",
      "Printable_Activities_URL",
      "activities_url",
      "Activities_URL"
    ]),
    TRUSTED_CONTENT_HOSTS
  );

  return {
    book_id: bookId,
    id: bookId,
    Book_ID: bookId,
    Series: series,
    Title: title,
    Author: author,
    Trim_Size: trimSize,
    Cover_Color: coverColor,
    Cover_URL: coverUrl,
    Amazon_URL: amazonUrl,
    Amazon_ASIN: amazonAsin,
    Status: String(rawStatus).trim().toLowerCase(),
    Is_Preview: isPreview,
    PDF_URL: previewPdfUrl,
    Preview_PDF_URL: previewPdfUrl,
    preview_pdf_url: previewPdfUrl,
    edition_code: editionCode,
    flashcards_url: flashcardsUrl,
    printable_activities_url: printableActivitiesUrl,
    Free_Pages: freePages,
    Full_Page_Count: Number.parseInt(String(pickField(row, ["full_page_count", "Full_Page_Count"]) || ""), 10) || pages.length,
    Has_Audio: parseBooleanFlag(pickField(row, ["has_audio", "Has_Audio"])),
    Has_Printable: parseBooleanFlag(pickField(row, ["has_printable", "Has_Printable"])),
    Pages: pages
  };
}

/**
 * Parse RFC-4180 style CSV text into an array of row objects keyed by header name.
 */
export function parseCsvRows(csvText) {
  const text = String(csvText ?? "");
  if (!text.trim()) return [];

  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];

    if (inQuotes) {
      if (ch === "\"" && next === "\"") {
        field += "\"";
        i += 1;
      } else if (ch === "\"") {
        inQuotes = false;
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === "\"") {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && next === "\n") i += 1;
      row.push(field);
      if (row.some((cell) => cell.trim() !== "")) rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }

  row.push(field);
  if (row.some((cell) => cell.trim() !== "")) rows.push(row);
  if (rows.length < 2) return [];

  const headers = rows[0].map((h) => h.trim());
  return rows.slice(1).map((cells) => {
    const record = {};
    headers.forEach((header, idx) => {
      if (header) record[header] = (cells[idx] ?? "").trim();
    });
    return record;
  });
}

/**
 * Group published books into series shelves while keeping every default series
 * header visible (with an empty array when zero published books belong to it).
 */
export function groupBooksBySeries(books = [], defaultSeries = DEFAULT_SERIES, searchQuery = "") {
  const normalizedQuery = String(searchQuery ?? "").trim().toLowerCase();
  const seriesMap = new Map();

  for (const name of defaultSeries) {
    if (!seriesMap.has(name)) seriesMap.set(name, []);
  }

  for (const book of books) {
    if (!book || !book.Title) continue;
    const seriesName = book.Series || defaultSeries[0];
    if (!seriesMap.has(seriesName)) seriesMap.set(seriesName, []);

    if (normalizedQuery) {
      const matches =
        book.Title.toLowerCase().includes(normalizedQuery) ||
        seriesName.toLowerCase().includes(normalizedQuery) ||
        String(book.Author || "").toLowerCase().includes(normalizedQuery);
      if (!matches) continue;
    }

    seriesMap.get(seriesName).push(book);
  }

  if (normalizedQuery) {
    const filtered = new Map();
    seriesMap.forEach((items, name) => {
      if (items.length > 0 || name.toLowerCase().includes(normalizedQuery)) {
        filtered.set(name, items);
      }
    });
    return filtered;
  }

  return seriesMap;
}

/**
 * Normalize an API payload (array, { books }, { data }, or { rows }) into book objects.
 */
export function normalizeSheetPayload(payload) {
  let rawRows = [];
  if (Array.isArray(payload)) {
    rawRows = payload;
  } else if (payload && typeof payload === "object") {
    if (Array.isArray(payload.books)) rawRows = payload.books;
    else if (Array.isArray(payload.data)) rawRows = payload.data;
    else if (Array.isArray(payload.rows)) rawRows = payload.rows;
    else if (Array.isArray(payload.items)) rawRows = payload.items;
  }
  return rawRows.slice(0, MAX_CATALOG_ROWS).map(mapSheetRowToBook).filter(Boolean);
}

/**
 * Fetch published books from Google Sheets (JSON API URL preferred, CSV URL fallback).
 * Enforces https://, timeout, credentials: "omit", redirect: "follow", JSON content-type
 * check, and a row cap so Apps Script login pages, malformed responses, or stalls fail safely.
 */
export async function fetchBooksFromSheet({
  apiUrl = "",
  csvUrl = "",
  fetchImpl = globalThis.fetch,
  timeoutMs = FETCH_TIMEOUT_MS
} = {}) {
  const cleanApiUrl = normalizeHttpsUrl(apiUrl);
  const cleanCsvUrl = normalizeHttpsUrl(csvUrl);

  if (!cleanApiUrl && !cleanCsvUrl) return [];
  if (typeof fetchImpl !== "function") return [];

  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

  try {
    const fetchOptions = {
      method: "GET",
      credentials: "omit",
      redirect: "follow",
      ...(controller ? { signal: controller.signal } : {})
    };

    if (cleanApiUrl) {
      const response = await fetchImpl(cleanApiUrl, fetchOptions);
      if (!response || !response.ok) return [];
      const contentType = response.headers?.get?.("content-type") || "";
      if (contentType && !/application\/json|text\/plain/i.test(contentType)) {
        return [];
      }
      const payload = await response.json();
      return normalizeSheetPayload(payload);
    }

    const response = await fetchImpl(cleanCsvUrl, fetchOptions);
    if (!response || !response.ok) return [];
    const csvText = await response.text();
    const rows = parseCsvRows(csvText);
    return rows.slice(0, MAX_CATALOG_ROWS).map(mapSheetRowToBook).filter(Boolean);
  } catch {
    return [];
  } finally {
    if (timer) clearTimeout(timer);
  }
}
