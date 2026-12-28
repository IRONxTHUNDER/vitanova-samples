// =========================================================
// LUXURY 3D BOOK SPREAD & PHYSICS PAGE-FLIP ENGINE
// Spring-damper rAF controller for pointer drag/flick,
// mid-flip interruption, queued arrow clicks, canvas-safe
// front/back textures, dynamic gutter shadow & paper stack.
// =========================================================

import {
  parseTrimSize,
  shouldUseSinglePageSpread,
  DEFAULT_SINGLE_PAGE_BREAKPOINT,
  DEFAULT_MIN_TWO_PAGE_STAGE_WIDTH,
  computeSpreadFrameSize,
  computeTurnStep,
  evaluateWaveFlipFrame,
  evaluateLiquidCurlMesh,
  computeDragCurlState,
  stepSpring,
  shouldCommitFlip,
  computeStackThicknessLayers,
  DEFAULT_FLIP_SPRING,
  DEFAULT_SNAP_BACK_SPRING
} from "./pageFlipPhysics.js";

const CURL_STRIP_COUNT = 7;

export class LuxuryBookSpread {
  constructor({
    container,
    stageEl = null,
    renderLeafHtml,
    mountLeafNode = null,
    onPageCommit,
    onFlipStart = null,
    onPrepareTurn = null,
    singlePageBreakpoint = DEFAULT_SINGLE_PAGE_BREAKPOINT,
    minTwoPageStageWidth = DEFAULT_MIN_TWO_PAGE_STAGE_WIDTH,
    mobileBreakpoint = null,
    hasCover = true
  }) {
    if (!container) throw new Error("LuxuryBookSpread requires a container element.");
    this.container = container;
    this.stageEl = stageEl || container.parentElement;
    this.renderLeafHtml = renderLeafHtml;
    this.mountLeafNode = mountLeafNode;
    this.onPageCommit = onPageCommit;
    this.onFlipStart = onFlipStart;
    this.onPrepareTurn = onPrepareTurn;
    this.singlePageBreakpoint =
      mobileBreakpoint !== null ? mobileBreakpoint : singlePageBreakpoint;
    this.minTwoPageStageWidth = minTwoPageStageWidth;
    this.hasCover = hasCover;

    this.book = null;
    this.currentIndex = 0;

    this.activeAnim = null;
    this.dragState = null;
    this.flipQueue = [];

    this.baseEl = null;
    this.underShadowEl = null;
    this.turningLeafEl = null;
    this.stripNodes = [];
    this.turningDirection = null;
    this.turningFromCover = false;
    this.turningToCover = false;

    this.container.setAttribute("data-flip-state", "idle");
    this.bindPointerEvents();
  }

  isSinglePage() {
    const stageWidth = this.stageEl ? this.stageEl.getBoundingClientRect().width : null;
    return shouldUseSinglePageSpread({
      viewportWidth: window.innerWidth,
      stageWidth,
      singlePageBreakpoint: this.singlePageBreakpoint,
      minTwoPageStageWidth: this.minTwoPageStageWidth
    });
  }

  isMobile() {
    return this.isSinglePage();
  }

  getPageWidth() {
    const cw = this.container.clientWidth || 640;
    return this.isSinglePage() ? cw : cw / 2;
  }

  getNormalizedIndex(index = this.currentIndex) {
    if (!this.book || !this.book.Pages.length) return 0;
    if (this.hasCover) {
      const clamped = Math.max(0, Math.min(index, this.book.Pages.length));
      if (clamped === 0) return 0;
      if (this.isMobile()) return clamped;
      return clamped % 2 === 1 ? clamped : clamped - 1;
    }
    const clamped = Math.max(0, Math.min(index, this.book.Pages.length - 1));
    if (this.isMobile()) return clamped;
    return clamped % 2 === 0 ? clamped : clamped - 1;
  }

