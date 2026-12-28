// =========================================================
// PURE 3D BOOK PAPER PHYSICS & GEOMETRY CALCULATIONS
// Framework-agnostic, zero-DOM module for unit testing & integration
// =========================================================

/**
 * Parse a book trim string such as "6x9", "8.5x8.5", or "5x8"
 * into numeric dimensions and leaf / spread aspect ratios.
 */
export function parseTrimSize(trimSize) {
  const fallback = {
    width: 6,
    height: 9,
    leafRatio: 6 / 9,
    spreadRatio: 12 / 9,
    cssLeafRatio: "6 / 9",
    cssSpreadRatio: "12 / 9"
  };

  if (!trimSize || typeof trimSize !== "string") return fallback;

  const parts = trimSize
    .toLowerCase()
    .replace(/inches|inch|in|px/g, "")
    .split(/[x×/]/)
    .map((part) => parseFloat(part.trim()))
    .filter((num) => Number.isFinite(num) && num > 0);

  if (parts.length !== 2) return fallback;

  const [width, height] = parts;
  return {
    width,
    height,
    leafRatio: width / height,
    spreadRatio: (width * 2) / height,
    cssLeafRatio: `${width} / ${height}`,
    cssSpreadRatio: `${width * 2} / ${height}`
  };
}

export const DEFAULT_SINGLE_PAGE_BREAKPOINT = 1024;
export const DEFAULT_MIN_TWO_PAGE_STAGE_WIDTH = 720;

/**
 * Determine whether the reader should display a single page instead of a
 * side-by-side two-page spread (covers mobile, tablet portrait/landscape <= 1024px,
 * and narrow preview stages where two pages would be cramped).
 */
export function shouldUseSinglePageSpread({
  viewportWidth,
  stageWidth = null,
  singlePageBreakpoint = DEFAULT_SINGLE_PAGE_BREAKPOINT,
  minTwoPageStageWidth = DEFAULT_MIN_TWO_PAGE_STAGE_WIDTH
} = {}) {
  const safeViewport = Number.isFinite(viewportWidth) ? viewportWidth : 1280;
  if (safeViewport <= singlePageBreakpoint) {
    return true;
  }
  if (Number.isFinite(stageWidth) && stageWidth > 0 && stageWidth < minTwoPageStageWidth) {
    return true;
  }
  return false;
}

/**
 * Compute adaptive pixel dimensions for the book frame inside a bounding stage
 * so 6x9, 8.5x8.5, and 5x8 books maintain exact proportions without clipping.
 */
export function computeSpreadFrameSize({
  availableWidth,
  availableHeight,
  trimSize,
  isMobile = false
}) {
  const trim = parseTrimSize(trimSize);
  const targetRatio = isMobile ? trim.leafRatio : trim.spreadRatio;

  const safeW = Math.max(240, Number.isFinite(availableWidth) ? availableWidth : 760);
  const safeH = Math.max(280, Number.isFinite(availableHeight) ? availableHeight : 520);

  let width = safeW;
  let height = width / targetRatio;

  if (height > safeH) {
    height = safeH;
    width = height * targetRatio;
  }

  return {
    width: Math.round(width),
    height: Math.round(height),
    aspectRatio: targetRatio,
    cssAspectRatio: isMobile ? trim.cssLeafRatio : trim.cssSpreadRatio,
    trim
  };
}

/**
 * Compute safe spread-aligned page step and next page index.
 * When hasCover is true, index 0 is the Front Cover and 1..totalPages are interior pages.
 */
export function computeTurnStep({
  currentIndex,
  totalPages,
  delta,
  isMobile = false,
  hasCover = false
}) {
  const step = isMobile ? 1 : 2;
  const safeTotal = Math.max(0, totalPages | 0);
  if (safeTotal === 0 || delta === 0) {
    return { canTurn: false, nextIndex: currentIndex, step };
  }

  const dir = delta > 0 ? 1 : -1;

  if (hasCover) {
    const clamped = Math.max(0, Math.min(currentIndex, safeTotal));
    if (clamped === 0) {
      const nextIndex = dir > 0 ? 1 : 0;
      return {
        canTurn: dir > 0,
        nextIndex,
        step: 1
      };
    }

    const normalizedCurrent = isMobile
      ? clamped
      : clamped % 2 === 1
        ? clamped
        : clamped - 1;

    if (!isMobile && normalizedCurrent === 1 && dir < 0) {
      return { canTurn: true, nextIndex: 0, step: 1 };
    }

    const nextIndex = normalizedCurrent + dir * step;
    const canTurn = nextIndex >= 0 && nextIndex <= safeTotal;
    return {
      canTurn,
      nextIndex: canTurn ? nextIndex : normalizedCurrent,
      step
    };
  }

  const normalizedCurrent = isMobile
    ? Math.max(0, Math.min(currentIndex, safeTotal - 1))
    : Math.max(0, Math.min(currentIndex % 2 === 0 ? currentIndex : currentIndex - 1, safeTotal - 1));

  const nextIndex = normalizedCurrent + dir * step;
  const canTurn = nextIndex >= 0 && nextIndex < safeTotal;

  return {
    canTurn,
    nextIndex: canTurn ? nextIndex : normalizedCurrent,
    step
  };
}

