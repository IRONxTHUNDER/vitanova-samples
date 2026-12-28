// =========================================================
// VITANOVA DIGITAL LIBRARY — CORE LOGIC (bookshelf.js)
// =========================================================

import { LuxuryBookSpread } from "./bookSpreadFlip.js";
import { PageFlipSoundController } from "./pageFlipSound.js";
import {
  LEGACY_ENTITLEMENT_KEYS,
  createAdultChallenge,
  verifyAdultChallenge,
  parseEntrySource,
  normalizeEntitlementsMap,
  resolveBookAccess,
  getVisibleBookPages
} from "./accessGuard.js";

import {
  DEFAULT_SERIES,
  TRUSTED_CONTENT_HOSTS,
  isAllowedAmazonHost,
  groupBooksBySeries,
  normalizeHttpsUrl,
  sanitizeCoverColor,
  fetchBooksFromSheet as loadBooksFromSheet
} from "./sheetCatalog.js";

import {
  PdfBookTextureCache,
  shelfCoverPdfCache,
  isPdfUrl,
  blitCanvasTexture
} from "./pdfBookCache.js";

import {
  FlashcardDeckController,
  verifyEditionCodeMatch,
  fetchFlashcards
} from "./flashcardsEngine.js";

import {
  APPS_SCRIPT_UNLOCK_URL,
  isValidParentEmail,
  submitParentsGateUnlock,
  resolvePrintableActivitiesUrl,
  buildPrintableFilename
} from "./parentsGate.js";

import {
  initAnalytics,
  trackAnalyticsEvent
} from "./analytics.js";

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// 1. Owner Configuration (Upload your seasonal MP3 as "seasonal-music.mp3")
const CONFIG = {
  GOOGLE_SHEET_API_URL: "https://script.google.com/macros/s/AKfycbxgM57upBBRpyggt-GTDarQnr3_XwLSGy4UrFH2h7QDUxu6kc1X2fII_zQbeAeMDGL52Q/exec", // Google Sheets JSON API / Apps Script Web App URL (https:// only)
  BOOKS_CSV_URL: "", // Optional: Published Google Sheet CSV URL fallback (https:// only)
  PARENT_EMAIL_SCRIPT_URL: APPS_SCRIPT_UNLOCK_URL, // Google Apps Script Web App URL for `unlocks` tab doPost
  CODE_VERIFY_SCRIPT_URL: "", // Optional: Google Sheets / Apps Script Web App URL for per-book edition code verification
  DEFAULT_AMAZON_DOMAIN: "amazon.com", // Primary Boston / US store
  SEASONAL_MUSIC_FILE: "./seasonal-music.mp3", // Upload your MP3 file with this exact name
  PAGE_FLIP_SOUND_FILE: "./page-flip.mp3" // Optional: Upload your custom page-flip MP3 here
};

const CATALOG_CACHE_KEY = "vitanova_catalog_cache_v6";
const CATALOG_CACHE_TTL_MS = 5 * 60 * 1000;

// 2. Google Sheets Data-Loading Hook (with 5-min session cache to protect Apps Script quotas)
// Expected public columns: book_id, series, title, author, cover_url, amazon_url, status, is_preview, page_content, preview_pdf_url
async function fetchBooksFromSheet() {
  if (!CONFIG.GOOGLE_SHEET_API_URL && !CONFIG.BOOKS_CSV_URL) return [];

  try {
    const cachedRaw = sessionStorage.getItem(CATALOG_CACHE_KEY);
    if (cachedRaw) {
      const cached = JSON.parse(cachedRaw);
      if (
        cached &&
        Array.isArray(cached.books) &&
        Date.now() - Number(cached.ts || 0) < CATALOG_CACHE_TTL_MS
      ) {
        return cached.books;
      }
    }
  } catch {
    // Ignore cache read errors
  }

  const loaded = await loadBooksFromSheet({
    apiUrl: CONFIG.GOOGLE_SHEET_API_URL,
    csvUrl: CONFIG.BOOKS_CSV_URL
  });
  const books = Array.isArray(loaded) ? loaded : [];

  if (books.length > 0) {
    try {
      sessionStorage.setItem(CATALOG_CACHE_KEY, JSON.stringify({ ts: Date.now(), books }));
    } catch {
      // Ignore cache write errors
    }
  }
  return books;
}

// 3. App State (Local-Only Storage — 100% Ad-Free & COPPA Safe)
let allBooks = [];
let activeFilter = "all";
let searchQuery = "";
let currentBook = null;
let currentPageIndex = 0;
let pendingGateAction = null;
let currentChallenge = null;
let isMusicPlaying = false;
let toastTimer = null;
let bookSpread = null;
let currentEntryContext = { src: "social", bookId: "" };
let entitlementsMap = {};
const verifiedPagesCache = {};
let unlockTargetBookId = "";
let readerMode = "book"; // "book" | "flashcards"
let flashcardsDeck = null;
const flashcardsCache = {};
// Strictly in-memory map of verified normalized edition codes keyed by Book_ID (never auto-unlocked from storage)
const verifiedEditionCodes = {};
const EDITION_CODE_MISMATCH_MSG = "Edition code does not match this book. Please check and try again.";
const EDITION_CODE_MISSING_MSG = "Edition code is not configured for this book.";
const editionGateState = {
  bookId: "",
  draft: "",
  error: ""
};
const printablePdfCache = new PdfBookTextureCache({ maxCachedPages: 24 });
let activePrintableBook = null;
let activePrintableUrl = "";
let activePrintableNumPages = 0;
const pageFlipSound = new PageFlipSoundController({
  mp3Url: CONFIG.PAGE_FLIP_SOUND_FILE
});

const SESSION_ENTRY_KEY = "vitanova_entry_source_v1";

const STORAGE_KEYS = {
  UNLOCKED_BOOKS: "vitanova_unlocked_books",
  FLASHCARDS_UNLOCKED: "vitanova_flashcards_unlocked_v1",
  REACTIONS: "vitanova_page_reactions",
  PROGRESS: "vitanova_reading_progress",
  LAST_BOOK: "vitanova_last_read_book",
  LEGACY_PARENT_GMAIL: "vitanova_parent_gmail",
  PARENT_UNLOCKED: "vitanova_parent_unlocked"
};

function showToast(message) {
  const toast = document.getElementById("appToast");
  if (!toast) return;
  toast.textContent = message;
  toast.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.hidden = true;
  }, 4000);
}

function getSavedJSON(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(key)) || fallback;
  } catch {
    return fallback;
  }
}

function setSavedJSON(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore quota limits
  }
}

// 4. Silent Worldwide Amazon Router (Boston / US Default + International Geo-Routing)
function getAmazonStoreUrl(asin) {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "";
  const lang = (navigator.language || "en-US").toLowerCase();
  let domain = CONFIG.DEFAULT_AMAZON_DOMAIN;

  if (tz.includes("London") || lang === "en-gb") domain = "amazon.co.uk";
  else if (tz.includes("Toronto") || tz.includes("Vancouver") || lang === "en-ca") domain = "amazon.ca";
  else if (tz.includes("Sydney") || tz.includes("Melbourne") || lang === "en-au") domain = "amazon.com.au";
  else if (tz.includes("Kolkata") || lang === "en-in") domain = "amazon.in";
  else if (tz.includes("Berlin") || lang.startsWith("de")) domain = "amazon.de";
  else if (tz.includes("Paris") || lang.startsWith("fr")) domain = "amazon.fr";

  return `https://www.${domain}/dp/${encodeURIComponent(asin)}`;
}

function getBookAmazonUrl(book) {
  if (!book) return "";
  const safeAmazonUrl = normalizeHttpsUrl(book.Amazon_URL, isAllowedAmazonHost);
  if (safeAmazonUrl) return safeAmazonUrl;
  if (book.Amazon_ASIN) {
    return getAmazonStoreUrl(book.Amazon_ASIN);
  }
  return "";
}

// 5. Owner-Uploaded Seasonal Music Controller (Plays ONLY Your Uploaded MP3)
function setSpeakerVisualState(playing) {
  const btn = document.getElementById("seasonalMusicBtn");
  const iconOff = document.getElementById("iconSpeakerOff");
  const iconOn = document.getElementById("iconSpeakerOn");
  isMusicPlaying = playing;

  if (btn) {
    btn.classList.toggle("playing", playing);
    btn.setAttribute("aria-pressed", String(playing));
  }
  if (iconOff) {
    iconOff.hidden = playing;
    iconOff.style.display = playing ? "none" : "block";
  }
  if (iconOn) {
    iconOn.hidden = !playing;
    iconOn.style.display = playing ? "block" : "none";
  }
}

function toggleSeasonalMusic() {
  const audioEl = document.getElementById("seasonalAudioElement");
  if (!audioEl) return;

  if (isMusicPlaying) {
    audioEl.pause();
    setSpeakerVisualState(false);
    return;
  }

  if (!CONFIG.SEASONAL_MUSIC_FILE) {
    showToast("Upload your MP3 file as 'seasonal-music.mp3' first.");
    return;
  }

  if (!audioEl.getAttribute("src")) {
    audioEl.src = CONFIG.SEASONAL_MUSIC_FILE;
  }
  audioEl.volume = 0.3;

  audioEl
    .play()
    .then(() => {
      setSpeakerVisualState(true);
    })
    .catch(() => {
      setSpeakerVisualState(false);
      showToast("Upload 'seasonal-music.mp3' into your project folder to play music.");
    });
}

function isParentUnlocked() {
  try {
    return localStorage.getItem(STORAGE_KEYS.PARENT_UNLOCKED) === "true";
  } catch {
    return false;
  }
}

// 6. Profile & Parent Unlock State (Non-PII flag only — no plaintext email persisted locally)
function updateParentProfileUI() {
  const unlocked = isParentUnlocked();
  const nameEl = document.getElementById("profileDisplayName");
  const subEl = document.getElementById("profileSubLabel");
  const avatarEl = document.getElementById("profileAvatarInitial");
  const signOutBtn = document.getElementById("parentSignOutBtn");
  const openPrintablesBtn = document.getElementById("openPrintablesBtn");
  const statusMsg = document.getElementById("emailStatusMsg");

  if (unlocked) {
    if (nameEl) nameEl.textContent = "Parent";
    if (subEl) subEl.textContent = "Printables unlocked";
    if (avatarEl) avatarEl.textContent = "P";
    if (signOutBtn) signOutBtn.hidden = false;
    if (openPrintablesBtn) openPrintablesBtn.hidden = false;
    if (statusMsg && !statusMsg.textContent) {
      statusMsg.textContent = "Parent access unlocked on this device.";
    }
  } else {
    if (nameEl) nameEl.textContent = "Profile";
    if (subEl) subEl.textContent = "Sign in with Gmail";
    if (avatarEl) avatarEl.textContent = "P";
    if (signOutBtn) signOutBtn.hidden = true;
    if (openPrintablesBtn) openPrintablesBtn.hidden = true;
    if (statusMsg) statusMsg.textContent = "";
  }
}