  setBook(book, initialIndex = 0) {
    this.cancelAllMotion();
    this.book = book;
    this.currentIndex = this.getNormalizedIndex(initialIndex);

    const trim = parseTrimSize(book?.Trim_Size);
    this.container.dataset.bookTrim = book?.Trim_Size || "6x9";
    this.container.style.setProperty("--trim-ratio", trim.cssLeafRatio);
    this.container.style.setProperty("--spread-ratio", trim.cssSpreadRatio);

    this.updateLayout();
    this.renderStaticSpread();
  }

  updateLayout() {
    if (!this.book) return;
    const isSingle = this.isSinglePage();
    const isCompactViewport = window.innerWidth <= 768;
    this.container.classList.toggle("is-single-page", isSingle);

    const stageRect = this.stageEl ? this.stageEl.getBoundingClientRect() : null;
    const fallbackWidth = Math.min(1120, window.innerWidth - (isCompactViewport ? 72 : 120));
    const availableWidth =
      stageRect && stageRect.width > 180
        ? Math.max(240, stageRect.width - (isCompactViewport ? 76 : 116))
        : fallbackWidth;
    const availableHeight = Math.max(280, Math.min(590, window.innerHeight * 0.6));

    const frame = computeSpreadFrameSize({
      availableWidth,
      availableHeight,
      trimSize: this.book.Trim_Size,
      isMobile: isSingle
    });

    this.container.style.width = `${frame.width}px`;
    this.container.style.minHeight = `${frame.height}px`;
    this.container.style.height = `${frame.height}px`;
    this.container.dataset.aspectRatio = frame.aspectRatio.toFixed(3);
  }

  updateStackThickness(index = this.currentIndex) {
    if (!this.book) {
      this.container.dataset.stackLeft = "0";
      this.container.dataset.stackRight = "0";
      return;
    }
    const total = this.book.Pages.length;
    const isSingle = this.isSinglePage();
    const isCover = this.hasCover && index === 0;

    if (isCover) {
      this.container.dataset.stackLeft = "0";
      this.container.dataset.stackRight = String(computeStackThicknessLayers(total));
      return;
    }

    const leftSheets = Math.max(0, isSingle ? index : Math.floor(index / 2));
    const rightSheets = Math.max(0, isSingle ? total - index : Math.floor((total - index) / 2));
    this.container.dataset.stackLeft = String(computeStackThicknessLayers(leftSheets));
    this.container.dataset.stackRight = String(computeStackThicknessLayers(rightSheets));
  }

  cancelAllMotion() {
    if (this.activeAnim && this.activeAnim.rafId) {
      cancelAnimationFrame(this.activeAnim.rafId);
    }
    this.activeAnim = null;
    this.dragState = null;
    this.flipQueue = [];
    this.turningDirection = null;
    this.turningFromCover = false;
    this.turningToCover = false;
    this.stripNodes = [];
    this.container.classList.remove("is-dragging", "is-flipping", "flip-next", "flip-prev");
    this.container.style.setProperty("--drag-progress", "0");
    this.container.style.setProperty("--gutter-shadow-opacity", "0");
    this.container.setAttribute("data-flip-state", "idle");
    if (this.turningLeafEl) {
      this.turningLeafEl.remove();
      this.turningLeafEl = null;
    }
  }

  settleInFlightFlip() {
    if (!this.activeAnim) return;
    const { rafId, commitOnFinish, targetIndex } = this.activeAnim;
    if (rafId) cancelAnimationFrame(rafId);
    this.activeAnim = null;
    if (commitOnFinish) {
      this.currentIndex = this.getNormalizedIndex(targetIndex);
    }
    this.unmountTurningLeaf();
    this.renderStaticSpread();
    if (commitOnFinish && typeof this.onPageCommit === "function") {
      this.onPageCommit(this.currentIndex);
    }
  }

