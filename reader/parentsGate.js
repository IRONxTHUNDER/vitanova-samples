// =========================================================
// VITANOVA PARENTS GATE & PRINTABLE ACTIVITY SHEET HELPERS
// =========================================================

import { normalizeHttpsUrl, TRUSTED_CONTENT_HOSTS } from "./sheetCatalog.js";
import { sanitizeBookId } from "./analytics.js";

export const APPS_SCRIPT_UNLOCK_URL =
  "https://script.google.com/macros/s/AKfycbxgM57upBBRpyggt-GTDarQnr3_XwLSGy4UrFH2h7QDUxu6kc1X2fII_zQbeAeMDGL52Q/exec";

export const DEFAULT_PRINTABLE_ACTIVITIES_URL =
  "https://ironxthunder.github.io/vitanova-samples/activities-sample.pdf";

export const PARENTS_SUBMIT_COOLDOWN_MS = 10000;
export const PARENTS_SUBMIT_TS_KEY = "vitanova_parents_submit_ts_v1";

const POST_TIMEOUT_MS = 10000;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const FORMULA_PREFIX_PATTERN = /^[=+\-@\t\r]/;

let lastSubmitMemoryTs = 0;

/**
 * Trim and lowercase a parent email address for validation and submission.
 */
export function normalizeParentEmail(rawEmail) {
  return String(rawEmail ?? "").trim().toLowerCase();
}

/**
 * Validate parent email syntax before attempting Apps Script submission.
 */
export function isValidParentEmail(rawEmail) {
  const normalized = normalizeParentEmail(rawEmail);
  if (!normalized || normalized.length > 254) return false;
  return EMAIL_PATTERN.test(normalized);
}

/**
 * Neutralize Google Sheets / Excel formula injection by prefixing leading
 * =, +, -, @, \t, or \r characters with a single apostrophe.
 */
export function neutralizeFormulaPrefix(value) {
  const str = String(value ?? "");
  return FORMULA_PREFIX_PATTERN.test(str) ? `'${str}` : str;
}

/**
 * Build the exact JSON payload matching the Google Sheets `unlocks` tab columns,
 * including the bot honeypot (`website`) and formula-injection prefixes.
 */
export function buildParentsGatePayload({ email, book = null, website = "" } = {}) {
  const normalizedEmail = normalizeParentEmail(email);
  const rawBookId = (book && (book.book_id || book.id || book.Book_ID)) || "";
  const safeBookId = rawBookId ? sanitizeBookId(rawBookId) : "general";
  const finalBookId = safeBookId === "unknown" ? "general" : safeBookId;
  const cleanWebsite = String(website ?? "").trim().slice(0, 200);

  return {
    email: neutralizeFormulaPrefix(normalizedEmail),
    book_id: neutralizeFormulaPrefix(finalBookId),
    access_status: neutralizeFormulaPrefix("unlocked"),
    source: neutralizeFormulaPrefix("parents_gate"),
    website: neutralizeFormulaPrefix(cleanWebsite)
  };
}

/**
 * Resolve the printable activity sheet PDF URL, allowing per-book override
 * only from trusted HTTPS content hosts while defaulting to the sample pack.
 */
export function resolvePrintableActivitiesUrl(book = null) {
  const candidate =
    book && (book.printable_activities_url || book.Printable_Activities_URL || "");
  return normalizeHttpsUrl(candidate, TRUSTED_CONTENT_HOSTS) || DEFAULT_PRINTABLE_ACTIVITIES_URL;
}

/**
 * Build a clean filename for downloading the activity sheet PDF.
 */
export function buildPrintableFilename(book = null) {
  const rawId = (book && (book.book_id || book.id || book.Book_ID)) || "vitanova";
  const slug = sanitizeBookId(rawId).toLowerCase();
  return `${slug && slug !== "unknown" ? slug : "vitanova"}-activity-sheet.pdf`;
}

function readLastSubmitTimestamp(storage) {
  let stored = 0;
  if (storage && typeof storage.getItem === "function") {
    try {
      const parsed = Number(storage.getItem(PARENTS_SUBMIT_TS_KEY) || 0);
      if (Number.isFinite(parsed) && parsed > 0) stored = parsed;
    } catch {
      // Ignore storage access errors
    }
  }
  return Math.max(lastSubmitMemoryTs, stored);
}