function initEntryAndEntitlements() {
  let storedEntry = null;
  try {
    storedEntry = JSON.parse(sessionStorage.getItem(SESSION_ENTRY_KEY) || "null");
  } catch {
    storedEntry = null;
  }

  currentEntryContext = parseEntrySource(window.location.search, storedEntry);
  try {
    sessionStorage.setItem(SESSION_ENTRY_KEY, JSON.stringify(currentEntryContext));
  } catch {
    // Ignore session storage errors
  }

  // Clear unused legacy localStorage entitlement keys and plaintext parent email on startup
  for (const key of LEGACY_ENTITLEMENT_KEYS) {
    try {
      localStorage.removeItem(key);
    } catch {
      // Ignore storage access restrictions
    }
  }
  try {
    localStorage.removeItem(STORAGE_KEYS.LEGACY_PARENT_GMAIL);
    localStorage.removeItem(STORAGE_KEYS.FLASHCARDS_UNLOCKED);
    sessionStorage.removeItem(STORAGE_KEYS.FLASHCARDS_UNLOCKED);
  } catch {
    // Ignore storage access restrictions
  }
  entitlementsMap = {};
}

function getBookAccessMode(bookId) {
  return resolveBookAccess({
    bookId,
    entitlements: entitlementsMap,
    entryContext: currentEntryContext
  });
}

function buildReaderBook(book) {
  const accessMode = getBookAccessMode(book.Book_ID);
  const visiblePages = getVisibleBookPages({
    book,
    accessMode,
    verifiedPages: verifiedPagesCache[book.Book_ID] || null
  });
  const pagesForSpread =
    accessMode === "full"
      ? [...visiblePages]
      : [...visiblePages, { __previewEnd: true }];

  return {
    ...book,
    Pages: pagesForSpread,
    __accessMode: accessMode,
    __visibleCount: visiblePages.length
  };
}

function syncParentsCenterState() {
  const unlocked = isParentUnlocked();
  const entryCard = document.getElementById("parentEntryCard");
  const unlockedState = document.getElementById("parentUnlockedState");
  if (entryCard) entryCard.hidden = unlocked;
  if (unlockedState) unlockedState.hidden = !unlocked;
}

function openParentsCenterFromProfile() {
  switchView("parents");
  syncParentsCenterState();
}

// 7. Update Sidebar "Continue Reading" Card
function updateContinueCard() {
  const card = document.getElementById("continueReadingCard");
  const thumb = document.getElementById("continueBookCover");
  const bar = document.getElementById("continueProgressBar");
  const btn = document.getElementById("continueResumeBtn");
  if (!thumb || !bar || !btn) return;

  if (!allBooks.length) {
    if (card) card.classList.add("is-empty");
    thumb.classList.remove("has-cover");
    thumb.style.background = "";
    thumb.textContent = "Coming Soon";
    bar.style.width = "0%";
    btn.textContent = "Library Coming Soon";
    btn.disabled = true;
    btn.onclick = null;
    thumb.onclick = null;
    return;
  }

  if (card) card.classList.remove("is-empty");
  btn.disabled = false;

  const lastId = localStorage.getItem(STORAGE_KEYS.LAST_BOOK) || allBooks[0].Book_ID;
  const book = allBooks.find((b) => b.Book_ID === lastId) || allBooks[0];
  const progressMap = getSavedJSON(STORAGE_KEYS.PROGRESS, {});
  const savedIdx = progressMap[book.Book_ID] || 0;
  const totalCount = Math.max(1, getVisibleBookPages({
    book,
    accessMode: getBookAccessMode(book.Book_ID),
    verifiedPages: verifiedPagesCache[book.Book_ID] || null
  }).length);
  const pct = savedIdx <= 0 ? 20 : Math.min(100, Math.max(20, Math.round((savedIdx / totalCount) * 100)));

  const safeCoverUrl = normalizeHttpsUrl(book.Cover_URL);
  const safeColor = sanitizeCoverColor(
    book.Cover_Color,
    "linear-gradient(135deg, #c99746 0%, #8f6321 100%)"
  );
  if (safeCoverUrl && isPdfUrl(safeCoverUrl)) {
    thumb.classList.add("has-cover");
    thumb.style.background = safeColor;
    thumb.innerHTML = `<canvas class="shelf-cover-pdf-canvas" data-pdf-cover-url="${escapeHtml(safeCoverUrl)}" aria-label="${escapeHtml(book.Title)}"></canvas>`;
    hydratePdfCoversIn(thumb);
  } else if (safeCoverUrl) {
    thumb.classList.add("has-cover");
    thumb.style.background = "";
    thumb.innerHTML = `<img src="${escapeHtml(safeCoverUrl)}" alt="${escapeHtml(book.Title)}" referrerpolicy="no-referrer" />`;
  } else {
    thumb.classList.remove("has-cover");
    thumb.style.background = safeColor;
    thumb.textContent = book.Title;
  }
  bar.style.width = `${pct}%`;
  btn.textContent = `${book.Title.slice(0, 16)}... ›`;
  btn.onclick = () => openBookReader(book.Book_ID);
  thumb.onclick = () => openBookReader(book.Book_ID);
}

// 8. Render One Series Per 3D Wooden Shelf + 4th Parents Shelf (or Coming Soon for Empty Series / Audio / Activity Pills)
function buildComingSoonShelfCard(seriesName) {
  const safeSeries = escapeHtml(seriesName);
  return `
    <div class="shelf-coming-soon-card" role="status" aria-label="${safeSeries} coming soon">
      <div class="shelf-coming-soon-meta">
        <strong>Coming Soon</strong>
        <span>Upcoming titles in this collection are on the way.</span>
      </div>
      <span class="shelf-coming-soon-badge">Upcoming</span>
    </div>
  `;
}

function hydratePdfCoversIn(rootEl) {
  if (!rootEl) return;
  const canvases = rootEl.querySelectorAll("canvas[data-pdf-cover-url]");
  canvases.forEach((canvas) => {
    const url = canvas.dataset.pdfCoverUrl;
    if (!url || canvas.dataset.pdfHydrated === "true") return;
    canvas.dataset.pdfHydrated = "true";
    const cached = shelfCoverPdfCache.getCachedPageCanvas(url, 1, 260);
    if (cached) {
      blitCanvasTexture(cached, canvas);
      return;
    }
    shelfCoverPdfCache
      .getPageCanvas(url, 1, 260)
      .then((rendered) => {
        if (rendered && canvas.isConnected) {
          blitCanvasTexture(rendered, canvas);
        }
      })
      .catch(() => {
        // leave styled fallback background visible if PDF cover cannot be fetched
      });
  });
}

function buildShelfBookCoverHtml(book, altText = "") {
  const safeCoverUrl = normalizeHttpsUrl(book.Cover_URL);
  const safeColor = sanitizeCoverColor(
    book.Cover_Color,
    "linear-gradient(135deg, #c99746 0%, #8f6321 100%)"
  );
  if (safeCoverUrl && isPdfUrl(safeCoverUrl)) {
    return `<div class="cover-fallback" style="background:${escapeHtml(safeColor)};">
              <canvas class="shelf-cover-pdf-canvas" data-pdf-cover-url="${escapeHtml(safeCoverUrl)}" aria-label="${escapeHtml(altText)}"></canvas>
            </div>`;
  }
  if (safeCoverUrl) {
    return `<img src="${escapeHtml(safeCoverUrl)}" alt="${escapeHtml(altText)}" loading="lazy" referrerpolicy="no-referrer" />`;
  }
  return `<div class="cover-fallback" style="background:${escapeHtml(safeColor)};">
            <span>${escapeHtml(book.Title)}</span>
            ${book.Author ? `<small style="font-family:inherit;font-weight:500;opacity:0.9;">${escapeHtml(book.Author)}</small>` : `<small style="font-family:inherit;font-weight:500;opacity:0.85;">VITANOVA</small>`}
          </div>`;
}

function buildShelfBackdropHtml(booksList) {
  const seriesMap = groupBooksBySeries(booksList, DEFAULT_SERIES, "");

  const blocks = [];
  seriesMap.forEach((books, seriesName) => {
    if (books.length === 0) return;
    const safeSeries = escapeHtml(seriesName);
    const contentHtml = `<div class="books-row">${books
      .map(
        (book) => `
            <div class="book-item">
              <div class="cover-frame">
                ${buildShelfBookCoverHtml(book, "")}
              </div>
              <div class="book-actions-row">
                <span class="btn-mini-read">Read Sample</span>
              </div>
            </div>
          `
      )
      .join("")}</div>`;

    blocks.push(`
      <div class="shelf-block">
        <div class="shelf-header">
          <h2 class="shelf-title">${safeSeries}</h2>
          <span class="shelf-link-btn shelf-link-muted">Full shelf &rarr;</span>
        </div>
        ${contentHtml}
        <div class="wood-ledge" aria-hidden="true"></div>
      </div>
    `);
  });

  return `<div class="shelves-stack">${blocks.join("")}</div>`;
}