  createLeafElement(leafIdx, options = {}) {
    if (typeof this.mountLeafNode === "function") {
      const customNode = this.mountLeafNode(this.book, leafIdx, options);
      if (customNode) return customNode;
    }
    const wrapper = document.createElement("div");
    wrapper.innerHTML = this.renderLeafHtml(this.book, leafIdx);
    return wrapper.firstElementChild || wrapper;
  }

  renderStaticSpread() {
    if (!this.book) return;
    this.currentIndex = this.getNormalizedIndex(this.currentIndex);
    const isMobile = this.isSinglePage();
    const isCover = this.hasCover && this.currentIndex === 0;

    this.container.classList.toggle("is-single-page", isMobile);
    this.container.classList.toggle("is-cover", isCover);
    this.container.classList.toggle("is-cover-mode", isCover && !isMobile);
    this.container.style.setProperty("--cover-shift", isCover && !isMobile ? "-25%" : "0%");
    this.container.style.setProperty("--gutter-shadow-opacity", "0");
    this.updateStackThickness(this.currentIndex);

    this.container.innerHTML = "";
    const base = document.createElement("div");
    base.className = "book-base";

    if (isMobile) {
      base.appendChild(
        this.createLeafElement(this.currentIndex, {
          side: isCover ? "cover" : "single",
          isTurningSlice: false
        })
      );
    } else if (isCover) {
      const voidSlot = document.createElement("div");
      voidSlot.className = "cover-void-slot";
      voidSlot.setAttribute("aria-hidden", "true");
      base.appendChild(voidSlot);
      base.appendChild(
        this.createLeafElement(0, { side: "cover", isTurningSlice: false })
      );
    } else {
      const leftIdx = this.currentIndex;
      const rightIdx = leftIdx + 1;
      base.appendChild(
        this.createLeafElement(leftIdx, { side: "left", isTurningSlice: false })
      );
      base.appendChild(
        this.createLeafElement(rightIdx, { side: "right", isTurningSlice: false })
      );
    }

    const underShadow = document.createElement("div");
    underShadow.className = "book-under-shadow";
    underShadow.setAttribute("aria-hidden", "true");
    base.appendChild(underShadow);

    this.baseEl = base;
    this.underShadowEl = underShadow;
    this.container.appendChild(base);
  }

  unmountTurningLeaf() {
    this.turningDirection = null;
    this.turningFromCover = false;
    this.turningToCover = false;
    this.stripNodes = [];
    this.container.classList.remove("is-dragging", "is-flipping", "flip-next", "flip-prev");
    this.container.style.setProperty("--drag-progress", "0");
    this.container.style.setProperty("--gutter-shadow-opacity", "0");
    this.container.setAttribute("data-flip-state", "idle");
    if (this.turningLeafEl) {
      this.turningLeafEl.remove();
      this.turningLeafEl = null;
    }
  }