/**
 * Soft feather-glide easing curve for liquid, unhurried paper motion.
 */
export function easeBreeze(t) {
  const c = Math.max(0, Math.min(1, t));
  return Math.pow(Math.sin((c * Math.PI) / 2), 1.35);
}

export function easeLiquidPaper(t) {
  return easeBreeze(t);
}

/**
 * Compute a multi-segment curved paper ribbon across N strips from spine (u = 0)
 * to outer edge (u = 1) so the page bends like soft, liquid paper instead of a rigid plate.
 */
export function evaluateLiquidCurlMesh(
  rawProgress,
  direction = "next",
  stripCount = 7,
  isMobile = false
) {
  const p = Math.max(0, Math.min(1, rawProgress));
  const count = Math.max(3, stripCount | 0);
  const maxAngle = isMobile ? 132 : 180;
  const sign = direction === "next" ? -1 : 1;

  const waveBell = Math.sin(Math.PI * p);
  const spineProg = Math.pow(p, 1.85);
  const edgeProg = 1 - Math.pow(1 - p, 2.25);

  const strips = [];
  let prevAngle = 0;

  for (let i = 0; i < count; i++) {
    const u = count > 1 ? i / (count - 1) : 1;
    const localProg = spineProg + (edgeProg - spineProg) * Math.pow(u, 0.88);
    const curlLip = waveBell * Math.pow(u, 1.35) * (isMobile ? 18 : 24);
    const absCumAngle = Math.min(maxAngle, maxAngle * localProg + curlLip);
    const cumAngleDeg = sign * absCumAngle || 0;
    const deltaAngleDeg = (cumAngleDeg - prevAngle) || 0;
    prevAngle = cumAngleDeg;

    // Normalize proximity to 90deg crest for natural cylindrical paper shading
    const crestDist = Math.abs(absCumAngle - 90) / 90;
    const foldIntensity = Math.max(0, 1 - crestDist);
    const highlightAlpha =
      absCumAngle > 12 && absCumAngle < 168 ? Math.sin((absCumAngle / 180) * Math.PI) * 0.28 : 0;
    const shadowAlpha = foldIntensity * 0.24;

    strips.push({
      index: i,
      u,
      deltaAngleDeg,
      cumAngleDeg,
      showBack: absCumAngle > 90,
      highlightAlpha,
      shadowAlpha
    });
  }

  // Gentle vertical floating tilt (no harsh skewY shear or excessive Z zoom)
  const softTiltX = waveBell * 0.6 || 0;
  const liftZ = waveBell * 4;

  // Dynamic moving shadow across underlying page tracking the rolling crest
  const castShadowAlpha = waveBell * 0.3;
  const gutterShadowAlpha = waveBell * 0.38;
  const foldShadowX = direction === "next" ? 96 - p * 88 : 4 + p * 88;
  const leafOpacity = isMobile && p > 0.78 ? Math.max(0, 1 - (p - 0.78) / 0.22) : 1;

  return {
    progress: p,
    direction,
    stripCount: count,
    liftZ,
    softTiltX,
    castShadowAlpha,
    gutterShadowAlpha,
    foldShadowX,
    leafOpacity,
    strips
  };
}

/**
 * Compute continuous wave-curl parameters for progress p in [0, 1] and direction ("next" | "prev").
 * Kept unified with evaluateLiquidCurlMesh for backward-compatible callers and tests.
 */
export function evaluateWaveFlipFrame(rawProgress, direction = "next", isMobile = false) {
  const p = Math.max(0, Math.min(1, rawProgress));
  const waveBell = Math.sin(Math.PI * p);
  const mesh = evaluateLiquidCurlMesh(p, direction, 7, isMobile);
  const midStrip = mesh.strips[Math.floor(mesh.strips.length / 2)];

  const maxAngle = isMobile ? 132 : 180;
  const sign = direction === "next" ? -1 : 1;
  const angleDeg = sign * p * maxAngle || 0;

  return {
    progress: p,
    direction,
    angleDeg,
    midStripAngleDeg: midStrip ? midStrip.cumAngleDeg : angleDeg,
    waveSkewDeg: 0,
    liftZ: mesh.liftZ,
    sheenX: mesh.foldShadowX,
    sheenOpacity: Math.min(0.95, waveBell * 1.1),
    castShadowAlpha: mesh.castShadowAlpha,
    gutterShadowAlpha: mesh.gutterShadowAlpha,
    creaseShadowAlpha: waveBell * 0.22,
    leafOpacity: mesh.leafOpacity,
    mesh
  };
}