function renderShelves() {
  const container = document.getElementById("shelvesContainer");
  if (!container) return;

  if (activeFilter === "audio" || activeFilter === "printables") {
    const isAudio = activeFilter === "audio";
    const pillLabel = isAudio ? "Audio Books" : "Activity Sheets";
    const descText = isAudio
      ? "Studio-voiced stories, playful sound effects, and read-along editions are in production."
      : "Printable coloring sheets, puzzle packs, and classroom activities are launching shortly.";

    container.innerHTML = `
      <div id="filterComingSoonStage" class="coming-soon-stage" data-filter-coming-soon="${escapeHtml(activeFilter)}">
        <div class="coming-soon-backdrop" aria-hidden="true">
          ${buildShelfBackdropHtml(allBooks.slice(0, 4))}
        </div>
        <div class="coming-soon-overlay">
          <div class="coming-soon-glow-card">
            <span class="coming-soon-pill">${pillLabel}</span>
            <h2 class="glowing-coming-soon-text">Coming Soon</h2>
            <p>${descText}</p>
          </div>
        </div>
      </div>
    `;
    return;
  }

  const seriesMap = groupBooksBySeries(allBooks, DEFAULT_SERIES, searchQuery);
  const visibleSeries = Array.from(seriesMap.entries()).filter(([, books]) => books.length > 0);

  if (searchQuery && visibleSeries.length === 0) {
    container.innerHTML = `<p style="color:var(--text-secondary);">No books matched your search. Try another title or series.</p>`;
    return;
  }

  container.innerHTML = "";

  visibleSeries.forEach(([seriesName, books]) => {
    const safeSeries = escapeHtml(seriesName);
    const shelfSection = document.createElement("div");
    shelfSection.className = "shelf-block";
    shelfSection.dataset.seriesName = seriesName;

    const booksHtml = books
      .map((book) => {
        const safeId = escapeHtml(book.Book_ID);
        const safeTitle = escapeHtml(book.Title);
        return `
        <article class="book-item" data-book-id="${safeId}">
          <button class="cover-frame" type="button" data-open-book="${safeId}" aria-label="Read ${safeTitle}">
            ${buildShelfBookCoverHtml(book, book.Title)}
          </button>
          <div class="book-actions-row">
            <button class="btn-mini-read" type="button" data-open-book="${safeId}">${getBookAccessMode(book.Book_ID) === "full" ? "Read Full" : "Read Sample"}</button>
          </div>
        </article>
      `;
      })
      .join("");

    shelfSection.innerHTML = `
      <div class="shelf-header">
        <h2 class="shelf-title">${safeSeries}</h2>
        <button class="shelf-link-btn" type="button" data-open-series="${safeSeries}">Full shelf &rarr;</button>
      </div>
      <div class="books-row">${booksHtml}</div>
      <div class="wood-ledge" aria-hidden="true"></div>
    `;

    container.appendChild(shelfSection);
  });

  // 4th Shelf: Activity & Printables (Parents Only)
  const parentsShelf = document.createElement("div");
  parentsShelf.className = "shelf-block";
  parentsShelf.innerHTML = `
    <div class="shelf-header">
      <h2 class="shelf-title">Activity &amp; Printables (Parents Only)</h2>
      <span class="shelf-link-btn">COPPA Protected</span>
    </div>
    <button class="parents-shelf-card" id="homeParentsShelfBtn" type="button">
      <div class="parents-shelf-info">
        <strong>Parents' Center: Free 20 Printable Activity Sheets</strong>
        <span>Coloring pages, seasonal riddles, and puzzle packs for home or classroom use.</span>
      </div>
      <span class="lock-pill">🔒 Parental Gate</span>
    </button>
    <div class="wood-ledge" aria-hidden="true"></div>
  `;
  container.appendChild(parentsShelf);

  const shelfCardBtn = document.getElementById("homeParentsShelfBtn");
  if (shelfCardBtn) {
    shelfCardBtn.addEventListener("click", openParentsCenterFromProfile);
  }
  // hydratePdfCoversIn(container);
}

// Dedicated Single-Series Landing View (Opened via "Full shelf ->")
function openSeriesView(seriesName) {
  const seriesBooks = allBooks.filter((b) => b.Series === seriesName);
  const headingEl = document.getElementById("singleSeriesHeading");
  const subEl = document.getElementById("singleSeriesSub");
  const container = document.getElementById("singleSeriesShelfContainer");
  if (!container) return;

  if (headingEl) headingEl.textContent = seriesName;
  if (subEl) {
    subEl.textContent = seriesBooks.length
      ? `${seriesBooks.length} ${seriesBooks.length === 1 ? "book" : "books"} in this series`
      : "Upcoming titles in this series are coming soon.";
  }

  if (seriesBooks.length === 0) {
    container.innerHTML = `
      <div class="shelf-block">
        ${buildComingSoonShelfCard(seriesName)}
        <div class="wood-ledge" aria-hidden="true"></div>
      </div>
    `;
  } else {
    const booksHtml = seriesBooks
      .map((book) => {
        const safeId = escapeHtml(book.Book_ID);
        const safeTitle = escapeHtml(book.Title);
        return `
        <article class="book-item" data-book-id="${safeId}">
          <button class="cover-frame" type="button" data-open-book="${safeId}" aria-label="Read ${safeTitle}">
            ${buildShelfBookCoverHtml(book, book.Title)}
          </button>
          <div class="book-actions-row">
            <button class="btn-mini-read" type="button" data-open-book="${safeId}">${getBookAccessMode(book.Book_ID) === "full" ? "Read Full" : "Read Sample"}</button>
          </div>
        </article>
      `;
      })
      .join("");

    container.innerHTML = `
      <div class="shelf-block">
        <div class="single-series-grid-row">${booksHtml}</div>
        <div class="wood-ledge" aria-hidden="true"></div>
      </div>
    `;
  }

  hydratePdfCoversIn(container);
  switchView("series");
  window.scrollTo({ top: 0, behavior: "smooth" });
}

// 9. Render Audio Companion & Printables Views
function renderSecondaryViews() {
  const audioGrid = document.getElementById("audioGrid");
  const printablesGrid = document.getElementById("printablesGrid");

  if (audioGrid) {
    audioGrid.innerHTML = allBooks
      .filter((b) => b.Has_Audio)
      .map(
        (b) => `
        <div class="catalog-card">
          <span class="series-tag">${escapeHtml(b.Series)}</span>
          <h3>${escapeHtml(b.Title)}</h3>
          <p>Read-along edition with illustrated preview pages.</p>
          <button class="btn-primary" type="button" data-open-book="${escapeHtml(b.Book_ID)}">Read Sample</button>
        </div>
      `
      )
      .join("");
  }

  if (printablesGrid) {
    printablesGrid.innerHTML = allBooks
      .filter((b) => b.Has_Printable)
      .map(
        (b) => `
        <div class="catalog-card">
          <span class="series-tag">Parent Printable Pack</span>
          <h3>${escapeHtml(b.Title)} — Activity Sheets</h3>
          <p>Includes coloring pages, riddles, and printable puzzles (PDF).</p>
          <button class="btn-outline" type="button" data-download-pack="${escapeHtml(b.Title)}">Download PDF (Parents)</button>
        </div>
      `
      )
      .join("");
  }
}

// 10. Luxury Book Opening + Hand-Drag & Breeze Wave-Curl Page-Flip Reader
function replayLuxuryBookOpenAnimation() {
  const dialog = document.querySelector("#readerModal .reader-dialog");
  if (!dialog) return;
  dialog.style.animation = "none";
  void dialog.offsetWidth;
  dialog.style.animation = "";
}

const readerPdfCache = new PdfBookTextureCache({ maxCachedPages: 14 });
let readerPdfErrorMsg = "";

function playFlipSound() {
  pageFlipSound.play();
}

function getBookSpread() {
  if (bookSpread) return bookSpread;
  const container = document.getElementById("bookPagesContainer");
  if (!container) return null;

  bookSpread = new LuxuryBookSpread({
    container,
    stageEl: document.querySelector(".reader-stage"),
    renderLeafHtml: buildLeafHtml,
    mountLeafNode: buildReaderLeafNode,
    hasCover: true,
    onPrepareTurn: (cur, next) => {
      if (bookSpread?.book?.__isPdfBook && bookSpread.book.__pdfUrl) {
        const targetPage = Math.max(1, next);
        readerPdfCache.prefetchNeighbors(
          bookSpread.book.__pdfUrl,
          targetPage,
          bookSpread.getPageWidth(),
          readerPdfCache.sessionId
        );
      }
    },
    onFlipStart: () => {
      playFlipSound();
    },
    onPageCommit: (committedIdx) => {
      currentPageIndex = committedIdx;
      if (bookSpread?.book?.__isPdfBook && bookSpread.book.__pdfUrl) {
        readerPdfCache.prefetchNeighbors(
          bookSpread.book.__pdfUrl,
          Math.max(1, committedIdx),
          bookSpread.getPageWidth(),
          readerPdfCache.sessionId
        );
      }
      syncReaderControlsUI();
    }
  });
  return bookSpread;
}

function syncReaderControlsUI() {
  if (!currentBook) return;
  const spread = getBookSpread();
  const isSinglePage = spread ? spread.isSinglePage() : window.innerWidth <= 1024;
  const indicator = document.getElementById("pageIndicator");
  const readerBook = spread && spread.book ? spread.book : buildReaderBook(currentBook);
  const visibleCount = readerBook.__visibleCount || readerBook.Pages.length;
  const accessMode = readerBook.__accessMode || getBookAccessMode(currentBook.Book_ID);

  if (indicator) {
    if (currentPageIndex === 0) {
      indicator.textContent = "Front Cover";
    } else if (readerBook.__pdfLoading && !readerBook.__pdfReady) {
      indicator.textContent = "Loading sample pages...";
    } else if (currentPageIndex > visibleCount) {
      indicator.textContent = accessMode === "full" ? "Back Cover" : "End of Preview";
    } else if (isSinglePage) {
      indicator.textContent = `Page ${currentPageIndex} of ${visibleCount}`;
    } else {
      const leftPageNum = currentPageIndex % 2 === 1 ? currentPageIndex : currentPageIndex - 1;
      const rightPageNum = Math.min(leftPageNum + 1, visibleCount);
      indicator.textContent =
        leftPageNum === rightPageNum
          ? `Page ${leftPageNum} of ${visibleCount}`
          : `Pages ${leftPageNum}–${rightPageNum} of ${visibleCount}`;
    }
  }

  const prevBtn = document.getElementById("prevPageBtn");
  const nextBtn = document.getElementById("nextPageBtn");
  const canPrev = spread ? spread.canTurn(-1) : currentPageIndex > 0;
  const canNext = spread ? spread.canTurn(1) : currentPageIndex < readerBook.Pages.length;

  if (prevBtn) {
    prevBtn.classList.toggle("is-edge", !canPrev);
    prevBtn.setAttribute("aria-disabled", String(!canPrev));
  }
  if (nextBtn) {
    nextBtn.classList.toggle("is-edge", !canNext);
    nextBtn.setAttribute("aria-disabled", String(!canNext));
  }

  const unlockBtn = document.getElementById("unlockEditionBtn");
  if (unlockBtn) {
    unlockBtn.hidden = true;
  }
  syncFlashcardsGateUI();

  const progress = getSavedJSON(STORAGE_KEYS.PROGRESS, {});
  progress[currentBook.Book_ID] = currentPageIndex;
  setSavedJSON(STORAGE_KEYS.PROGRESS, progress);

  updateContinueCard();
  updateReactionUI();
}

function getBookPreviewPdfUrl(book) {
  if (!book) return "";
  return normalizeHttpsUrl(
    book.preview_pdf_url || book.Preview_PDF_URL || book.PDF_URL,
    TRUSTED_CONTENT_HOSTS
  );
}

function buildStyledCoverElement(book) {
  const safeTitle = escapeHtml(book.Title);
  const safeSeries = escapeHtml(book.Series);
  const safeAuthor = escapeHtml(book.Author || "");
  const safeColor = sanitizeCoverColor(
    book.Cover_Color,
    "linear-gradient(135deg, #c99746 0%, #8f6321 100%)"
  );
  const el = document.createElement("div");
  el.className = "page-leaf cover-leaf";
  el.style.background = safeColor;
  el.innerHTML = `
    <div class="cover-leaf-inner">
      <span class="cover-leaf-series">${safeSeries}</span>
      <div>
        <h3 class="cover-leaf-title">${safeTitle}</h3>
        ${safeAuthor ? `<p class="cover-leaf-author">${safeAuthor}</p>` : ""}
      </div>
      <div class="cover-leaf-footer">
        <span class="cover-leaf-brand">VITANOVA</span>
        <span class="cover-leaf-hint">Turn page &rsaquo;</span>
      </div>
    </div>
  `;
  return el;
}