  prepareFlipStage(direction, targetIndex) {
    if (!this.book) return;
    const isMobile = this.isMobile();
    const cur = this.getNormalizedIndex(this.currentIndex);
    const next = this.getNormalizedIndex(targetIndex);
    const fromCover = this.hasCover && cur === 0;
    const toCover = this.hasCover && next === 0;

    if (typeof this.onPrepareTurn === "function") {
      this.onPrepareTurn(cur, next, direction);
    }

    this.turningDirection = direction;
    this.turningFromCover = fromCover;
    this.turningToCover = toCover;
    this.stripNodes = [];
    this.container.innerHTML = "";

    this.container.classList.remove("is-cover");
    this.container.classList.toggle("is-cover-mode", !isMobile && (fromCover || toCover));
    this.updateStackThickness(cur);

    const base = document.createElement("div");
    base.className = "book-base";

    if (isMobile) {
      base.appendChild(
        this.createLeafElement(next, {
          side: toCover ? "cover" : "single",
          isTurningSlice: false
        })
      );
    } else if (fromCover && direction === "next") {
      const voidSlot = document.createElement("div");
      voidSlot.className = "cover-void-slot";
      voidSlot.setAttribute("aria-hidden", "true");
      base.appendChild(voidSlot);
      base.appendChild(
        this.createLeafElement(next + 1, { side: "right", isTurningSlice: false })
      );
    } else if (toCover && direction === "prev") {
      const voidSlot = document.createElement("div");
      voidSlot.className = "cover-void-slot";
      voidSlot.setAttribute("aria-hidden", "true");
      base.appendChild(voidSlot);
      base.appendChild(
        this.createLeafElement(cur + 1, { side: "right", isTurningSlice: false })
      );
    } else if (direction === "next") {
      base.appendChild(
        this.createLeafElement(cur, { side: "left", isTurningSlice: false })
      );
      base.appendChild(
        this.createLeafElement(next + 1, { side: "right", isTurningSlice: false })
      );
    } else {
      base.appendChild(
        this.createLeafElement(next, { side: "left", isTurningSlice: false })
      );
      base.appendChild(
        this.createLeafElement(cur + 1, { side: "right", isTurningSlice: false })
      );
    }

    const underShadow = document.createElement("div");
    underShadow.className = `book-under-shadow is-${direction}`;
    underShadow.setAttribute("aria-hidden", "true");
    base.appendChild(underShadow);

    const frontLeafIdx = isMobile
      ? cur
      : fromCover && direction === "next"
        ? 0
        : direction === "next"
          ? cur + 1
          : cur;

    const backLeafIdx = isMobile
      ? null
      : fromCover && direction === "next"
        ? next
        : toCover && direction === "prev"
          ? 0
          : direction === "next"
            ? next
            : next + 1;

    const leaf = document.createElement("div");
    leaf.className = `turning-leaf is-${direction}${isMobile ? " is-mobile" : ""}`;
    leaf.setAttribute("aria-hidden", "true");

    let parentContainer = leaf;
    const stripNodes = [];

    for (let i = 0; i < CURL_STRIP_COUNT; i++) {
      const strip = document.createElement("div");
      const isRoot = i === 0;
      const isOuter = i === CURL_STRIP_COUNT - 1;
      strip.className =
        `curl-strip${isRoot ? " curl-strip-root" : ""}${isOuter ? " curl-strip-outer" : ""}`;

      const frontSliceIndex = direction === "next" ? i : CURL_STRIP_COUNT - 1 - i;
      const backSliceIndex = direction === "next" ? CURL_STRIP_COUNT - 1 - i : i;

      const frontFace = document.createElement("div");
      frontFace.className = `curl-slice-face curl-slice-front ${direction === "next" ? "is-recto" : "is-verso"}`;
      const frontContent = document.createElement("div");
      frontContent.className = "curl-slice-content";

      const frontNode = this.createLeafElement(frontLeafIdx, {
        side: frontLeafIdx === 0 ? "cover" : direction === "next" ? "right" : "left",
        isTurningSlice: true,
        sliceIndex: frontSliceIndex,
        sliceCount: CURL_STRIP_COUNT
      });

      if (frontNode.dataset.sliceExact === "true") {
        frontContent.style.width = "100%";
        frontContent.style.left = "0%";
      } else {
        const frontLeftPct = -(frontSliceIndex * 100);
        frontContent.style.width = `${CURL_STRIP_COUNT * 100}%`;
        frontContent.style.left = `${frontLeftPct}%`;
      }
      frontContent.appendChild(frontNode);

      const frontShade = document.createElement("div");
      frontShade.className = "curl-slice-shade";
      frontFace.appendChild(frontContent);
      frontFace.appendChild(frontShade);

      const backFace = document.createElement("div");
      backFace.className = `curl-slice-face curl-slice-back ${direction === "next" ? "is-verso" : "is-recto"}`;
      const backContent = document.createElement("div");
      backContent.className = "curl-slice-content";

      if (backLeafIdx === null) {
        const versoBlank = document.createElement("div");
        versoBlank.className = "page-leaf page-leaf-verso";
        backContent.style.width = "100%";
        backContent.style.left = "0%";
        backContent.appendChild(versoBlank);
      } else {
        const backNode = this.createLeafElement(backLeafIdx, {
          side: backLeafIdx === 0 ? "cover" : direction === "next" ? "left" : "right",
          isTurningSlice: true,
          sliceIndex: backSliceIndex,
          sliceCount: CURL_STRIP_COUNT
        });

        if (backNode.dataset.sliceExact === "true") {
          backContent.style.width = "100%";
          backContent.style.left = "0%";
        } else {
          const backLeftPct = -(backSliceIndex * 100);
          backContent.style.width = `${CURL_STRIP_COUNT * 100}%`;
          backContent.style.left = `${backLeftPct}%`;
        }
        backContent.appendChild(backNode);
      }

      const backShade = document.createElement("div");
      backShade.className = "curl-slice-shade";
      backFace.appendChild(backContent);
      backFace.appendChild(backShade);

      strip.appendChild(frontFace);
      strip.appendChild(backFace);
      parentContainer.appendChild(strip);

      stripNodes.push({
        stripEl: strip,
        frontEl: frontFace,
        backEl: backFace,
        frontShadeEl: frontShade,
        backShadeEl: backShade
      });

      parentContainer = strip;
    }

    this.baseEl = base;
    this.underShadowEl = underShadow;
    this.turningLeafEl = leaf;
    this.stripNodes = stripNodes;

    this.container.appendChild(base);
    this.container.appendChild(leaf);
  }