export const DEFAULT_COMMIT_PROGRESS_THRESHOLD = 0.45;
export const DEFAULT_FLICK_VELOCITY_THRESHOLD = 0.65; // px/ms

export const DEFAULT_FLIP_SPRING = {
  stiffness: 185,
  damping: 27.2 // critically damped (~650ms settle, zero harsh bounce)
};

export const DEFAULT_SNAP_BACK_SPRING = {
  stiffness: 210,
  damping: 26.5 // lightly damped (~0.91 zeta) for natural paper return
};

/**
 * Advance a 1D damped spring simulation using sub-stepped semi-implicit Euler.
 * Returns updated { position, velocity, settled }.
 */
export function stepSpring({
  position = 0,
  velocity = 0,
  target = 1,
  stiffness = DEFAULT_FLIP_SPRING.stiffness,
  damping = DEFAULT_FLIP_SPRING.damping,
  dt = 0.016,
  positionEpsilon = 0.0018,
  velocityEpsilon = 0.008
} = {}) {
  const safeDt = Math.max(0, Math.min(0.032, Number.isFinite(dt) ? dt : 0.016));
  const substeps = 2;
  const h = safeDt / substeps;
  let x = position;
  let v = velocity;

  for (let i = 0; i < substeps; i++) {
    const accel = -stiffness * (x - target) - damping * v;
    v += accel * h;
    x += v * h;
  }

  const settled =
    Math.abs(x - target) <= positionEpsilon && Math.abs(v) <= velocityEpsilon;

  return {
    position: settled ? target : x,
    velocity: settled ? 0 : v,
    settled
  };
}

/**
 * Decide whether releasing a dragged page commits the flip or springs back to 0.
 * Commits if normalized progress t >= 0.45 OR |vx| > 0.65 px/ms in the flip direction.
 */
export function shouldCommitFlip({
  progress = 0,
  velocityPxPerMs = 0,
  direction = null,
  canCommit = false,
  commitThreshold = DEFAULT_COMMIT_PROGRESS_THRESHOLD,
  flickVelocityThreshold = DEFAULT_FLICK_VELOCITY_THRESHOLD
} = {}) {
  if (!canCommit || !direction) return false;
  const safeProgress = Math.max(0, Math.min(1, Number.isFinite(progress) ? progress : 0));
  const safeVx = Number.isFinite(velocityPxPerMs) ? velocityPxPerMs : 0;

  if (safeProgress >= commitThreshold) return true;

  if (direction === "next" && safeVx < -flickVelocityThreshold) return true;
  if (direction === "prev" && safeVx > flickVelocityThreshold) return true;

  return false;
}

/**
 * Compute subtle visual paper thickness edge layer count (0..maxLayers)
 * based on remaining unread/read sheets on a side of the spine.
 */
export function computeStackThicknessLayers(sheetCount, maxLayers = 4) {
  const safe = Math.max(0, Math.floor(Number.isFinite(sheetCount) ? sheetCount : 0));
  if (safe === 0) return 0;
  if (safe <= 2) return 1;
  if (safe <= 6) return Math.min(2, maxLayers);
  if (safe <= 12) return Math.min(3, maxLayers);
  return maxLayers;
}

/**
 * Convert horizontal pointer drag offset dx into live paper curl state.
 * Normalized progress t is computed relative to single page width.
 * Includes rubber-band boundary resistance when user drags past the first/last page.
 */
export function computeDragCurlState({
  dx,
  containerWidth,
  pageWidth = null,
  canFlipNext,
  canFlipPrev,
  isMobile = false,
  thresholdRatio = 0.16,
  commitThreshold = DEFAULT_COMMIT_PROGRESS_THRESHOLD
}) {
  const safeContainerWidth = Math.max(220, containerWidth || 640);
  const safePageWidth =
    Number.isFinite(pageWidth) && pageWidth > 0
      ? Math.max(160, pageWidth)
      : isMobile
        ? safeContainerWidth
        : safeContainerWidth / 2;

  if (Math.abs(dx) < 1) {
    return {
      direction: null,
      rawProgress: 0,
      pastThreshold: false,
      canCommit: false,
      frame: evaluateWaveFlipFrame(0, "next", isMobile)
    };
  }

  const direction = dx < 0 ? "next" : "prev";
  const canCommit = direction === "next" ? Boolean(canFlipNext) : Boolean(canFlipPrev);
  const linear = Math.min(1, Math.abs(dx) / safePageWidth);

  // If no page exists in that direction, damp with tactile rubber-band resistance
  const rawProgress = canCommit ? linear : Math.min(0.18, linear * 0.24);
  const legacyThresholdPx = Math.max(42, Math.min(110, safeContainerWidth * thresholdRatio));
  const pastThreshold = canCommit && (rawProgress >= commitThreshold || Math.abs(dx) >= legacyThresholdPx);

  return {
    direction,
    rawProgress,
    pastThreshold,
    canCommit,
    frame: evaluateWaveFlipFrame(rawProgress, direction, isMobile)
  };
}