function buildCoverLeafNode(book, options = {}) {
  const safeCoverUrl = normalizeHttpsUrl(book.Cover_URL);
  const isSlice = Boolean(options.isTurningSlice && options.sliceCount > 1);
  const sliceInfo = isSlice ? { index: options.sliceIndex, count: options.sliceCount } : null;
  const pageWidth = getBookSpread()?.getPageWidth() || 460;

  // PDF cover_url: render page 1 via pdf.js into cover slot (with slice support for turning leaf)
  if (safeCoverUrl && isPdfUrl(safeCoverUrl)) {
    const cachedCover = readerPdfCache.getCachedPageCanvas(safeCoverUrl, 1, pageWidth);
    const leafEl = document.createElement("div");
    leafEl.className = "page-leaf cover-leaf cover-leaf-art";

    const canvasEl = document.createElement("canvas");
    canvasEl.className = `pdf-cover-canvas${isSlice ? " is-slice" : ""}`;
    canvasEl.setAttribute("aria-label", `${book.Title} front cover`);

    if (cachedCover) {
      blitCanvasTexture(cachedCover, canvasEl, sliceInfo);
      if (isSlice) leafEl.dataset.sliceExact = "true";
      leafEl.appendChild(canvasEl);
      return leafEl;
    }

    if (isSlice) {
      // Fall back cleanly to styled cover slice while PDF cover finishes loading
      return buildStyledCoverElement(book);
    }

    const overlay = document.createElement("div");
    overlay.className = "pdf-page-overlay";
    overlay.innerHTML = `<div class="pdf-page-spinner" aria-hidden="true"></div><span>Loading cover...</span>`;
    leafEl.appendChild(canvasEl);
    leafEl.appendChild(overlay);

    const sessionId = readerPdfCache.sessionId;
    readerPdfCache
      .getPageCanvas(safeCoverUrl, 1, pageWidth, sessionId)
      .then((rendered) => {
        if (sessionId !== readerPdfCache.sessionId || !canvasEl.isConnected) return;
        if (rendered) {
          blitCanvasTexture(rendered, canvasEl);
          overlay.hidden = true;
        }
      })
      .catch(() => {
        if (sessionId !== readerPdfCache.sessionId || !leafEl.isConnected) return;
        const fallback = buildStyledCoverElement(book);
        leafEl.replaceWith(fallback);
      });

    return leafEl;
  }

  // Image cover_url (with graceful fallback to styled title/author card if image fails)
  if (safeCoverUrl) {
    const leafEl = document.createElement("div");
    leafEl.className = "page-leaf cover-leaf cover-leaf-art";
    const img = document.createElement("img");
    img.className = "reader-cover-img";
    img.src = safeCoverUrl;
    img.alt = `${book.Title} front cover`;
    img.setAttribute("referrerpolicy", "no-referrer");
    img.addEventListener("error", () => {
      if (!leafEl.isConnected) return;
      leafEl.replaceWith(buildStyledCoverElement(book));
    });
    leafEl.appendChild(img);
    return leafEl;
  }

  // Empty cover_url: styled cover card derived from title/author
  return buildStyledCoverElement(book);
}

function buildReaderLeafNode(book, leafIdx, options = {}) {
  if (leafIdx === 0) {
    return buildCoverLeafNode(book, options);
  }

  if (!book.__isPdfBook) {
    return null; // delegate non-PDF inline books to buildLeafHtml
  }

  const pageIdx = leafIdx - 1;
  const visibleCount = book.__visibleCount || 0;
  const isSlice = Boolean(options.isTurningSlice && options.sliceCount > 1);
  const sliceInfo = isSlice ? { index: options.sliceIndex, count: options.sliceCount } : null;

  // Back Cover / End of Preview or extra endpaper
  if (pageIdx >= visibleCount) {
    if (pageIdx === visibleCount && book.__pdfError) {
      const errLeaf = document.createElement("div");
      errLeaf.className = "page-leaf locked-leaf";
      errLeaf.innerHTML = `
        <h3>Sample Unavailable</h3>
        <p>${escapeHtml(readerPdfErrorMsg || "Could not load this sample PDF right now.")}</p>
        <button class="btn-outline" type="button" data-retry-reader-pdf="true">Try Again</button>
      `;
      return errLeaf;
    }
    const wrapper = document.createElement("div");
    wrapper.innerHTML = buildLeafHtml(book, leafIdx);
    return wrapper.firstElementChild || wrapper;
  }

  const pageNum = leafIdx; // PDF pages are 1-based: leafIdx 1 -> PDF page 1
  const pageWidth = getBookSpread()?.getPageWidth() || 460;
  const cached = readerPdfCache.getCachedPageCanvas(book.__pdfUrl, pageNum, pageWidth);

  const leafEl = document.createElement("div");
  leafEl.className = "page-leaf pdf-page-leaf";

  const canvasEl = document.createElement("canvas");
  canvasEl.className = `pdf-page-canvas${isSlice ? " is-slice" : ""}`;
  canvasEl.setAttribute("aria-label", `Page ${pageNum} of ${visibleCount}`);

  if (cached) {
    blitCanvasTexture(cached, canvasEl, sliceInfo);
    if (isSlice) leafEl.dataset.sliceExact = "true";
    leafEl.appendChild(canvasEl);
    return leafEl;
  }

  if (isSlice) {
    leafEl.dataset.sliceExact = "true";
    const placeholder = document.createElement("div");
    placeholder.className = "pdf-page-overlay";
    placeholder.innerHTML = `<div class="pdf-page-spinner" aria-hidden="true"></div>`;
    leafEl.appendChild(placeholder);
    return leafEl;
  }

  const overlay = document.createElement("div");
  overlay.className = "pdf-page-overlay";
  overlay.innerHTML = `
    <div class="pdf-page-spinner" aria-hidden="true"></div>
    <span>Loading page ${pageNum}...</span>
  `;
  leafEl.appendChild(canvasEl);
  leafEl.appendChild(overlay);

  const sessionId = readerPdfCache.sessionId;
  if (book.__pdfUrl && book.__pdfReady) {
    readerPdfCache
      .getPageCanvas(book.__pdfUrl, pageNum, pageWidth, sessionId)
      .then((rendered) => {
        if (sessionId !== readerPdfCache.sessionId || !canvasEl.isConnected) return;
        if (rendered) {
          blitCanvasTexture(rendered, canvasEl);
          overlay.hidden = true;
        }
      })
      .catch(() => {
        if (sessionId !== readerPdfCache.sessionId || !overlay.isConnected) return;
        overlay.innerHTML = `<span>Could not render page ${pageNum}.</span>`;
      });
  }

  return leafEl;
}

function buildPdfReaderBook(book, safePdfUrl, numPages = 1, aspectRatio = 6 / 9, ready = false, failed = false) {
  const accessMode = getBookAccessMode(book.Book_ID);
  const safeCount = Math.max(1, numPages);
  const pages = Array.from({ length: safeCount }, (_, i) => ({ __pdfPage: i + 1 }));
  pages.push({ __previewEnd: true });

  return {
    ...book,
    Trim_Size: `${aspectRatio.toFixed(4)}x1`,
    Pages: pages,
    __isPdfBook: true,
    __pdfUrl: safePdfUrl,
    __pdfReady: ready,
    __pdfLoading: !ready && !failed,
    __pdfError: failed,
    __accessMode: accessMode,
    __visibleCount: safeCount
  };
}

async function initPdfReaderForBook(book, safePdfUrl) {
  readerPdfErrorMsg = "";
  const sessionId = readerPdfCache.bumpSession();
  const spread = getBookSpread();

  // Mount index 0 (Front Cover) IMMEDIATELY before PDF finishes downloading
  const initialReaderBook = buildPdfReaderBook(book, safePdfUrl, 1, 6 / 9, false, false);
  currentPageIndex = 0;
  if (spread) {
    spread.setBook(initialReaderBook, 0);
  }
  syncReaderControlsUI();

  // Preload PDF cover if cover_url points to a PDF
  const safeCoverUrl = normalizeHttpsUrl(book.Cover_URL);
  if (safeCoverUrl && isPdfUrl(safeCoverUrl)) {
    readerPdfCache.getPageCanvas(safeCoverUrl, 1, spread?.getPageWidth() || 460, sessionId).catch(() => {});
  }

  try {
    const record = await readerPdfCache.loadDocument(safePdfUrl, sessionId);
    if (sessionId !== readerPdfCache.sessionId || !currentBook || currentBook.Book_ID !== book.Book_ID) {
      return;
    }

    const readyReaderBook = buildPdfReaderBook(
      book,
      safePdfUrl,
      record.numPages,
      record.aspectRatio,
      true,
      false
    );

    // Preserve user's position if they already flipped during load; otherwise stay on Front Cover (index 0)
    const keepIdx = spread ? spread.currentIndex : 0;
    if (spread) {
      if (spread.activeAnim || spread.dragState) {
        spread.book = readyReaderBook;
        spread.updateStackThickness(keepIdx);
      } else {
        spread.setBook(readyReaderBook, keepIdx);
        currentPageIndex = spread.currentIndex;
      }
      readerPdfCache.prefetchNeighbors(
        safePdfUrl,
        Math.max(1, keepIdx),
        spread.getPageWidth(),
        sessionId
      );
    }

    syncReaderControlsUI();
  } catch (err) {
    if (sessionId !== readerPdfCache.sessionId || err?.message === "PDF load cancelled") return;
    readerPdfErrorMsg = "Could not load this sample PDF right now.";
    const failedBook = buildPdfReaderBook(book, safePdfUrl, 1, 6 / 9, false, true);
    if (spread) {
      spread.setBook(failedBook, spread.currentIndex || 0);
      currentPageIndex = spread.currentIndex;
    }
    syncReaderControlsUI();
  }
}

function isFlashcardsUnlockedForBook(bookOrId) {
  const book =
    bookOrId && typeof bookOrId === "object"
      ? bookOrId
      : (currentBook && currentBook.Book_ID === bookOrId ? currentBook : null) ||
        allBooks.find((b) => b.Book_ID === bookOrId);
  if (!book) return false;

  const expectedCode = String(book.edition_code || "").trim();
  if (!expectedCode) return false;

  const enteredVerified = verifiedEditionCodes[book.Book_ID];
  if (!enteredVerified) return false;

  return verifyEditionCodeMatch(enteredVerified, expectedCode);
}

function getFlashcardsDeck() {
  if (flashcardsDeck) return flashcardsDeck;
  const host = document.getElementById("flashcardsStage");
  if (!host) return null;
  flashcardsDeck = new FlashcardDeckController({
    container: host,
    onExit: () => setReaderMode("book")
  });
  return flashcardsDeck;
}