  applyWaveFrame(frame) {
    if (!this.turningLeafEl) return;
    const isMobile = this.isMobile();
    const mesh =
      frame.mesh ||
      evaluateLiquidCurlMesh(frame.progress, frame.direction, CURL_STRIP_COUNT, isMobile);

    this.turningLeafEl.style.transform =
      `translateZ(${mesh.liftZ.toFixed(2)}px) rotateX(${mesh.softTiltX.toFixed(2)}deg)`;

    const faceOpacity = mesh.leafOpacity < 0.999 ? mesh.leafOpacity.toFixed(3) : "";

    for (let i = 0; i < this.stripNodes.length; i++) {
      const node = this.stripNodes[i];
      const stripData = mesh.strips[i];
      if (!node || !stripData) continue;

      node.stripEl.style.transform = `rotateY(${stripData.deltaAngleDeg.toFixed(2)}deg)`;

      // Explicit visibility switch prevents mirrored back-face text bleed past 90deg
      node.frontEl.style.visibility = stripData.showBack ? "hidden" : "visible";
      node.backEl.style.visibility = stripData.showBack ? "visible" : "hidden";
      node.frontEl.style.opacity = faceOpacity;
      node.backEl.style.opacity = faceOpacity;

      const shadeColor =
        stripData.highlightAlpha > stripData.shadowAlpha
          ? `rgba(255, 253, 246, ${stripData.highlightAlpha.toFixed(3)})`
          : `rgba(88, 66, 38, ${stripData.shadowAlpha.toFixed(3)})`;
      if (stripData.showBack) {
        node.backShadeEl.style.background = shadeColor;
      } else {
        node.frontShadeEl.style.background = shadeColor;
      }
    }

    if (this.underShadowEl) {
      this.underShadowEl.style.setProperty("--fold-x", `${mesh.foldShadowX.toFixed(1)}%`);
      const underOpacity = isMobile ? mesh.castShadowAlpha * 0.8 : mesh.castShadowAlpha;
      this.underShadowEl.style.opacity = underOpacity.toFixed(3);
    }

    // Dynamic inner spine/gutter shadow deepens near t = 0.5
    const gutterOpacity = mesh.gutterShadowAlpha ?? Math.sin(Math.PI * mesh.progress) * 0.36;
    this.container.style.setProperty("--gutter-shadow-opacity", gutterOpacity.toFixed(3));

    const signedProgress = mesh.direction === "next" ? -mesh.progress : mesh.progress;
    this.container.style.setProperty("--drag-progress", signedProgress.toFixed(3));

    if (!isMobile && this.hasCover) {
      let coverShiftPct = 0;
      if (this.turningFromCover) {
        coverShiftPct = -25 * (1 - mesh.progress);
      } else if (this.turningToCover) {
        coverShiftPct = -25 * mesh.progress;
      }
      this.container.style.setProperty("--cover-shift", `${coverShiftPct.toFixed(3)}%`);
    }
  }

