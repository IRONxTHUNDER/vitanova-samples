// =========================================================
// VITANOVA BONUS FLASHCARDS — PARSER, GATE & 3D PHYSICS
// Synthesized-only Web Audio flip sound (NO external files, NO preloading, NO shadows).
// =========================================================

import { normalizeHttpsUrl } from "./sheetCatalog.js";

export const MAX_FLASHCARDS = 25;
export const FLASHCARD_SPRING = { stiffness: 195, damping: 27.2 };
export const FLASHCARD_SNAP_SPRING = { stiffness: 235, damping: 28.5 };
export const FLASHCARD_FLIP_THRESHOLD_DEG = 60;
export const FLASHCARD_FLICK_THRESHOLD_DEG_PER_SEC = 260;
export const FLASHCARD_CLICK_MAX_PX = 8;

const FLASHCARD_FETCH_TIMEOUT_MS = 8000;
const FIXED_DT = 1 / 60;
const MAX_FRAME_SEC = 0.25;
const MAX_WALL_MS = 950;

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Normalize an edition code for case-insensitive trimmed matching.
 */
export function normalizeEditionCode(value) {
  return String(value ?? "").trim().toLowerCase();
}

/**
 * Verify an entered edition code against book.edition_code using .trim().toLowerCase().
 * Fails closed when the expected code is empty or blank.
 */
export function verifyEditionCodeMatch(enteredCode, expectedCode) {
  const expected = normalizeEditionCode(expectedCode);
  if (!expected) return false;
  return normalizeEditionCode(enteredCode) === expected;
}

/**
 * Parse plain-text flashcards formatted as Q:, A:, IMG: blocks separated by ---.
 * Supports both multi-line and single-line concatenated blocks, capped at 25 cards.
 */
export function parseFlashcardsText(rawText, maxCards = MAX_FLASHCARDS) {
  const text = String(rawText ?? "").trim();
  if (!text) return [];

  const limit = Math.max(1, Math.min(MAX_FLASHCARDS, Number(maxCards) || MAX_FLASHCARDS));
  const blocks = text.split(/\s*-{3,}\s*/);
  const cards = [];

  for (const rawBlock of blocks) {
    if (cards.length >= limit) break;
    const block = rawBlock.trim();
    if (!block) continue;

    const qMatch = block.match(/(?<![A-Za-z])Q\s*:\s*([\s\S]*?)(?=(?<![A-Za-z])A\s*:|(?<![A-Za-z])IMG\s*:|$)/i);
    const aMatch = block.match(/(?<![A-Za-z])A\s*:\s*([\s\S]*?)(?=(?<![A-Za-z])IMG\s*:|$)/i);
    const imgMatch = block.match(/(?<![A-Za-z])IMG\s*:\s*([^\s\r\n]+)/i);

    const question = qMatch ? qMatch[1].trim() : "";
    const answer = aMatch ? aMatch[1].trim() : "";
    const imageUrl = imgMatch ? normalizeHttpsUrl(imgMatch[1].trim()) : "";

    if (!question && !answer) continue;

    cards.push({
      id: cards.length + 1,
      question,
      answer,
      imageUrl
    });
  }

  return cards;
}

/**
 * Fetch and parse a book's bonus flashcards from an https:// plain-text URL.
 */