function bookHasFlashcardsGate(book) {
  if (!book) return false;
  return Boolean(String(book.edition_code || "").trim());
}

function resetEditionGateState(bookId = "") {
  editionGateState.bookId = bookId || "";
  editionGateState.draft = "";
  editionGateState.error = "";
  syncEditionGateInputsAndErrors();
}

function syncEditionGateInputsAndErrors({ excludeEl = null } = {}) {
  const activeBookId = currentBook ? currentBook.Book_ID : editionGateState.bookId;
  const draft = editionGateState.bookId === activeBookId ? editionGateState.draft : "";
  const error = editionGateState.bookId === activeBookId ? editionGateState.error : "";

  const topInput = document.getElementById("editionGateInput");
  const topErr = document.getElementById("editionGateError");
  if (topInput && topInput !== excludeEl && topInput.value !== draft) {
    topInput.value = draft;
  }
  if (topErr) {
    topErr.textContent = error || EDITION_CODE_MISMATCH_MSG;
    topErr.hidden = !error;
  }

  document.querySelectorAll("[data-fc-end-input]").forEach((el) => {
    if (el !== excludeEl && el.value !== draft) {
      el.value = draft;
    }
  });
  document.querySelectorAll("[data-fc-end-error]").forEach((el) => {
    el.textContent = error || EDITION_CODE_MISMATCH_MSG;
    el.hidden = !error;
  });

  const modalInput = document.getElementById("unlockCodeInput");
  const modalErr = document.getElementById("unlockErrorMsg");
  if (modalInput && modalInput !== excludeEl && modalInput.value !== draft) {
    modalInput.value = draft;
  }
  if (modalErr) {
    modalErr.textContent = error || EDITION_CODE_MISMATCH_MSG;
    modalErr.hidden = !error;
  }
}

function submitFlashcardsEditionCode(bookId, rawCode) {
  const book =
    (currentBook && currentBook.Book_ID === bookId ? currentBook : null) ||
    allBooks.find((b) => b.Book_ID === bookId);
  if (!book) {
    return { ok: false, message: EDITION_CODE_MISMATCH_MSG };
  }

  editionGateState.bookId = book.Book_ID;
  editionGateState.draft = String(rawCode ?? "");
  trackAnalyticsEvent("edition_unlock_attempt", {
    book_id: book.book_id || book.id || book.Book_ID,
    amazonUrl: getBookAmazonUrl(book)
  });

  const expectedCode = String(book.edition_code || "").trim();
  if (!expectedCode) {
    delete verifiedEditionCodes[book.Book_ID];
    editionGateState.error = EDITION_CODE_MISSING_MSG;
    syncEditionGateInputsAndErrors();
    return { ok: false, message: EDITION_CODE_MISSING_MSG };
  }

  if (!verifyEditionCodeMatch(rawCode, expectedCode)) {
    delete verifiedEditionCodes[book.Book_ID];
    editionGateState.error = EDITION_CODE_MISMATCH_MSG;
    syncEditionGateInputsAndErrors();
    return { ok: false, message: EDITION_CODE_MISMATCH_MSG };
  }

  editionGateState.draft = "";
  editionGateState.error = "";
  verifiedEditionCodes[book.Book_ID] = String(rawCode ?? "").trim().toLowerCase();
  syncEditionGateInputsAndErrors();

  if (currentBook && currentBook.Book_ID === book.Book_ID) {
    const spread = getBookSpread();
    if (spread && !spread.activeAnim && !spread.dragState) {
      spread.refreshCurrentSpread();
    }
    openBonusFlashcardsForBook(book);
  }
  return { ok: true };
}

function syncFlashcardsGateUI() {
  const gateBar = document.getElementById("editionGateBar");
  const openBtn = document.getElementById("openFlashcardsBtn");
  const book = currentBook;
  if (!book) {
    if (gateBar) gateBar.hidden = true;
    if (openBtn) openBtn.hidden = true;
    return;
  }

  const unlocked = isFlashcardsUnlockedForBook(book.Book_ID);

  if (!bookHasFlashcardsGate(book)) {
    if (gateBar) gateBar.hidden = true;
    if (openBtn) openBtn.hidden = true;
    return;
  }

  if (gateBar) {
    gateBar.hidden = unlocked || readerMode === "flashcards";
  }

  if (openBtn) {
    openBtn.hidden = !unlocked || readerMode === "flashcards";
  }
  syncEditionGateInputsAndErrors();
}

function setReaderMode(mode) {
  readerMode = mode === "flashcards" ? "flashcards" : "book";
  const bookStage = document.getElementById("readerBookStage");
  const fcStage = document.getElementById("flashcardsStage");
  const indicator = document.getElementById("pageIndicator");
  const reactionStrip = document.querySelector("#readerModal .reaction-strip");

  if (readerMode === "flashcards") {
    getBookSpread()?.cancelAllMotion();
    if (bookStage) bookStage.hidden = true;
    if (fcStage) fcStage.hidden = false;
    if (indicator) indicator.hidden = true;
    if (reactionStrip) reactionStrip.hidden = true;
  } else {
    flashcardsDeck?.cancelMotion();
    if (fcStage) fcStage.hidden = true;
    if (bookStage) bookStage.hidden = false;
    if (indicator) indicator.hidden = false;
    if (reactionStrip && currentBook) {
      reactionStrip.hidden = Boolean(getBookPreviewPdfUrl(currentBook));
    }
    if (currentBook) {
      getBookSpread()?.refreshCurrentSpread();
    }
  }

  syncFlashcardsGateUI();
}

async function openBonusFlashcardsForBook(book) {
  if (!book) return;
  // Strictly refuse to open flashcards without a matching non-empty book.edition_code
  if (!isFlashcardsUnlockedForBook(book)) {
    syncFlashcardsGateUI();
    return;
  }
  const bookId = book.Book_ID;
  const url = normalizeHttpsUrl(book.flashcards_url, TRUSTED_CONTENT_HOSTS);
  const deck = getFlashcardsDeck();
  if (!deck) return;

  // Synthesized Web Audio flip/swipe sound ONLY (no external files, no preloading)
  setReaderMode("flashcards");

  if (Array.isArray(flashcardsCache[bookId]) && flashcardsCache[bookId].length > 0) {
    deck.setCards(flashcardsCache[bookId]);
    trackAnalyticsEvent("flashcards_loaded", {
      book_id: book.book_id || book.id || bookId,
      amazonUrl: getBookAmazonUrl(book)
    });
    return;
  }

  if (!url) {
    deck.showError("No bonus flashcards are linked to this book yet.");
    return;
  }

  deck.showLoading("Loading bonus flashcards...");
  try {
    const cards = await fetchFlashcards(url);
    if (!currentBook || currentBook.Book_ID !== bookId || readerMode !== "flashcards") return;
    flashcardsCache[bookId] = cards;
    deck.setCards(cards);
    trackAnalyticsEvent("flashcards_loaded", {
      book_id: book.book_id || book.id || bookId,
      amazonUrl: getBookAmazonUrl(book)
    });
  } catch (err) {
    if (!currentBook || currentBook.Book_ID !== bookId || readerMode !== "flashcards") return;
    deck.showError(
      err && err.message ? err.message : "Could not load bonus flashcards right now.",
      () => openBonusFlashcardsForBook(book)
    );
  }
}

function closeBookReader() {
  getBookSpread()?.cancelAllMotion();
  flashcardsDeck?.cancelMotion();
  readerMode = "book";
  readerPdfCache.destroy();
  readerPdfErrorMsg = "";
  const fcStage = document.getElementById("flashcardsStage");
  const bookStage = document.getElementById("readerBookStage");
  const indicator = document.getElementById("pageIndicator");
  const gateErr = document.getElementById("editionGateError");
  if (fcStage) fcStage.hidden = true;
  if (bookStage) bookStage.hidden = false;
  if (indicator) indicator.hidden = false;
  if (gateErr) gateErr.hidden = true;
  const modal = document.getElementById("readerModal");
  if (modal) modal.hidden = true;
}

function openBookReader(bookId) {
  const book = allBooks.find((b) => b.Book_ID === bookId);
  if (!book) return;

  currentBook = book;
  localStorage.setItem(STORAGE_KEYS.LAST_BOOK, book.Book_ID);
  trackAnalyticsEvent("book_open", {
    book_id: book.book_id || book.id || book.Book_ID,
    amazonUrl: getBookAmazonUrl(book)
  });

  // Always start in Book mode (index 0 Front Cover) and clear previous gate input/error
  flashcardsDeck?.cancelMotion();
  readerMode = "book";
  const fcStage = document.getElementById("flashcardsStage");
  const bookStage = document.getElementById("readerBookStage");
  const indicator = document.getElementById("pageIndicator");
  if (fcStage) fcStage.hidden = true;
  if (bookStage) bookStage.hidden = false;
  if (indicator) indicator.hidden = false;
  resetEditionGateState(book.Book_ID);

  document.getElementById("readerSeriesLabel").textContent = book.Series;
  document.getElementById("readerBookTitle").textContent = book.Title;

  const buyBtn = document.getElementById("buyBookBtn");
  if (buyBtn) {
    const amazonHref = getBookAmazonUrl(book);
    buyBtn.hidden = false;
    if (amazonHref) {
      buyBtn.href = amazonHref;
      buyBtn.classList.remove("is-disabled");
      buyBtn.removeAttribute("aria-disabled");
      buyBtn.removeAttribute("title");
    } else {
      buyBtn.href = "#";
      buyBtn.classList.add("is-disabled");
      buyBtn.setAttribute("aria-disabled", "true");
      buyBtn.title = "Amazon link coming soon";
    }
  }

  const safePdfUrl = getBookPreviewPdfUrl(book);
  const reactionStrip = document.querySelector("#readerModal .reaction-strip");
  document.getElementById("readerModal").hidden = false;
  pageFlipSound.preload();

  if (safePdfUrl) {
    if (reactionStrip) reactionStrip.hidden = true;
    initPdfReaderForBook(book, safePdfUrl);
    replayLuxuryBookOpenAnimation();
    return;
  }

  readerPdfCache.destroy();
  if (reactionStrip) reactionStrip.hidden = false;

  const readerBook = buildReaderBook(book);
  // Always open on index 0 (Front Cover)
  currentPageIndex = 0;

  const spread = getBookSpread();
  if (spread) {
    spread.setBook(readerBook, 0);
    currentPageIndex = spread.currentIndex;
  }

  syncReaderControlsUI();
  replayLuxuryBookOpenAnimation();
}

function isBookUnlocked(bookId) {
  return getBookAccessMode(bookId) === "full";
}