  animateSpringTurn({
    direction,
    fromProgress,
    initialVelocity = 0,
    toProgress,
    targetIndex,
    commitOnFinish,
    spring = DEFAULT_FLIP_SPRING
  }) {
    const isMobile = this.isMobile();

    this.container.classList.remove("is-dragging", "flip-next", "flip-prev");
    this.container.classList.add("is-flipping", direction === "next" ? "flip-next" : "flip-prev");
    this.container.setAttribute("data-flip-state", "animating");

    const startTime = performance.now();
    let pos = Math.max(0, Math.min(1, fromProgress));
    let vel = initialVelocity;
    let lastTime = startTime;
    let accumulator = 0;
    const FIXED_DT = 1 / 60;
    const MAX_WALL_MS = 950;

    const step = (now) => {
      if (!this.activeAnim) return;
      const elapsedSec = Math.min(0.25, Math.max(0, (now - lastTime) / 1000));
      lastTime = now;
      accumulator += elapsedSec;

      let settled = false;
      while (accumulator >= FIXED_DT) {
        const next = stepSpring({
          position: pos,
          velocity: vel,
          target: toProgress,
          stiffness: spring.stiffness,
          damping: spring.damping,
          dt: FIXED_DT
        });
        pos = next.position;
        vel = next.velocity;
        accumulator -= FIXED_DT;
        if (next.settled) {
          settled = true;
          break;
        }
      }

      if (!settled && now - startTime >= MAX_WALL_MS) {
        pos = toProgress;
        vel = 0;
        settled = true;
      }

      const clampedPos = Math.max(0, Math.min(1, pos));
      this.activeAnim.position = clampedPos;
      this.activeAnim.velocity = vel;

      const frame = evaluateWaveFlipFrame(clampedPos, direction, isMobile);
      this.applyWaveFrame(frame);

      if (!settled) {
        this.activeAnim.rafId = requestAnimationFrame(step);
      } else {
        this.activeAnim = null;
        if (commitOnFinish) {
          this.currentIndex = this.getNormalizedIndex(targetIndex);
        }
        this.unmountTurningLeaf();
        this.renderStaticSpread();
        if (commitOnFinish && typeof this.onPageCommit === "function") {
          this.onPageCommit(this.currentIndex);
        }
        this.drainFlipQueue();
      }
    };

    this.activeAnim = {
      rafId: requestAnimationFrame(step),
      position: pos,
      velocity: vel,
      direction,
      targetIndex,
      commitOnFinish
    };
  }

  drainFlipQueue() {
    if (!this.flipQueue.length || this.activeAnim || this.dragState) return;
    const nextDelta = this.flipQueue.shift();
    this.executeTurn(nextDelta);
  }

  executeTurn(delta) {
    if (!this.book) return false;
    const stepInfo = computeTurnStep({
      currentIndex: this.currentIndex,
      totalPages: this.book.Pages.length,
      delta,
      isMobile: this.isMobile(),
      hasCover: this.hasCover
    });
    if (!stepInfo.canTurn) return false;

    const direction = delta > 0 ? "next" : "prev";
    if (typeof this.onFlipStart === "function") {
      this.onFlipStart(direction);
    }

    this.prepareFlipStage(direction, stepInfo.nextIndex);
    this.applyWaveFrame(evaluateWaveFlipFrame(0, direction, this.isMobile()));

    this.animateSpringTurn({
      direction,
      fromProgress: 0,
      initialVelocity: 0,
      toProgress: 1,
      targetIndex: stepInfo.nextIndex,
      commitOnFinish: true,
      spring: DEFAULT_FLIP_SPRING
    });

    return true;
  }

