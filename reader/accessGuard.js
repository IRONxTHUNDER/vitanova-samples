// =========================================================
// VITANOVA ACCESS, PARENTAL GATE & ENTITLEMENT GUARDRAILS
// Pure, framework-agnostic helpers for unit testing & reuse
// =========================================================

export const VERIFICATION_WORDS = [
  "GUARDIAN",
  "VERIFIED",
  "PARENT",
  "APPROVE",
  "CONFIRM"
];

export const LEGACY_ENTITLEMENT_KEYS = [
  "vitanova_unlocked_books",
  "vitanova_book_entitlements_v1"
];

/**
 * Generate a strengthened two-step adult verification challenge
 * combining multi-step arithmetic with a case-sensitive word.
 */
export function createAdultChallenge(rng = Math.random) {
  const pick = (min, max) => Math.floor(rng() * (max - min + 1)) + min;
  const a = pick(13, 21);
  const b = pick(3, 4);
  const c = pick(7, 16);
  const phrase = VERIFICATION_WORDS[pick(0, VERIFICATION_WORDS.length - 1)];

  return {
    question: `(${a} × ${b}) - ${c} = ?`,
    answer: a * b - c,
    phrase
  };
}

/**
 * Strictly validate both the arithmetic result and the exact
 * case-sensitive verification word.
 */
export function verifyAdultChallenge({
  mathInput,
  phraseInput,
  expectedAnswer,
  expectedPhrase
}) {
  const parsed = Number.parseInt(String(mathInput ?? "").trim(), 10);
  const mathOk = Number.isFinite(parsed) && parsed === expectedAnswer;
  const phraseOk =
    typeof phraseInput === "string" &&
    typeof expectedPhrase === "string" &&
    expectedPhrase.length > 0 &&
    phraseInput.trim() === expectedPhrase;

  return {
    ok: mathOk && phraseOk,
    mathOk,
    phraseOk
  };
}

/**
 * Parse entry source (?src=qr vs ?src=social) and optional book ID (?book= or ?book_id=).
 * Defaults to "social" so ordinary/social visitors remain on sample previews.
 */
export function parseEntrySource(searchString = "", storedContext = null) {
  const params = new URLSearchParams(searchString || "");
  const rawSrc = (params.get("src") || "").trim().toLowerCase();
  const rawBook = (params.get("book") || params.get("book_id") || "").trim();

  if (rawSrc === "qr" || rawSrc === "social") {
    return {
      src: rawSrc,
      bookId: rawSrc === "qr" ? rawBook : ""
    };
  }

  if (storedContext && (storedContext.src === "qr" || storedContext.src === "social")) {
    return {
      src: storedContext.src,
      bookId: storedContext.src === "qr" ? String(storedContext.bookId || "") : ""
    };
  }

  return {
    src: "social",
    bookId: ""
  };
}

/**
 * Normalize and migrate legacy localStorage book entitlement records into a
 * per-book map so prior QR readers keep their unlocked books.
 */
export function normalizeEntitlementsMap(rawValue) {
  const normalized = {};

  if (!rawValue) return normalized;

  // Legacy array format: ["VN-001", "VN-002"]
  if (Array.isArray(rawValue)) {
    for (const id of rawValue) {
      if (typeof id === "string" && id.trim()) {
        normalized[id.trim()] = {
          unlocked: true,
          edition: "full_color",
          source: "legacy_migration"
        };
      }
    }
    return normalized;
  }

  if (typeof rawValue === "object") {
    for (const [bookId, entry] of Object.entries(rawValue)) {
      if (!bookId) continue;
      if (entry === true) {
        normalized[bookId] = {
          unlocked: true,
          edition: "full_color",
          source: "legacy_migration"
        };
      } else if (entry && typeof entry === "object" && entry.unlocked === true) {
        normalized[bookId] = {
          unlocked: true,
          edition: typeof entry.edition === "string" ? entry.edition : "full_color",
          source: typeof entry.source === "string" ? entry.source : "verified_code",
          unlockedAt: typeof entry.unlockedAt === "string" ? entry.unlockedAt : undefined
        };
      }
    }
  }

  return normalized;
}

/**
 * Check if a specific book ID is unlocked for full/color access.
 * Unlocks never bleed across different books.
 */
export function resolveBookAccess({ bookId, entitlements, entryContext }) {
  const safeId = typeof bookId === "string" ? bookId : "";
  const record = entitlements && safeId ? entitlements[safeId] : null;

  if (record === true || (record && record.unlocked === true)) {
    return "full";
  }

  if (
    entryContext &&
    entryContext.src === "qr" &&
    entryContext.bookId &&
    entryContext.bookId === safeId
  ) {
    return "qr_unlock_ready";
  }

  return "sample";
}

/**
 * Compute SHA-256 hex digest using Web Crypto API (returns "" if unavailable).
 */
export async function sha256Hex(value) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle || typeof value !== "string") return "";
  const bytes = new TextEncoder().encode(value);
  const digest = await subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Build the reader leaf list for a book without exposing unverified full pages.
 * Full/color pages are attached only when access === "full" AND verifiedPages exist.
 */
export function getVisibleBookPages({ book, accessMode, verifiedPages = null }) {
  const freeLimit = Math.max(1, Number(book?.Free_Pages) || 2);
  const previewPages = Array.isArray(book?.Pages) ? book.Pages.slice(0, freeLimit) : [];

  if (accessMode === "full" && Array.isArray(verifiedPages) && verifiedPages.length > 0) {
    return verifiedPages;
  }

  return previewPages;
}