function openUnlockCodeModal(bookId) {
  const book = allBooks.find((b) => b.Book_ID === bookId);
  if (!book) return;
  if (isFlashcardsUnlockedForBook(book.Book_ID)) {
    if (!currentBook || currentBook.Book_ID !== book.Book_ID) {
      openBookReader(book.Book_ID);
    }
    openBonusFlashcardsForBook(book);
    return;
  }

  unlockTargetBookId = book.Book_ID;
  editionGateState.bookId = book.Book_ID;
  editionGateState.error = "";

  const desc = document.getElementById("unlockBookDesc");
  const input = document.getElementById("unlockCodeInput");
  if (desc) {
    desc.textContent = `Enter the edition code from "${book.Title}" to unlock Bonus Flashcards on this device.`;
  }
  syncEditionGateInputsAndErrors();
  const modal = document.getElementById("unlockCodeModal");
  if (modal) modal.hidden = false;
  if (input) input.focus();
}

function buildLeafHtml(book, leafIdx) {
  const safeTitle = escapeHtml(book.Title);
  const safeSeries = escapeHtml(book.Series);
  const safeId = escapeHtml(book.Book_ID);

  if (leafIdx === 0) {
    const safeCoverUrl = normalizeHttpsUrl(book.Cover_URL);
    if (safeCoverUrl) {
      return `
        <div class="page-leaf cover-leaf cover-leaf-art">
          <img class="reader-cover-img" src="${escapeHtml(safeCoverUrl)}" alt="${safeTitle} front cover" referrerpolicy="no-referrer" />
        </div>
      `;
    }
    const safeColor = sanitizeCoverColor(
      book.Cover_Color,
      "linear-gradient(135deg, #c99746 0%, #8f6321 100%)"
    );
    const safeAuthor = escapeHtml(book.Author || "");
    return `
      <div class="page-leaf cover-leaf" style="background:${escapeHtml(safeColor)};">
        <div class="cover-leaf-inner">
          <span class="cover-leaf-series">${safeSeries}</span>
          <div>
            <h3 class="cover-leaf-title">${safeTitle}</h3>
            ${safeAuthor ? `<p class="cover-leaf-author">${safeAuthor}</p>` : ""}
          </div>
          <div class="cover-leaf-footer">
            <span class="cover-leaf-brand">VITANOVA</span>
            <span class="cover-leaf-hint">Turn page &rsaquo;</span>
          </div>
        </div>
      </div>
    `;
  }

  const pageIdx = leafIdx - 1;
  const visibleCount = book.__visibleCount ?? book.Pages.length;
  const accessMode = book.__accessMode || getBookAccessMode(book.Book_ID);

  if (pageIdx === visibleCount) {
    const amazonHref = getBookAmazonUrl(book);
    const amazonLinkHtml = amazonHref
      ? `<a class="btn-amazon" href="${escapeHtml(amazonHref)}" target="_blank" rel="noopener noreferrer">Buy on Amazon</a>`
      : "";

    if (accessMode === "full") {
      return `
        <div class="page-leaf locked-leaf">
          <h3>End of Book</h3>
          <p>Explore more editions and print copies on Amazon.</p>
          ${amazonLinkHtml}
        </div>
      `;
    }

    if (bookHasFlashcardsGate(book)) {
      if (isFlashcardsUnlockedForBook(book.Book_ID)) {
        return `
          <div class="page-leaf locked-leaf fc-end-leaf">
            <h3>End of Free Preview</h3>
            <p>Bonus Flashcards are unlocked for this book on this device.</p>
            <div class="fc-end-actions">
              <button class="fc-edition-submit" type="button" data-open-flashcards="${safeId}">Bonus Flashcards</button>
              ${amazonLinkHtml}
            </div>
          </div>
        `;
      }

      const activeDraft =
        editionGateState.bookId === book.Book_ID ? escapeHtml(editionGateState.draft) : "";
      const activeError =
        editionGateState.bookId === book.Book_ID ? editionGateState.error : "";

      return `
        <div class="page-leaf locked-leaf fc-end-leaf" data-fc-end-gate="${safeId}">
          <h3>Unlock Bonus Flashcards</h3>
          <p>Enter the edition code from this book to unlock Bonus Flashcards on this device.</p>
          <form class="fc-end-gate-form" data-fc-end-form="${safeId}" novalidate>
            <input
              class="fc-edition-input fc-end-gate-input"
              data-fc-end-input="${safeId}"
              type="text"
              value="${activeDraft}"
              placeholder="Enter Edition Code"
              autocomplete="off"
              autocapitalize="none"
              spellcheck="false"
              aria-label="Edition Code"
            />
            <button class="fc-edition-submit" type="submit">Unlock Flashcards</button>
          </form>
          <p class="fc-edition-error fc-end-gate-error" data-fc-end-error="${safeId}" role="alert" ${activeError ? "" : "hidden"}>${escapeHtml(activeError || EDITION_CODE_MISMATCH_MSG)}</p>
          ${amazonLinkHtml ? `<div class="fc-end-actions">${amazonLinkHtml}</div>` : ""}
        </div>
      `;
    }

    return `
      <div class="page-leaf locked-leaf">
        <h3>End of Free Preview</h3>
        <p>Get the complete print or Kindle edition on Amazon.</p>
        ${amazonLinkHtml ? `<div class="fc-end-actions">${amazonLinkHtml}</div>` : ""}
      </div>
    `;
  }

  if (pageIdx > visibleCount) {
    return `<div class="page-leaf endpaper-leaf" aria-hidden="true"></div>`;
  }

  const page = book.Pages[pageIdx];
  if (!page || page.__previewEnd) {
    return `<div class="page-leaf endpaper-leaf" aria-hidden="true"></div>`;
  }

  const safePageImage = normalizeHttpsUrl(page.image);
  const imageHtml = safePageImage
    ? `<div class="page-art-wrap"><img class="page-image" src="${escapeHtml(safePageImage)}" alt="${escapeHtml(page.heading || `Page ${pageIdx + 1}`)}" loading="lazy" referrerpolicy="no-referrer" /></div>`
    : "";

  return `
    <div class="page-leaf">
      <div>
        ${page.heading ? `<h3>${escapeHtml(page.heading)}</h3>` : ""}
        ${imageHtml}
        ${page.text ? `<p>${escapeHtml(page.text)}</p>` : ""}
      </div>
      <small style="color:var(--text-secondary);">Page ${pageIdx + 1} of ${visibleCount}</small>
    </div>
  `;
}

function turnPage(delta) {
  if (!currentBook) return;
  const spread = getBookSpread();
  if (!spread) return;
  // Trigger synchronously BEFORE starting animation or changing state
  if (spread.canTurn(delta) && !spread.activeAnim && !spread.dragState) {
    playFlipSound();
  }
  spread.turn(delta);
}

function updateReactionUI() {
  if (!currentBook) return;
  const reactions = getSavedJSON(STORAGE_KEYS.REACTIONS, {});
  const key = `${currentBook.Book_ID}_${currentPageIndex}`;
  const activeReaction = reactions[key];

  document.querySelectorAll(".react-btn").forEach((btn) => {
    btn.classList.toggle("selected", btn.dataset.reaction === activeReaction);
  });
}

// 11. Strengthened Two-Step Adult Verification Gate (Not Used on Buy on Amazon)
function triggerParentalGate(onSuccess) {
  currentChallenge = createAdultChallenge();
  pendingGateAction = onSuccess;

  document.getElementById("mathQuestion").textContent = currentChallenge.question;
  document.getElementById("mathAnswerInput").value = "";
  const phraseTarget = document.getElementById("gatePhraseTarget");
  const phraseInput = document.getElementById("parentPhraseInput");
  if (phraseTarget) phraseTarget.textContent = currentChallenge.phrase;
  if (phraseInput) phraseInput.value = "";
  document.getElementById("mathErrorMsg").hidden = true;
  document.getElementById("mathGateModal").hidden = false;
  document.getElementById("mathAnswerInput").focus();
}

// 13. View Switching (Shows Filter Pills ONLY on Home)
function switchView(target) {
  document.querySelectorAll(".nav-item").forEach((b) => {
    b.classList.toggle("active", b.dataset.view === target);
  });

  document.querySelectorAll(".view-section").forEach((sec) => {
    sec.hidden = sec.id !== `view-${target}`;
  });

  const homeHeader = document.getElementById("homeSearchHeader");
  const mobileWelcome = document.getElementById("mobileWelcomeCard");
  if (homeHeader) homeHeader.hidden = target !== "home";
  if (mobileWelcome) mobileWelcome.hidden = target !== "home";
}

function getActivePrintableBook() {
  if (currentBook) return currentBook;
  const lastId = localStorage.getItem(STORAGE_KEYS.LAST_BOOK) || "";
  if (lastId) {
    const lastBook = allBooks.find((b) => b.Book_ID === lastId);
    if (lastBook) return lastBook;
  }
  return allBooks[0] || null;
}

function closePrintableActivityModal() {
  const modal = document.getElementById("printableActivityModal");
  if (modal) modal.hidden = true;
  printablePdfCache.bumpSession();
  const printArea = document.getElementById("printableSheetPrintArea");
  if (printArea) printArea.innerHTML = "";
  document.body.classList.remove("is-printing-activity");
}

async function openPrintableActivityModal(book = null) {
  const targetBook = book || getActivePrintableBook();
  activePrintableBook = targetBook;
  activePrintableUrl = resolvePrintableActivitiesUrl(targetBook);
  activePrintableNumPages = 0;

  const modal = document.getElementById("printableActivityModal");
  const subEl = document.getElementById("printableModalSub");
  const downloadBtn = document.getElementById("downloadPrintableBtn");
  const previewHost = document.getElementById("printablePreviewHost");
  if (!modal || !previewHost) return;

  if (subEl) {
    subEl.textContent = targetBook && targetBook.Title
      ? `Activity pack for "${targetBook.Title}" — ready to download or print.`
      : "Seasonal activity pages ready to download or print.";
  }

  if (downloadBtn) {
    downloadBtn.href = activePrintableUrl;
    downloadBtn.setAttribute("download", buildPrintableFilename(targetBook));
  }

  previewHost.innerHTML = `<div class="printable-status" role="status">Loading printable activity sheet...</div>`;
  modal.hidden = false;

  const sessionId = printablePdfCache.bumpSession();
  try {
    const record = await printablePdfCache.loadDocument(activePrintableUrl, sessionId);
    if (sessionId !== printablePdfCache.sessionId || modal.hidden) return;
    activePrintableNumPages = record.numPages;

    const fragment = document.createDocumentFragment();
    const renderWidth = Math.min(680, Math.max(300, previewHost.clientWidth - 40));

    for (let pageNum = 1; pageNum <= record.numPages; pageNum += 1) {
      const frame = document.createElement("div");
      frame.className = "printable-page-frame";

      const canvas = document.createElement("canvas");
      canvas.setAttribute("aria-label", `Activity sheet page ${pageNum} of ${record.numPages}`);
      frame.appendChild(canvas);

      const caption = document.createElement("div");
      caption.className = "printable-page-caption";
      caption.textContent = `Page ${pageNum} of ${record.numPages}`;
      frame.appendChild(caption);

      fragment.appendChild(frame);

      printablePdfCache
        .getPageCanvas(activePrintableUrl, pageNum, renderWidth, sessionId)
        .then((rendered) => {
          if (sessionId !== printablePdfCache.sessionId || !canvas.isConnected || !rendered) return;
          blitCanvasTexture(rendered, canvas);
        })
        .catch(() => {
          // Leave caption visible; Download & Print buttons remain available
        });
    }

    previewHost.innerHTML = "";
    previewHost.appendChild(fragment);
  } catch (err) {
    if (sessionId !== printablePdfCache.sessionId || err?.message === "PDF load cancelled") return;
    previewHost.innerHTML = `<div class="printable-status" role="alert">Preview could not be loaded here, but you can still use Download PDF below.</div>`;
  }
}