export async function fetchFlashcards(
  url,
  {
    fetchImpl = globalThis.fetch,
    maxCards = MAX_FLASHCARDS,
    timeoutMs = FLASHCARD_FETCH_TIMEOUT_MS
  } = {}
) {
  const cleanUrl = normalizeHttpsUrl(url);
  if (!cleanUrl || typeof fetchImpl !== "function") {
    throw new Error("Flashcards link is not available for this book.");
  }

  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

  try {
    const response = await fetchImpl(cleanUrl, {
      method: "GET",
      credentials: "omit",
      redirect: "follow",
      ...(controller ? { signal: controller.signal } : {})
    });

    if (!response || !response.ok) {
      throw new Error("Could not load bonus flashcards right now.");
    }

    const text = await response.text();
    const cards = parseFlashcardsText(text, maxCards);
    if (!cards.length) {
      throw new Error("No flashcards were found in this deck yet.");
    }
    return cards;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Semi-implicit Euler spring-damper step for cardstock 3D rotation.
 */
export function stepCardSpring({
  angleDeg,
  velocityDegPerSec,
  targetDeg,
  stiffness = FLASHCARD_SPRING.stiffness,
  damping = FLASHCARD_SPRING.damping,
  dt = FIXED_DT
}) {
  const displacement = targetDeg - angleDeg;
  const accel = stiffness * displacement - damping * velocityDegPerSec;
  const nextVel = velocityDegPerSec + accel * dt;
  const nextAngle = angleDeg + nextVel * dt;

  if (Math.abs(targetDeg - nextAngle) < 0.18 && Math.abs(nextVel) < 1.8) {
    return {
      angleDeg: targetDeg,
      velocityDegPerSec: 0,
      settled: true
    };
  }

  return {
    angleDeg: nextAngle,
    velocityDegPerSec: nextVel,
    settled: false
  };
}

/**
 * Map a horizontal/vertical drag or resting rotation angle into a physically grounded
 * cardstock 3D pose with lighting-only sheen and edge-falloff gradients (zero shadows).
 */
export function computeCardPose({
  angleDeg = 0,
  baseAngleDeg = 0,
  dx = 0,
  dy = 0,
  cardWidth = 420
} = {}) {
  const safeWidth = Math.max(220, Number(cardWidth) || 420);
  const deltaDeg = angleDeg - baseAngleDeg;
  const normDrag = clamp(dx / safeWidth, -1, 1);
  const normY = clamp(dy / safeWidth, -1, 1);

  // Taper counter-tilt & micro-pitch cleanly near resting faces to avoid gimbal distortion
  const turnWave = Math.abs(Math.sin((deltaDeg * Math.PI) / 180));
  const absoluteWave = Math.abs(Math.sin((angleDeg * Math.PI) / 180));
  const dragPresence = clamp(Math.abs(dx) / (safeWidth * 0.15), 0, 1);

  const rotateZ = clamp(-normDrag * 4.2 * (0.35 + 0.65 * turnWave), -4.5, 4.5);
  const rotateX = clamp(-normY * 5.0 * dragPresence + turnWave * 2.2, -4.5, 4.5);

  // Subtle horizontal pivot shift so heavy cardstock rolls around the opposite edge during drag
  const originX = 50 + clamp(normDrag * 16, -13, 13);

  // Lighting gradients only (no box-shadow, no filter, no text-shadow):
  // - Specular sheen sweeps smoothly across the active face as it rotates toward the light
  const normModulo = (((angleDeg % 360) + 360) % 360);
  const faceSweep = normModulo <= 180 ? normModulo / 180 : (360 - normModulo) / 180;
  const sheenPosPct = clamp(18 + faceSweep * 64, 8, 92);
  const sheenOpacity = clamp(absoluteWave * 0.42, 0, 0.42);

  // - Subtle edge brightness falloff overlay simulating cardstock thickness near 90 deg mid-flip
  const shadeOpacity = clamp(Math.pow(absoluteWave, 1.35) * 0.16, 0, 0.16);

  return {
    rotateY: angleDeg,
    rotateX,
    rotateZ,
    originX,
    sheenPosPct,
    sheenOpacity,
    shadeOpacity,
    edgeFactor: absoluteWave
  };
}

/**
 * Determine drag-to-angle mapping relative to the active resting face.
 */
export function computeDragAngleDeg({ baseAngleDeg = 0, dx = 0, cardWidth = 420 }) {
  const safeWidth = Math.max(220, Number(cardWidth) || 420);
  const rawDelta = (dx / safeWidth) * 195;
  return baseAngleDeg + clamp(rawDelta, -195, 195);
}

/**
 * Decide whether a release commits to the opposite face or springs back.
 */
export function shouldCommitCardFlip({
  baseAngleDeg = 0,
  currentAngleDeg = 0,
  velocityDegPerSec = 0,
  thresholdDeg = FLASHCARD_FLIP_THRESHOLD_DEG,
  flickVelocityThreshold = FLASHCARD_FLICK_THRESHOLD_DEG_PER_SEC
}) {
  const deltaDeg = currentAngleDeg - baseAngleDeg;
  const absDelta = Math.abs(deltaDeg);
  const absVel = Math.abs(velocityDegPerSec);

  const direction =
    absDelta >= 2
      ? Math.sign(deltaDeg)
      : absVel >= 20
        ? Math.sign(velocityDegPerSec)
        : 1;

  // Strongly opposing flick cancels an otherwise marginal drag
  const opposingFlick = absVel >= flickVelocityThreshold && Math.sign(velocityDegPerSec) !== direction;
  if (opposingFlick) {
    return { commit: false, targetDeg: baseAngleDeg };
  }

  const pastDisplacement = absDelta >= thresholdDeg;
  const pastFlick = absVel >= flickVelocityThreshold && Math.sign(velocityDegPerSec) === direction;

  if (pastDisplacement || pastFlick) {
    return {
      commit: true,
      targetDeg: baseAngleDeg + direction * 180
    };
  }

  return {
    commit: false,
    targetDeg: baseAngleDeg
  };
}

function computeAngularVelocityDegPerSec(samples) {
  if (!samples || samples.length < 2) return 0;
  const newest = samples[samples.length - 1];
  let oldest = samples[0];
  for (let i = samples.length - 2; i >= 0; i -= 1) {
    if (newest.t - samples[i].t <= 110) {
      oldest = samples[i];
    } else {
      break;
    }
  }
  const dtMs = newest.t - oldest.t;
  if (dtMs <= 4) return 0;
  const vel = ((newest.angle - oldest.angle) / dtMs) * 1000;
  return clamp(vel, -1400, 1400);
}

const FLASHCARD_SOUND_COOLDOWN_MS = 110;

function defaultCreateFlashcardAudioContext() {
  if (typeof window === "undefined") return null;
  const Ctx = window.AudioContext || window.webkitAudioContext;
  return Ctx ? new Ctx() : null;
}

/**
 * Pure Web Audio API synthesized cardstock flip / snap sound.
 * Uses zero external files, zero preloading, and safely no-ops if blocked.
 */
export class FlashcardSynthSound {
  constructor({
    createAudioContext = defaultCreateFlashcardAudioContext,
    cooldownMs = FLASHCARD_SOUND_COOLDOWN_MS,
    nowFn = () => (typeof performance !== "undefined" && performance.now ? performance.now() : Date.now())
  } = {}) {
    this.createAudioContext = createAudioContext;
    this.cooldownMs = cooldownMs;
    this.nowFn = nowFn;
    this.ctx = null;
    this.noiseBuffer = null;
    this.lastPlayedAt = -Infinity;
  }

  ensureContext() {
    if (!this.ctx) {
      try {
        this.ctx = this.createAudioContext();
      } catch {
        this.ctx = null;
        return null;
      }
    }
    if (!this.ctx) return null;

    try {
      if (this.ctx.state === "suspended" && typeof this.ctx.resume === "function") {
        const res = this.ctx.resume();
        if (res && typeof res.catch === "function") {
          res.catch(() => {});
        }
      }
    } catch {
      // Blocked or restricted AudioContext — safely continue/no-op
    }
    return this.ctx;
  }

  getPaperNoiseBuffer(ctx) {
    if (this.noiseBuffer && this.noiseBuffer.sampleRate === ctx.sampleRate) {
      return this.noiseBuffer;
    }
    const durationSec = 0.13;
    const length = Math.max(1, Math.floor((ctx.sampleRate || 44100) * durationSec));
    const buffer = ctx.createBuffer(1, length, ctx.sampleRate || 44100);
    const data = buffer.getChannelData(0);
    let prev = 0;
    for (let i = 0; i < length; i += 1) {
      const white = Math.random() * 2 - 1;
      prev = prev * 0.56 + white * 0.44;
      data[i] = prev;
    }
    this.noiseBuffer = buffer;
    return buffer;
  }

  /**
   * Play a subtle paper-flip / cardstock-snap burst.
   * @param {"flip"|"swipe"} kind
   * @returns {boolean} true if scheduled, false if skipped/blocked
   */
  play(kind = "flip") {
    const nowMs = this.nowFn();
    if (this.cooldownMs > 0 && nowMs - this.lastPlayedAt < this.cooldownMs) {
      return false;
    }

    const ctx = this.ensureContext();
    if (!ctx || typeof ctx.createBuffer !== "function" || typeof ctx.createBufferSource !== "function") {
      return false;
    }

    try {
      const now = ctx.currentTime || 0;
      const isSwipe = kind === "swipe";
      const duration = isSwipe ? 0.115 : 0.13;
      const peakGain = isSwipe ? 0.055 : 0.072;

      // 1. Subtle filtered cardstock brush noise
      const noise = ctx.createBufferSource();
      noise.buffer = this.getPaperNoiseBuffer(ctx);

      const bandpass = ctx.createBiquadFilter();
      bandpass.type = "bandpass";
      bandpass.Q.setValueAtTime(isSwipe ? 1.8 : 1.5, now);
      bandpass.frequency.setValueAtTime(isSwipe ? 1250 : 1480, now);
      bandpass.frequency.exponentialRampToValueAtTime(isSwipe ? 2200 : 2650, now + 0.036);
      bandpass.frequency.exponentialRampToValueAtTime(isSwipe ? 780 : 940, now + duration);

      const lowpass = ctx.createBiquadFilter();
      lowpass.type = "lowpass";
      lowpass.frequency.setValueAtTime(3400, now);

      const noiseGain = ctx.createGain();
      noiseGain.gain.setValueAtTime(0.0001, now);
      noiseGain.gain.linearRampToValueAtTime(peakGain, now + 0.009);
      noiseGain.gain.exponentialRampToValueAtTime(0.0001, now + duration);

      noise.connect(bandpass);
      bandpass.connect(lowpass);
      lowpass.connect(noiseGain);
      noiseGain.connect(ctx.destination);

      noise.start(now);
      noise.stop(now + duration + 0.005);

      // 2. Crisp low-level card-snap body transient
      if (typeof ctx.createOscillator === "function") {
        const osc = ctx.createOscillator();
        const oscGain = ctx.createGain();
        osc.type = "triangle";
        osc.frequency.setValueAtTime(isSwipe ? 175 : 220, now);
        osc.frequency.exponentialRampToValueAtTime(98, now + 0.032);

        oscGain.gain.setValueAtTime(0.0001, now);
        oscGain.gain.linearRampToValueAtTime(isSwipe ? 0.028 : 0.04, now + 0.004);
        oscGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.038);

        osc.connect(oscGain);
        oscGain.connect(ctx.destination);
        osc.start(now);
        osc.stop(now + 0.042);
      }

      this.lastPlayedAt = nowMs;
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * Editorial, physics-driven 3D flashcard deck controller.
 * Uses synthesized Web Audio flip/swipe sound ONLY (no external files, no preloading, zero shadows).
 */
export class FlashcardDeckController {
  constructor({ container, onExit = null, createAudioContext = defaultCreateFlashcardAudioContext } = {}) {
    this.container = container;
    this.onExit = onExit;
    this.synthSound = new FlashcardSynthSound({ createAudioContext });

    this.cards = [];
    this.currentIndex = 0;

    // 3D rotation state (multiples of 180deg are resting faces; even = front, odd = back)
    this.baseAngleDeg = 0;
    this.currentAngleDeg = 0;
    this.activeRaf = null;
    this.activeAnim = null;
    this.dragState = null;

    this.cardEl = null;
    this.sheenFrontEl = null;
    this.sheenBackEl = null;
    this.shadeFrontEl = null;
    this.shadeBackEl = null;
    this.counterEl = null;
    this.prevBtn = null;
    this.nextBtn = null;
    this.statusEl = null;
  }

  get isFlipped() {
    const steps = Math.round(this.baseAngleDeg / 180);
    return Math.abs(steps % 2) === 1;
  }

  setCards(cards = []) {
    this.cancelMotion();
    this.cards = Array.isArray(cards) ? cards.slice(0, MAX_FLASHCARDS) : [];
    this.currentIndex = 0;
    this.baseAngleDeg = 0;
    this.currentAngleDeg = 0;
    this.renderShell();
    this.renderActiveCard();
  }

  showLoading(message = "Loading bonus flashcards...") {
    this.cancelMotion();
    if (!this.container) return;
    this.container.innerHTML = `
      <div class="fc-deck-shell">
        <div class="fc-deck-header">
          <div class="fc-deck-meta">
            <span class="fc-eyebrow">Bonus Flashcards</span>
          </div>
          <button type="button" class="fc-exit-btn" data-fc-exit="true">Back to Book</button>
        </div>
        <div class="fc-status-card" role="status">
          <p>${escapeHtml(message)}</p>
        </div>
      </div>
    `;
    this.container.querySelector("[data-fc-exit]")?.addEventListener("click", () => {
      if (typeof this.onExit === "function") this.onExit();
    });
  }

  showError(message = "Could not load bonus flashcards right now.", onRetry = null) {
    this.cancelMotion();
    if (!this.container) return;
    this.container.innerHTML = `
      <div class="fc-deck-shell">
        <div class="fc-deck-header">
          <div class="fc-deck-meta">
            <span class="fc-eyebrow">Bonus Flashcards</span>
          </div>
          <button type="button" class="fc-exit-btn" data-fc-exit="true">Back to Book</button>
        </div>
        <div class="fc-status-card" role="alert">
          <p class="fc-status-error">${escapeHtml(message)}</p>
          ${onRetry ? `<button type="button" class="fc-retry-btn" data-fc-retry="true">Try Again</button>` : ""}
        </div>
      </div>
    `;
    this.container.querySelector("[data-fc-exit]")?.addEventListener("click", () => {
      if (typeof this.onExit === "function") this.onExit();
    });
    if (onRetry) {
      this.container.querySelector("[data-fc-retry]")?.addEventListener("click", onRetry);
    }
  }

  renderShell() {
    if (!this.container) return;
    this.container.innerHTML = `
      <div class="fc-deck-shell">
        <div class="fc-deck-header">
          <div class="fc-deck-meta">
            <span class="fc-eyebrow">Bonus Flashcards</span>
            <span class="fc-counter" data-fc-counter></span>
          </div>
          <button type="button" class="fc-exit-btn" data-fc-exit="true">Back to Book</button>
        </div>

        <div class="fc-stage">
          <button type="button" class="fc-nav-btn" data-fc-prev aria-label="Previous flashcard">&#8249;</button>

          <div class="fc-viewport" data-fc-viewport>
            <div class="fc-card" data-fc-card role="button" tabindex="0" aria-label="Flashcard — click or drag to flip">
              <div class="fc-face fc-face-front" data-fc-front>
                <div class="fc-face-body" data-fc-front-body></div>
                <div class="fc-sheen" data-fc-sheen-front aria-hidden="true"></div>
                <div class="fc-shade" data-fc-shade-front aria-hidden="true"></div>
              </div>
              <div class="fc-face fc-face-back" data-fc-back>
                <div class="fc-face-body" data-fc-back-body></div>
                <div class="fc-sheen" data-fc-sheen-back aria-hidden="true"></div>
                <div class="fc-shade" data-fc-shade-back aria-hidden="true"></div>
              </div>
            </div>
          </div>

          <button type="button" class="fc-nav-btn" data-fc-next aria-label="Next flashcard">&#8250;</button>
        </div>
      </div>
    `;

    this.cardEl = this.container.querySelector("[data-fc-card]");
    this.frontBodyEl = this.container.querySelector("[data-fc-front-body]");
    this.backBodyEl = this.container.querySelector("[data-fc-back-body]");
    this.sheenFrontEl = this.container.querySelector("[data-fc-sheen-front]");
    this.sheenBackEl = this.container.querySelector("[data-fc-sheen-back]");
    this.shadeFrontEl = this.container.querySelector("[data-fc-shade-front]");
    this.shadeBackEl = this.container.querySelector("[data-fc-shade-back]");
    this.counterEl = this.container.querySelector("[data-fc-counter]");
    this.prevBtn = this.container.querySelector("[data-fc-prev]");
    this.nextBtn = this.container.querySelector("[data-fc-next]");

    this.container.querySelector("[data-fc-exit]")?.addEventListener("click", () => {
      if (typeof this.onExit === "function") this.onExit();
    });
    this.prevBtn?.addEventListener("click", () => this.stepCard(-1));
    this.nextBtn?.addEventListener("click", () => this.stepCard(1));

    this.bindPointerInteractions();
  }

  renderActiveCard() {
    if (!this.cardEl || !this.cards.length) return;
    const card = this.cards[this.currentIndex];
    const total = this.cards.length;

    if (this.counterEl) {
      this.counterEl.textContent = `${this.currentIndex + 1} / ${total}`;
    }
    if (this.prevBtn) {
      const disabled = this.currentIndex <= 0;
      this.prevBtn.disabled = disabled;
      this.prevBtn.classList.toggle("is-edge", disabled);
    }
    if (this.nextBtn) {
      const disabled = this.currentIndex >= total - 1;
      this.nextBtn.disabled = disabled;
      this.nextBtn.classList.toggle("is-edge", disabled);
    }

    if (this.frontBodyEl) {
      this.frontBodyEl.innerHTML = `
        <span class="fc-face-label">Question</span>
        <p class="fc-question-text">${escapeHtml(card.question)}</p>
        <span class="fc-face-hint">Tap or drag to reveal punchline</span>
      `;
    }

    if (this.backBodyEl) {
      const safeImg = normalizeHttpsUrl(card.imageUrl);
      this.backBodyEl.innerHTML = `
        <span class="fc-face-label">Punchline</span>
        <p class="fc-answer-text">${escapeHtml(card.answer)}</p>
        ${
          safeImg
            ? `<div class="fc-media-wrap">
                 <img class="fc-meme-img" src="${escapeHtml(safeImg)}" alt="Card ${this.currentIndex + 1} illustration" loading="eager" decoding="async" referrerpolicy="no-referrer" />
               </div>`
            : ""
        }
        <span class="fc-face-hint">Tap or drag to flip back</span>
      `;
      const imgEl = this.backBodyEl.querySelector(".fc-meme-img");
      if (imgEl) {
        imgEl.addEventListener("error", () => {
          imgEl.closest(".fc-media-wrap")?.remove();
        });
      }
    }

    this.baseAngleDeg = 0;
    this.currentAngleDeg = 0;
    this.applyPose(computeCardPose({ angleDeg: 0, baseAngleDeg: 0 }));
    this.syncAriaLabel();
  }

  syncAriaLabel() {
    if (!this.cardEl) return;
    const face = this.isFlipped ? "Punchline" : "Question";
    this.cardEl.setAttribute(
      "aria-label",
      `Card ${this.currentIndex + 1} of ${this.cards.length}, showing ${face}. Tap or drag to flip.`
    );
  }

  stepCard(delta) {
    if (!this.cards.length) return;
    const nextIdx = clamp(this.currentIndex + delta, 0, this.cards.length - 1);
    if (nextIdx === this.currentIndex) return;
    this.synthSound.play("swipe");
    this.cancelMotion();
    this.currentIndex = nextIdx;
    this.renderActiveCard();
  }

  flip(direction = 1) {
    if (!this.cards.length) return;
    this.synthSound.play("flip");
    const dir = direction >= 0 ? 1 : -1;
    const targetDeg = this.baseAngleDeg + dir * 180;
    this.animateTo(targetDeg, {
      initialVelocity: 0,
      spring: FLASHCARD_SPRING,
      commitTarget: true
    });
  }

  animateTo(targetDeg, { initialVelocity = 0, spring = FLASHCARD_SPRING, commitTarget = true } = {}) {
    if (this.activeRaf) {
      cancelAnimationFrame(this.activeRaf);
      this.activeRaf = null;
    }

    let angle = this.currentAngleDeg;
    let velocity = initialVelocity;
    let lastTime = performance.now();
    const startTime = lastTime;
    let accumulator = 0;

    this.activeAnim = { targetDeg, commitTarget };

    const tick = (now) => {
      const elapsedSec = Math.min(MAX_FRAME_SEC, Math.max(0, (now - lastTime) / 1000));
      lastTime = now;
      accumulator += elapsedSec;

      let settled = false;
      while (accumulator >= FIXED_DT) {
        const next = stepCardSpring({
          angleDeg: angle,
          velocityDegPerSec: velocity,
          targetDeg,
          stiffness: spring.stiffness,
          damping: spring.damping,
          dt: FIXED_DT
        });
        angle = next.angleDeg;
        velocity = next.velocityDegPerSec;
        settled = next.settled;
        accumulator -= FIXED_DT;
        if (settled) break;
      }

      if (now - startTime >= MAX_WALL_MS) {
        angle = targetDeg;
        velocity = 0;
        settled = true;
      }

      this.currentAngleDeg = angle;
      this.activeAnim = { targetDeg, commitTarget, velocity };
      this.applyPose(
        computeCardPose({
          angleDeg: angle,
          baseAngleDeg: this.baseAngleDeg,
          dx: 0,
          dy: 0,
          cardWidth: this.getCardWidth()
        })
      );

      if (settled) {
        this.activeRaf = null;
        this.activeAnim = null;
        this.currentAngleDeg = targetDeg;
        if (commitTarget) {
          this.baseAngleDeg = targetDeg;
        }
        this.applyPose(computeCardPose({ angleDeg: targetDeg, baseAngleDeg: this.baseAngleDeg }));
        this.syncAriaLabel();
        return;
      }

      this.activeRaf = requestAnimationFrame(tick);
    };

    this.activeRaf = requestAnimationFrame(tick);
  }

  applyPose(pose) {
    if (!this.cardEl || !pose) return;
    this.cardEl.style.transformOrigin = `${pose.originX.toFixed(2)}% 50%`;
    this.cardEl.style.transform =
      `rotateY(${pose.rotateY.toFixed(2)}deg) rotateX(${pose.rotateX.toFixed(2)}deg) rotateZ(${pose.rotateZ.toFixed(2)}deg)`;

    const sheenGradient = `linear-gradient(108deg, transparent ${Math.max(0, pose.sheenPosPct - 24).toFixed(1)}%, rgba(255, 255, 255, 0.85) ${pose.sheenPosPct.toFixed(1)}%, transparent ${Math.min(100, pose.sheenPosPct + 24).toFixed(1)}%)`;

    if (this.sheenFrontEl) {
      this.sheenFrontEl.style.background = sheenGradient;
      this.sheenFrontEl.style.opacity = pose.sheenOpacity.toFixed(3);
    }
    if (this.sheenBackEl) {
      this.sheenBackEl.style.background = sheenGradient;
      this.sheenBackEl.style.opacity = (pose.sheenOpacity * 0.85).toFixed(3);
    }

    // Cardstock thickness brightness falloff using gradient opacity only (filter stays none)
    const shadeAlpha = pose.shadeOpacity.toFixed(3);
    if (this.shadeFrontEl) {
      this.shadeFrontEl.style.opacity = shadeAlpha;
    }
    if (this.shadeBackEl) {
      this.shadeBackEl.style.opacity = shadeAlpha;
    }

    // Subtle edge-thickness tone cue near 90 deg mid-flip
    this.cardEl.dataset.midFlip = pose.edgeFactor > 0.45 ? "true" : "false";
  }

  getCardWidth() {
    return this.cardEl ? this.cardEl.clientWidth || 420 : 420;
  }

  cancelMotion() {
    if (this.activeRaf) {
      cancelAnimationFrame(this.activeRaf);
      this.activeRaf = null;
    }
    this.activeAnim = null;
    this.dragState = null;
  }

  destroy() {
    this.cancelMotion();
    this.cardEl = null;
  }

  bindPointerInteractions() {
    const el = this.cardEl;
    if (!el) return;

    el.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 && e.pointerType === "mouse") return;
      if (e.target.closest("button, a, input")) return;

      // Interrupt any active spring cleanly and hand control to the pointer
      const startAngle = this.currentAngleDeg;
      if (this.activeRaf) {
        cancelAnimationFrame(this.activeRaf);
        this.activeRaf = null;
        this.activeAnim = null;
      }

      const now = performance.now();
      this.dragState = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        startAngle,
        lastDx: 0,
        moved: false,
        samples: [{ t: now, angle: startAngle }]
      };
      el.classList.add("is-dragging");
      try {
        el.setPointerCapture(e.pointerId);
      } catch {
        // Ignore if capture is unsupported
      }
    });

    el.addEventListener("pointermove", (e) => {
      const state = this.dragState;
      if (!state || e.pointerId !== state.pointerId) return;

      const dx = e.clientX - state.startX;
      const dy = e.clientY - state.startY;
      if (!state.moved && Math.hypot(dx, dy) >= FLASHCARD_CLICK_MAX_PX) {
        state.moved = true;
      }
      if (!state.moved) return;

      const cardWidth = this.getCardWidth();
      const angleDeg = computeDragAngleDeg({
        baseAngleDeg: state.startAngle,
        dx,
        cardWidth
      });

      state.lastDx = dx;
      this.currentAngleDeg = angleDeg;
      state.samples.push({ t: performance.now(), angle: angleDeg });
      if (state.samples.length > 10) state.samples.shift();

      this.applyPose(
        computeCardPose({
          angleDeg,
          baseAngleDeg: this.baseAngleDeg,
          dx,
          dy,
          cardWidth
        })
      );
    });

    const endDrag = (e) => {
      const state = this.dragState;
      if (!state || e.pointerId !== state.pointerId) return;
      this.dragState = null;
      el.classList.remove("is-dragging");

      try {
        if (el.hasPointerCapture(e.pointerId)) {
          el.releasePointerCapture(e.pointerId);
        }
      } catch {
        // Ignore
      }

      // Tap / click without drag triggers a crisp, well-damped 180deg flip
      if (!state.moved) {
        this.flip(1);
        return;
      }

      const velocity = computeAngularVelocityDegPerSec(state.samples);
      const decision = shouldCommitCardFlip({
        baseAngleDeg: this.baseAngleDeg,
        currentAngleDeg: this.currentAngleDeg,
        velocityDegPerSec: velocity
      });

      if (decision.commit) {
        this.synthSound.play("flip");
      }

      this.animateTo(decision.targetDeg, {
        initialVelocity: velocity,
        spring: decision.commit ? FLASHCARD_SPRING : FLASHCARD_SNAP_SPRING,
        commitTarget: true
      });
    };

    el.addEventListener("pointerup", endDrag);
    el.addEventListener("pointercancel", endDrag);

    el.addEventListener("keydown", (e) => {
      if (e.key === " " || e.key === "Enter") {
        e.preventDefault();
        this.flip(1);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        this.stepCard(1);
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        this.stepCard(-1);
      }
    });
  }
}