  turn(delta) {
    if (!this.book) return false;
    if (this.dragState) return false;

    // Queue rapid arrow clicks cleanly instead of snapping mid-animation
    if (this.activeAnim) {
      if (this.flipQueue.length < 3) {
        this.flipQueue.push(delta > 0 ? 1 : -1);
      }
      return true;
    }

    return this.executeTurn(delta);
  }

  canTurn(delta) {
    if (!this.book) return false;
    return computeTurnStep({
      currentIndex: this.currentIndex,
      totalPages: this.book.Pages.length,
      delta,
      isMobile: this.isMobile(),
      hasCover: this.hasCover
    }).canTurn;
  }

  refreshCurrentSpread() {
    if (!this.book) return;
    this.settleInFlightFlip();
    this.updateLayout();
    this.renderStaticSpread();
  }

  bindPointerEvents() {
    const computeVelocity = (samples) => {
      if (!samples || samples.length < 2) return 0;
      const latest = samples[samples.length - 1];
      let earliest = samples[0];
      for (let i = samples.length - 2; i >= 0; i--) {
        if (latest.t - samples[i].t >= 20) {
          earliest = samples[i];
          break;
        }
      }
      const dtMs = latest.t - earliest.t;
      if (dtMs <= 0) return 0;
      return (latest.x - earliest.x) / dtMs; // px/ms
    };

    this.container.addEventListener("pointerdown", (e) => {
      if (!this.book) return;
      if (e.button !== undefined && e.button !== 0 && e.pointerType === "mouse") return;
      if (e.target.closest("button, a, input, select, textarea")) return;

      const now = performance.now();

      // Mid-flip interruption: cancel spring & hand live control smoothly to pointer
      if (this.activeAnim && this.turningLeafEl && this.turningDirection) {
        if (this.activeAnim.rafId) cancelAnimationFrame(this.activeAnim.rafId);
        const grabbedProgress = Math.max(0, Math.min(1, this.activeAnim.position || 0));
        const grabbedDirection = this.turningDirection;
        const grabbedTarget = this.activeAnim.targetIndex;
        const grabbedCommit = this.activeAnim.commitOnFinish;
        this.activeAnim = null;
        this.flipQueue = [];

        this.container.classList.remove("is-flipping");
        this.container.classList.add("is-dragging");
        this.container.setAttribute("data-flip-state", "dragging");

        this.dragState = {
          pointerId: e.pointerId,
          startX: e.clientX,
          lastDx: 0,
          interrupted: true,
          baseProgress: grabbedProgress,
          activated: true,
          direction: grabbedDirection,
          targetIndex: grabbedTarget,
          canCommit: grabbedCommit || grabbedTarget !== this.currentIndex,
          samples: [{ x: e.clientX, t: now }],
          lastProgress: grabbedProgress
        };
      } else {
        this.dragState = {
          pointerId: e.pointerId,
          startX: e.clientX,
          lastDx: 0,
          interrupted: false,
          baseProgress: 0,
          activated: false,
          direction: null,
          targetIndex: this.currentIndex,
          canCommit: false,
          samples: [{ x: e.clientX, t: now }],
          lastProgress: 0
        };
      }

      try {
        this.container.setPointerCapture(e.pointerId);
      } catch {
        // Ignore if pointer capture unavailable
      }
    });

    this.container.addEventListener("pointermove", (e) => {
      if (!this.dragState || e.pointerId !== this.dragState.pointerId) return;
      const state = this.dragState;
      const now = performance.now();
      const dx = e.clientX - state.startX;
      state.lastDx = dx;

      state.samples.push({ x: e.clientX, t: now });
      while (state.samples.length > 6 && now - state.samples[0].t > 120) {
        state.samples.shift();
      }

      const isMobile = this.isMobile();
      const pageWidth = this.getPageWidth();

      if (state.interrupted && state.direction) {
        const deltaProg =
          state.direction === "next" ? -dx / pageWidth : dx / pageWidth;
        const clamped = Math.max(0, Math.min(1, state.baseProgress + deltaProg));
        state.lastProgress = clamped;
        this.applyWaveFrame(evaluateWaveFlipFrame(clamped, state.direction, isMobile));
        return;
      }

      if (!state.activated) {
        if (Math.abs(dx) < 5) return;
        state.activated = true;
        this.container.classList.add("is-dragging");
        this.container.setAttribute("data-flip-state", "dragging");
      }

      const canNext = this.canTurn(1);
      const canPrev = this.canTurn(-1);
      const curl = computeDragCurlState({
        dx,
        containerWidth: this.container.clientWidth,
        pageWidth,
        canFlipNext: canNext,
        canFlipPrev: canPrev,
        isMobile
      });

      if (!curl.direction) return;
      if (this.hasCover && this.currentIndex === 0 && curl.direction === "prev") {
        return;
      }

      if (this.turningDirection !== curl.direction) {
        const delta = curl.direction === "next" ? 1 : -1;
        const stepInfo = computeTurnStep({
          currentIndex: this.currentIndex,
          totalPages: this.book.Pages.length,
          delta,
          isMobile,
          hasCover: this.hasCover
        });
        if (stepInfo.canTurn && typeof this.onFlipStart === "function") {
          this.onFlipStart(curl.direction);
        }
        state.direction = curl.direction;
        state.targetIndex = stepInfo.nextIndex;
        state.canCommit = stepInfo.canTurn;
        this.prepareFlipStage(curl.direction, stepInfo.nextIndex);
      }

      state.lastProgress = curl.rawProgress;
      this.applyWaveFrame(curl.frame);
    });

    const endDrag = (e) => {
      if (!this.dragState || e.pointerId !== this.dragState.pointerId) return;
      const state = this.dragState;
      this.dragState = null;

      try {
        if (this.container.hasPointerCapture(e.pointerId)) {
          this.container.releasePointerCapture(e.pointerId);
        }
      } catch {
        // Ignore
      }

      if (!state.activated || !state.direction) {
        this.unmountTurningLeaf();
        return;
      }

      const vx = computeVelocity(state.samples); // px/ms
      const pageWidth = this.getPageWidth();
      const shouldCommit = shouldCommitFlip({
        progress: state.lastProgress,
        velocityPxPerMs: vx,
        direction: state.direction,
        canCommit: state.canCommit
      });

      // Convert pointer px/ms into normalized progress/sec velocity for spring handoff
      const signedProgressVel =
        state.direction === "next" ? (-vx * 1000) / pageWidth : (vx * 1000) / pageWidth;
      const clampedInitVel = Math.max(-4.5, Math.min(4.5, signedProgressVel));

      if (shouldCommit) {
        this.animateSpringTurn({
          direction: state.direction,
          fromProgress: state.lastProgress,
          initialVelocity: clampedInitVel,
          toProgress: 1,
          targetIndex: state.targetIndex,
          commitOnFinish: true,
          spring: DEFAULT_FLIP_SPRING
        });
      } else {
        this.animateSpringTurn({
          direction: state.direction,
          fromProgress: state.lastProgress,
          initialVelocity: clampedInitVel * 0.5,
          toProgress: 0,
          targetIndex: this.currentIndex,
          commitOnFinish: false,
          spring: DEFAULT_SNAP_BACK_SPRING
        });
      }
    };

    this.container.addEventListener("pointerup", endDrag);
    this.container.addEventListener("pointercancel", endDrag);
  }
}