async function downloadPrintableActivityPdf(event) {
  if (!activePrintableUrl) return;
  const filename = buildPrintableFilename(activePrintableBook);
  if (event) event.preventDefault();

  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), 9000) : null;

  try {
    const res = await fetch(activePrintableUrl, {
      method: "GET",
      mode: "cors",
      credentials: "omit",
      redirect: "follow",
      ...(controller ? { signal: controller.signal } : {})
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = await res.blob();
    const blobUrl = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = blobUrl;
    link.download = filename;
    link.style.display = "none";
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(blobUrl), 5000);
  } catch {
    // Direct anchor fallback if CORS blob download is blocked or times out
    const link = document.createElement("a");
    link.href = activePrintableUrl;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function printPrintableActivityPdf() {
  const printBtn = document.getElementById("printPrintableBtn");
  const printArea = document.getElementById("printableSheetPrintArea");
  if (!activePrintableUrl || !printArea) return;

  const originalLabel = printBtn ? printBtn.textContent : "Print Sheet";
  if (printBtn) {
    printBtn.disabled = true;
    printBtn.textContent = "Preparing...";
  }

  try {
    const sessionId = printablePdfCache.sessionId;
    const record = await printablePdfCache.loadDocument(activePrintableUrl, sessionId);
    const totalPages = record.numPages || activePrintableNumPages || 1;
    const fragment = document.createDocumentFragment();

    for (let pageNum = 1; pageNum <= totalPages; pageNum += 1) {
      const rendered = await printablePdfCache.getPageCanvas(activePrintableUrl, pageNum, 1000, sessionId);
      if (!rendered) continue;
      const wrap = document.createElement("div");
      wrap.className = "printable-print-page";
      const img = document.createElement("img");
      img.src = rendered.toDataURL("image/png");
      img.alt = `Printable activity page ${pageNum}`;
      wrap.appendChild(img);
      fragment.appendChild(wrap);
    }

    printArea.innerHTML = "";
    printArea.appendChild(fragment);
    document.body.classList.add("is-printing-activity");
    const cleanupPrint = () => {
      document.body.classList.remove("is-printing-activity");
      window.removeEventListener("afterprint", cleanupPrint);
    };
    window.addEventListener("afterprint", cleanupPrint);
    setTimeout(() => {
      window.print();
      setTimeout(cleanupPrint, 2000);
    }, 120);
  } catch {
    showToast("Could not prepare print view. Use Download PDF to print.");
  } finally {
    if (printBtn) {
      printBtn.disabled = false;
      printBtn.textContent = originalLabel;
    }
  }
}

// 14. Initialize Everything
document.addEventListener("DOMContentLoaded", () => {
  document.querySelectorAll("img[data-logo-fallback]").forEach((img) => {
    const showFallback = () => {
      img.style.display = "none";
      if (img.nextElementSibling) {
        img.nextElementSibling.style.display = "inline-block";
      }
    };
    img.addEventListener("error", showFallback, { once: true });
    if (img.complete && img.naturalWidth === 0) showFallback();
  });

  initAnalytics();
  setSpeakerVisualState(false);
  initEntryAndEntitlements();
  // Never auto-unlock Bonus Flashcards from stale local/session storage flags
  try {
    localStorage.removeItem(STORAGE_KEYS.FLASHCARDS_UNLOCKED);
    sessionStorage.removeItem(STORAGE_KEYS.FLASHCARDS_UNLOCKED);
  } catch {
    // Ignore storage access restrictions
  }

  renderShelves();
  renderSecondaryViews();
  updateContinueCard();
  updateParentProfileUI();
  syncParentsCenterState();

  // Load published books from Google Sheets when configured; gracefully stays on "Coming Soon" otherwise
  fetchBooksFromSheet().then((sheetBooks) => {
    if (!sheetBooks.length) return;
    allBooks = sheetBooks;
    renderShelves();
    renderSecondaryViews();
    updateContinueCard();
  });

  // Gemini-Style Sidebar Collapse / Expand Toggle
  const sidebar = document.getElementById("sidebar");
  const toggleBtn = document.getElementById("sidebarToggleBtn");
  const brandTrigger = document.getElementById("brandExpandTrigger");

  if (toggleBtn && sidebar) {
    toggleBtn.addEventListener("click", () => {
      sidebar.classList.toggle("collapsed");
    });
  }

  if (brandTrigger && sidebar) {
    brandTrigger.addEventListener("click", () => {
      if (sidebar.classList.contains("collapsed")) {
        sidebar.classList.remove("collapsed");
      } else {
        switchView("home");
      }
    });
  }

  // Back button inside single-series view
  const backToShelvesBtn = document.getElementById("backToAllShelvesBtn");
  if (backToShelvesBtn) {
    backToShelvesBtn.addEventListener("click", () => switchView("home"));
  }

  // Owner-Uploaded Seasonal Music Toggle
  const seasonalBtn = document.getElementById("seasonalMusicBtn");
  if (seasonalBtn) {
    seasonalBtn.addEventListener("click", toggleSeasonalMusic);
  }

  // Profile Section Redirects to Parents' Center
  const sidebarProfileBtn = document.getElementById("sidebarProfileBtn");
  const mobileProfileBtn = document.getElementById("mobileProfileBtn");
  if (sidebarProfileBtn) sidebarProfileBtn.addEventListener("click", openParentsCenterFromProfile);
  if (mobileProfileBtn) mobileProfileBtn.addEventListener("click", openParentsCenterFromProfile);

  // Navigation Buttons
  document.querySelectorAll(".nav-item").forEach((btn) => {
    btn.addEventListener("click", () => switchView(btn.dataset.view));
  });

  // Home Filter Pills
  document.querySelectorAll(".pill-btn").forEach((pill) => {
    pill.addEventListener("click", () => {
      document.querySelectorAll(".pill-btn").forEach((p) => p.classList.remove("active"));
      pill.classList.add("active");
      activeFilter = pill.dataset.filter;
      renderShelves();
    });
  });

  // Home Search Input
  const searchInput = document.getElementById("searchInput");
  let searchTimer = null;
  if (searchInput) {
    searchInput.addEventListener("input", (e) => {
      const nextQuery = e.target.value.trim().toLowerCase();
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        searchQuery = nextQuery;
        renderShelves();
      }, 180);
    });
  }

  // Delegated Clicks for Series, Books, Per-Book Unlock, and Printables
  document.body.addEventListener("click", (e) => {
    const seriesTarget = e.target.closest("[data-open-series]");
    if (seriesTarget) {
      openSeriesView(seriesTarget.dataset.openSeries);
      return;
    }

    const openTarget = e.target.closest("[data-open-book]");
    if (openTarget) {
      openBookReader(openTarget.dataset.openBook);
      return;
    }

    const unlockTarget = e.target.closest("[data-open-unlock]");
    if (unlockTarget) {
      openUnlockCodeModal(unlockTarget.dataset.openUnlock);
      return;
    }

    const packTarget = e.target.closest("[data-download-pack]");
    if (packTarget) {
      const title = packTarget.dataset.downloadPack;
      triggerParentalGate(() => {
        showToast(`Parent verified! Preparing "${title}" printable PDF pack.`);
      });
    }
  });

  // Preload & decode flip sound on first user interaction so AudioContext is warm before flipping
  const warmFlipAudio = () => {
    pageFlipSound.preload();
  };
  document.addEventListener("pointerdown", warmFlipAudio, { once: true, passive: true });
  document.addEventListener("keydown", warmFlipAudio, { once: true, passive: true });

  // Reader Controls (Initialize spread engine & side arrow + keyboard turns)
  getBookSpread();
  document.getElementById("prevPageBtn").addEventListener("click", () => turnPage(-1));
  document.getElementById("nextPageBtn").addEventListener("click", () => turnPage(1));
  document.getElementById("bookPagesContainer")?.addEventListener("click", (e) => {
    if (e.target.closest("[data-retry-reader-pdf]") && currentBook) {
      const safeUrl = getBookPreviewPdfUrl(currentBook);
      if (safeUrl) initPdfReaderForBook(currentBook, safeUrl);
      return;
    }
    const fcOpenTarget = e.target.closest("[data-open-flashcards]");
    if (fcOpenTarget && currentBook && isFlashcardsUnlockedForBook(currentBook.Book_ID)) {
      openBonusFlashcardsForBook(currentBook);
      return;
    }
    const endAmazonLink = e.target.closest("a.btn-amazon");
    if (endAmazonLink && currentBook) {
      trackAnalyticsEvent("amazon_click", {
        book_id: currentBook.book_id || currentBook.id || currentBook.Book_ID,
        amazonUrl: endAmazonLink.href || getBookAmazonUrl(currentBook)
      });
    }
  });
  document.getElementById("bookPagesContainer")?.addEventListener("submit", (e) => {
    const endForm = e.target.closest("[data-fc-end-form]");
    if (!endForm) return;
    e.preventDefault();
    const bookId = endForm.dataset.fcEndForm || (currentBook ? currentBook.Book_ID : "");
    const input = endForm.querySelector("[data-fc-end-input]");
    submitFlashcardsEditionCode(bookId, input ? input.value : "");
  });
  document.getElementById("bookPagesContainer")?.addEventListener("input", (e) => {
    const endInput = e.target.closest("[data-fc-end-input]");
    if (!endInput || !currentBook) return;
    editionGateState.bookId = currentBook.Book_ID;
    editionGateState.draft = endInput.value;
    editionGateState.error = "";
    syncEditionGateInputsAndErrors({ excludeEl: endInput });
  });
  const unlockEditionBtn = document.getElementById("unlockEditionBtn");
  if (unlockEditionBtn) {
    unlockEditionBtn.addEventListener("click", () => {
      if (currentBook) openUnlockCodeModal(currentBook.Book_ID);
    });
  }
  const openFlashcardsBtn = document.getElementById("openFlashcardsBtn");
  if (openFlashcardsBtn) {
    openFlashcardsBtn.addEventListener("click", () => {
      if (currentBook && isFlashcardsUnlockedForBook(currentBook.Book_ID)) {
        openBonusFlashcardsForBook(currentBook);
      }
    });
  }
  const editionGateForm = document.getElementById("editionGateForm");
  if (editionGateForm) {
    editionGateForm.addEventListener("submit", (e) => {
      e.preventDefault();
      if (!currentBook) return;
      const input = document.getElementById("editionGateInput");
      submitFlashcardsEditionCode(currentBook.Book_ID, input ? input.value : "");
    });
  }
  const editionGateInput = document.getElementById("editionGateInput");
  if (editionGateInput) {
    editionGateInput.addEventListener("input", () => {
      if (!currentBook) return;
      editionGateState.bookId = currentBook.Book_ID;
      editionGateState.draft = editionGateInput.value;
      editionGateState.error = "";
      syncEditionGateInputsAndErrors({ excludeEl: editionGateInput });
    });
  }
  const buyBookBtn = document.getElementById("buyBookBtn");
  if (buyBookBtn) {
    buyBookBtn.addEventListener("click", (e) => {
      if (buyBookBtn.getAttribute("aria-disabled") === "true") {
        e.preventDefault();
        return;
      }
      if (currentBook) {
        trackAnalyticsEvent("amazon_click", {
          book_id: currentBook.book_id || currentBook.id || currentBook.Book_ID,
          amazonUrl: buyBookBtn.href || getBookAmazonUrl(currentBook)
        });
      }
    });
  }
  document.getElementById("closeReaderBtn").addEventListener("click", closeBookReader);

  document.addEventListener("keydown", (e) => {
    const printableModal = document.getElementById("printableActivityModal");
    if (printableModal && !printableModal.hidden) {
      if (e.key === "Escape") closePrintableActivityModal();
      return;
    }
    const modal = document.getElementById("readerModal");
    const gate = document.getElementById("mathGateModal");
    const unlockModal = document.getElementById("unlockCodeModal");
    if (!modal || modal.hidden || (gate && !gate.hidden) || (unlockModal && !unlockModal.hidden)) return;
    if (e.target.closest("input, textarea, select")) return;
    if (e.key === "Escape") {
      closeBookReader();
      return;
    }
    if (readerMode === "flashcards") return;
    if (e.key === "ArrowRight") turnPage(1);
    else if (e.key === "ArrowLeft") turnPage(-1);
  });

  // Page Reactions
  document.querySelectorAll(".react-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (!currentBook) return;
      const reactions = getSavedJSON(STORAGE_KEYS.REACTIONS, {});
      reactions[`${currentBook.Book_ID}_${currentPageIndex}`] = btn.dataset.reaction;
      setSavedJSON(STORAGE_KEYS.REACTIONS, reactions);
      updateReactionUI();
    });
  });

  // Parents' Center Entry ("Sign In" First -> Verification -> Gmail Sign-In Form)
  const startParentSignInBtn = document.getElementById("startParentSignInBtn");
  if (startParentSignInBtn) {
    startParentSignInBtn.addEventListener("click", () => {
      triggerParentalGate(() => {
        document.getElementById("parentEntryCard").hidden = true;
        document.getElementById("parentUnlockedState").hidden = false;
        const emailInput = document.getElementById("parentEmailInput");
        if (emailInput) emailInput.focus();
      });
    });
  }

  const parentEmailInput = document.getElementById("parentEmailInput");
  if (parentEmailInput) {
    parentEmailInput.addEventListener("input", () => {
      const errEl = document.getElementById("emailErrorMsg");
      if (errEl) errEl.hidden = true;
    });
  }

  document.getElementById("parentGmailForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const emailInput = document.getElementById("parentEmailInput");
    const consentCheck = document.getElementById("parentConsentCheck");
    const submitBtn = document.getElementById("parentGmailSubmitBtn");
    const errEl = document.getElementById("emailErrorMsg");
    const statusMsg = document.getElementById("emailStatusMsg");
    const rawEmail = emailInput ? emailInput.value : "";

    if (!isValidParentEmail(rawEmail)) {
      if (errEl) {
        errEl.textContent = "Please enter a valid email address (for example, name@gmail.com).";
        errEl.hidden = false;
      }
      if (statusMsg) statusMsg.textContent = "";
      if (emailInput) emailInput.focus();
      return;
    }

    if (consentCheck && !consentCheck.checked) {
      if (errEl) {
        errEl.textContent = "Please confirm the parent or legal guardian checkbox first.";
        errEl.hidden = false;
      }
      consentCheck.focus();
      return;
    }

    if (errEl) errEl.hidden = true;
    const honeypotInput = document.getElementById("parentWebsiteHoneypot");
    const website = honeypotInput ? honeypotInput.value : "";
    const targetBook = getActivePrintableBook();
    const originalBtnHtml = submitBtn ? submitBtn.innerHTML : "";
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.textContent = "Unlocking...";
    }

    const result = await submitParentsGateUnlock({
      url: CONFIG.PARENT_EMAIL_SCRIPT_URL,
      email: rawEmail,
      book: targetBook,
      website
    });

    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.innerHTML = originalBtnHtml;
    }

    if (!result.ok) {
      if (errEl) {
        errEl.textContent = result.error || "Could not unlock printable activities right now.";
        errEl.hidden = false;
      }
      return;
    }

    try {
      localStorage.removeItem(STORAGE_KEYS.LEGACY_PARENT_GMAIL);
      localStorage.setItem(STORAGE_KEYS.PARENT_UNLOCKED, "true");
    } catch {
      // Ignore storage access restrictions
    }
    updateParentProfileUI();
    if (statusMsg) {
      statusMsg.textContent = "Parent access unlocked! Your printable activity sheet is ready.";
    }
    e.target.reset();
    if (consentCheck) consentCheck.checked = false;
    openPrintableActivityModal(targetBook);
  });

  const openPrintablesBtn = document.getElementById("openPrintablesBtn");
  if (openPrintablesBtn) {
    openPrintablesBtn.addEventListener("click", () => {
      openPrintableActivityModal(getActivePrintableBook());
    });
  }

  const closePrintableBtn = document.getElementById("closePrintableBtn");
  if (closePrintableBtn) {
    closePrintableBtn.addEventListener("click", closePrintableActivityModal);
  }
  const printableModal = document.getElementById("printableActivityModal");
  if (printableModal) {
    printableModal.addEventListener("click", (e) => {
      if (e.target === printableModal) closePrintableActivityModal();
    });
  }
  const downloadPrintableBtn = document.getElementById("downloadPrintableBtn");
  if (downloadPrintableBtn) {
    downloadPrintableBtn.addEventListener("click", downloadPrintableActivityPdf);
  }
  const printPrintableBtn = document.getElementById("printPrintableBtn");
  if (printPrintableBtn) {
    printPrintableBtn.addEventListener("click", printPrintableActivityPdf);
  }

  document.getElementById("parentSignOutBtn").addEventListener("click", () => {
    try {
      localStorage.removeItem(STORAGE_KEYS.LEGACY_PARENT_GMAIL);
      localStorage.removeItem(STORAGE_KEYS.PARENT_UNLOCKED);
    } catch {
      // Ignore storage access restrictions
    }
    updateParentProfileUI();
    syncParentsCenterState();
  });

  // Strengthened Two-Step Adult Verification Controls
  const closeMathGate = () => {
    document.getElementById("mathGateModal").hidden = true;
    pendingGateAction = null;
    currentChallenge = null;
  };

  const submitMathGate = () => {
    if (!currentChallenge) return;
    const result = verifyAdultChallenge({
      mathInput: document.getElementById("mathAnswerInput").value,
      phraseInput: document.getElementById("parentPhraseInput")?.value || "",
      expectedAnswer: currentChallenge.answer,
      expectedPhrase: currentChallenge.phrase
    });
    const errorMsg = document.getElementById("mathErrorMsg");

    if (result.ok) {
      if (errorMsg) errorMsg.hidden = true;
      const action = pendingGateAction;
      pendingGateAction = null;
      const keepOpen = typeof action === "function" ? action() === false : false;
      if (!keepOpen) {
        closeMathGate();
      }
    } else if (errorMsg) {
      if (!result.mathOk && !result.phraseOk) {
        errorMsg.textContent = "Verification failed — check both the answer and exact word.";
      } else if (!result.mathOk) {
        errorMsg.textContent = "Math answer is incorrect — please try again.";
      } else {
        errorMsg.textContent = "Verification word does not match (check capitalization).";
      }
      errorMsg.hidden = false;
    }
  };

  document.getElementById("cancelGateBtn").addEventListener("click", closeMathGate);
  document.getElementById("confirmGateBtn").addEventListener("click", submitMathGate);
  document.getElementById("mathAnswerInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      submitMathGate();
    }
  });
  const parentPhraseInput = document.getElementById("parentPhraseInput");
  if (parentPhraseInput) {
    parentPhraseInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        submitMathGate();
      }
    });
  }

  // Per-Book Unlock Bonus Flashcards Modal Controls (shared state & validation)
  const closeUnlockModal = () => {
    const modal = document.getElementById("unlockCodeModal");
    if (modal) modal.hidden = true;
    unlockTargetBookId = "";
  };

  const submitUnlockCode = () => {
    const input = document.getElementById("unlockCodeInput");
    const targetId = unlockTargetBookId || (currentBook ? currentBook.Book_ID : "");
    const result = submitFlashcardsEditionCode(targetId, input ? input.value : "");
    if (result.ok) {
      closeUnlockModal();
    }
  };

  const cancelUnlockBtn = document.getElementById("cancelUnlockBtn");
  const confirmUnlockBtn = document.getElementById("confirmUnlockBtn");
  const unlockCodeInput = document.getElementById("unlockCodeInput");
  if (cancelUnlockBtn) cancelUnlockBtn.addEventListener("click", closeUnlockModal);
  if (confirmUnlockBtn) confirmUnlockBtn.addEventListener("click", submitUnlockCode);
  if (unlockCodeInput) {
    unlockCodeInput.addEventListener("input", () => {
      const targetId = unlockTargetBookId || (currentBook ? currentBook.Book_ID : "");
      editionGateState.bookId = targetId;
      editionGateState.draft = unlockCodeInput.value;
      editionGateState.error = "";
      syncEditionGateInputsAndErrors({ excludeEl: unlockCodeInput });
    });
    unlockCodeInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        submitUnlockCode();
      }
    });
  }

  window.addEventListener("resize", () => {
    if (!document.getElementById("readerModal").hidden) {
      const spread = getBookSpread();
      if (spread) {
        spread.refreshCurrentSpread();
        currentPageIndex = spread.currentIndex;
        if (spread.book?.__isPdfBook && spread.book.__pdfUrl) {
          readerPdfCache.prefetchNeighbors(
            spread.book.__pdfUrl,
            Math.max(1, currentPageIndex),
            spread.getPageWidth(),
            readerPdfCache.sessionId
          );
        }
      }
      syncReaderControlsUI();
    }
  });
});
