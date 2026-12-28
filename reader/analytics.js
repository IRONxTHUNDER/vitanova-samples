// =========================================================
// VITANOVA PRIVACY-FIRST GOOGLE ANALYTICS 4 (analytics.js)
// Loads strictly on live github.io hosts, sends only aggregate
// events with { book_id, market, device_bucket } (no PII,
// email, or raw IP), and safely no-ops if blocked or offline.
// =========================================================

export const GA_MEASUREMENT_ID = "G-KEDRYWNQZ7";

export const ALLOWED_ANALYTICS_EVENTS = new Set([
  "book_open",
  "edition_unlock_attempt",
  "flashcards_loaded",
  "amazon_click"
]);

const AMAZON_MARKET_BY_DOMAIN = [
  { match: "amazon.co.uk", market: "UK" },
  { match: "amazon.ca", market: "CA" },
  { match: "amazon.com.au", market: "AU" },
  { match: "amazon.in", market: "IN" },
  { match: "amazon.de", market: "DE" },
  { match: "amazon.fr", market: "FR" },
  { match: "amazon.com", market: "US" }
];

let initialized = false;

/**
 * Strictly allow GA4 only on live GitHub Pages hosts (`github.io` or `*.github.io`).
 * Blocks localhost, 127.0.0.1, preview run.app hosts, file:, and spoofed domains.
 */
export function isLiveGithubPagesHost(hostname = "") {
  const host = String(hostname ?? "").trim().toLowerCase().replace(/\.$/, "");
  if (!host) return false;
  return host === "github.io" || host.endsWith(".github.io");
}

/**
 * Coarse viewport device bucket (no screen fingerprinting).
 */
export function getDeviceBucket(width = 1024) {
  const w = Number(width);
  if (!Number.isFinite(w) || w <= 0) return "desktop";
  if (w <= 640) return "mobile";
  if (w <= 1024) return "tablet";
  return "desktop";
}

/**
 * Coarse Amazon marketplace bucket matching the app's existing router
 * (returns short region code only; never raw timezone, IP, or email).
 */
export function getMarketBucket({ amazonUrl = "", timeZone = "", language = "" } = {}) {
  const rawUrl = String(amazonUrl ?? "").trim();
  if (rawUrl) {
    try {
      const host = new URL(rawUrl).hostname.toLowerCase();
      for (const entry of AMAZON_MARKET_BY_DOMAIN) {
        if (host === entry.match || host.endsWith(`.${entry.match}`)) {
          return entry.market;
        }
      }
    } catch {
      // Fall through to coarse locale/timezone heuristic
    }
  }

  const tz = String(timeZone ?? "");
  const lang = String(language ?? "").toLowerCase();
  if (tz.includes("London") || lang === "en-gb") return "UK";
  if (tz.includes("Toronto") || tz.includes("Vancouver") || lang === "en-ca") return "CA";
  if (tz.includes("Sydney") || tz.includes("Melbourne") || lang === "en-au") return "AU";
  if (tz.includes("Kolkata") || lang === "en-in") return "IN";
  if (tz.includes("Berlin") || lang.startsWith("de")) return "DE";
  if (tz.includes("Paris") || lang.startsWith("fr")) return "FR";
  return "US";
}

/**
 * Sanitize a book identifier so accidental email-like strings or long text never leak.
 */
export function sanitizeBookId(rawBookId) {
  const cleaned = String(rawBookId ?? "").trim();
  if (!cleaned || cleaned.includes("@")) return "unknown";
  return cleaned.replace(/[^a-zA-Z0-9._-]/g, "").slice(0, 64) || "unknown";
}

/**
 * Build the strict allowlisted aggregate payload: { book_id, market, device_bucket }.
 */
export function buildAggregateEventParams({
  book_id = "",
  market = "",
  device_bucket = "",
  amazonUrl = "",
  win = typeof window !== "undefined" ? window : null,
  nav = typeof navigator !== "undefined" ? navigator : null
} = {}) {
  let tz = "";
  try {
    tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "";
  } catch {
    tz = "";
  }
  const resolvedMarket =
    market ||
    getMarketBucket({
      amazonUrl,
      timeZone: tz,
      language: nav?.language || ""
    });
  const resolvedDevice = device_bucket || getDeviceBucket(win?.innerWidth ?? 1024);

  return {
    book_id: sanitizeBookId(book_id),
    market: String(resolvedMarket || "US").toUpperCase().slice(0, 10),
    device_bucket:
      resolvedDevice === "mobile" || resolvedDevice === "tablet" || resolvedDevice === "desktop"
        ? resolvedDevice
        : "desktop"
  };
}

/**
 * Initialize Google Analytics 4 strictly on live `github.io` hosts.
 * Safely no-ops on localhost, previews, offline mode, or when blocked.
 */
export function initAnalytics({
  measurementId = GA_MEASUREMENT_ID,
  win = typeof window !== "undefined" ? window : null,
  doc = typeof document !== "undefined" ? document : null,
  nav = typeof navigator !== "undefined" ? navigator : null
} = {}) {
  if (initialized) return true;
  if (!win || !doc || !win.location) return false;
  if (!isLiveGithubPagesHost(win.location.hostname)) return false;
  if (nav && nav.onLine === false) return false;

  try {
    win.dataLayer = Array.isArray(win.dataLayer) ? win.dataLayer : [];
    if (typeof win.gtag !== "function") {
      win.gtag = function gtag() {
        win.dataLayer.push(arguments);
      };
    }

    win.gtag("js", new Date());
    win.gtag("config", measurementId, {
      anonymize_ip: true,
      allow_google_signals: false,
      allow_ad_personalization_signals: false,
      send_page_view: false
    });

    const scriptId = "vitanova-ga4-gtag";
    if (!doc.getElementById(scriptId)) {
      const script = doc.createElement("script");
      script.id = scriptId;
      script.async = true;
      script.src = `https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(measurementId)}`;
      script.onerror = () => {
        // Silently ignore ad-blocker or offline script load errors
      };
      (doc.head || doc.documentElement)?.appendChild(script);
    }

    initialized = true;
    return true;
  } catch {
    return false;
  }
}

/**
 * Emit an allowlisted aggregate GA4 event with strictly `{ book_id, market, device_bucket }`.
 * Safely no-ops off `github.io`, offline, or if GA4 is blocked.
 */
export function trackAnalyticsEvent(
  eventName,
  { book_id = "", market = "", device_bucket = "", amazonUrl = "" } = {},
  {
    win = typeof window !== "undefined" ? window : null,
    nav = typeof navigator !== "undefined" ? navigator : null
  } = {}
) {
  if (!ALLOWED_ANALYTICS_EVENTS.has(eventName)) return false;
  if (!win || !win.location || !isLiveGithubPagesHost(win.location.hostname)) return false;
  if (nav && nav.onLine === false) return false;
  if (typeof win.gtag !== "function") return false;

  try {
    const params = buildAggregateEventParams({
      book_id,
      market,
      device_bucket,
      amazonUrl,
      win,
      nav
    });
    win.gtag("event", eventName, params);
    return true;
  } catch {
    return false;
  }
}

/**
 * Test helper to reset internal initialization guard.
 */
export function __resetAnalyticsStateForTests() {
  initialized = false;
}