function writeLastSubmitTimestamp(ts, storage) {
  lastSubmitMemoryTs = ts;
  if (storage && typeof storage.setItem === "function") {
    try {
      storage.setItem(PARENTS_SUBMIT_TS_KEY, String(ts));
    } catch {
      // Ignore storage quota errors
    }
  }
}

/**
 * Submit a validated Parents Gate unlock record to Google Apps Script (`doPost`).
 * Enforces email validation, formula neutralization, honeypot forwarding, and a
 * client-side cooldown (default 10s). Uses `mode: "no-cors"` + `text/plain` JSON body.
 */
export async function submitParentsGateUnlock({
  url = APPS_SCRIPT_UNLOCK_URL,
  email,
  book = null,
  website = "",
  fetchImpl = globalThis.fetch,
  timeoutMs = POST_TIMEOUT_MS,
  cooldownMs = PARENTS_SUBMIT_COOLDOWN_MS,
  nowFn = () => Date.now(),
  storage = typeof localStorage !== "undefined" ? localStorage : null
} = {}) {
  const normalizedEmail = normalizeParentEmail(email);
  if (!isValidParentEmail(normalizedEmail)) {
    return {
      ok: false,
      error: "Please enter a valid email address (for example, name@gmail.com)."
    };
  }

  const nowTs = nowFn();
  const prevTs = readLastSubmitTimestamp(storage);
  if (cooldownMs > 0 && prevTs > 0 && nowTs - prevTs < cooldownMs) {
    const waitSec = Math.max(1, Math.ceil((cooldownMs - (nowTs - prevTs)) / 1000));
    return {
      ok: false,
      cooldown: true,
      error: `Please wait ${waitSec}s before submitting again.`
    };
  }

  const cleanUrl = normalizeHttpsUrl(url, ["script.google.com"]);
  if (!cleanUrl || typeof fetchImpl !== "function") {
    return {
      ok: false,
      error: "Unlock service is unavailable right now. Please try again later."
    };
  }

  const payload = buildParentsGatePayload({
    email: normalizedEmail,
    book,
    website
  });
  const body = JSON.stringify(payload);
  const controller =
    typeof AbortController === "function" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

  try {
    const response = await fetchImpl(cleanUrl, {
      method: "POST",
      mode: "no-cors",
      credentials: "omit",
      redirect: "follow",
      headers: {
        "Content-Type": "text/plain;charset=utf-8"
      },
      body,
      ...(controller ? { signal: controller.signal } : {})
    });

    const isOpaque = Boolean(response && response.type === "opaque");
    const isOk = Boolean(response && response.ok);
    if (!response || (!isOpaque && !isOk)) {
      return {
        ok: false,
        error: "Could not save your email right now. Please try again."
      };
    }

    writeLastSubmitTimestamp(nowTs, storage);
    return {
      ok: true,
      payload,
      printableUrl: resolvePrintableActivitiesUrl(book)
    };
  } catch {
    // Fallback attempt using URL-encoded form body in case strict proxies drop text/plain JSON
    try {
      const formBody = new URLSearchParams(payload).toString();
      const fallbackResponse = await fetchImpl(cleanUrl, {
        method: "POST",
        mode: "no-cors",
        credentials: "omit",
        redirect: "follow",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8"
        },
        body: formBody,
        ...(controller ? { signal: controller.signal } : {})
      });
      const fallbackOpaque = Boolean(fallbackResponse && fallbackResponse.type === "opaque");
      const fallbackOk = Boolean(fallbackResponse && fallbackResponse.ok);
      if (fallbackResponse && (fallbackOpaque || fallbackOk)) {
        writeLastSubmitTimestamp(nowTs, storage);
        return {
          ok: true,
          payload,
          printableUrl: resolvePrintableActivitiesUrl(book)
        };
      }
    } catch {
      // Surface clean error below
    }

    return {
      ok: false,
      error: "Could not connect right now. Please check your internet connection and try again."
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Test helper to reset the in-memory submit cooldown timestamp.
 */
export function __resetParentsSubmitCooldownForTests() {
  lastSubmitMemoryTs = 0;
}
