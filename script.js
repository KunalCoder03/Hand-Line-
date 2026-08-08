"use strict";

const CONFIG = {
  smoothing: 0.54,
  pinchDistance: 0.05,
  openSpread: 0.19,
  fistCurlMargin: 0.015,
  pluckVelocity: 34,
  pluckDecayMs: 500,
  pinchRippleMs: 200,
  maxRenderDpr: 1.35,
  cameraWidth: 640,
  cameraHeight: 480,
  spreadScale: 0.45,
  handsOptions: {
    maxNumHands: 2,
    modelComplexity: 0,
    minDetectionConfidence: 0.7,
    minTrackingConfidence: 0.7,
  },
};

const FINGERS = [
  { name: "thumb", tip: 4, lower: 2, color: "#ff2fd0" },
  { name: "index", tip: 8, lower: 6, color: "#00eaff" },
  { name: "middle", tip: 12, lower: 10, color: "#39ff88" },
  { name: "ring", tip: 16, lower: 14, color: "#a259ff" },
  { name: "pinky", tip: 20, lower: 18, color: "#ffd93d" },
];

const HAND_CONNECTIONS = [
  [0, 1], [1, 2], [2, 3], [3, 4],
  [0, 5], [5, 6], [6, 7], [7, 8],
  [0, 9], [9, 10], [10, 11], [11, 12],
  [0, 13], [13, 14], [14, 15], [15, 16],
  [0, 17], [17, 18], [18, 19], [19, 20],
  [5, 9], [9, 13], [13, 17],
];

const video = document.getElementById("webcam");
const canvas = document.getElementById("overlay");
const ctx = canvas.getContext("2d");
const startGate = document.getElementById("startGate");
const startButton = document.getElementById("startButton");
const loading = document.getElementById("loading");
const statusToast = document.getElementById("statusToast");
const handsValue = document.getElementById("handsValue");
const fpsValue = document.getElementById("fpsValue");
const gestureValue = document.getElementById("gestureValue");
const spreadValue = document.getElementById("spreadValue");

let mediaPipeHands = null;
let camera = null;
let renderFrame = 0;
let lastRenderTime = performance.now();
let fpsSmoothed = 0;
let latestHands = [];
let visibleHands = [];
let particles = [];
let pinchRipples = [];
let dpr = 1;
let viewWidth = 0;
let viewHeight = 0;
let videoRect = { x: 0, y: 0, width: 1, height: 1 };
let lastGesture = "Fist";
let lastSpread = 0;
const spreadSamples = [];

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function distance(a, b) {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  return Math.hypot(dx, dy);
}

function showStatus(message) {
  statusToast.textContent = message;
  statusToast.classList.remove("is-hidden");
}

function hideStatus() {
  statusToast.classList.add("is-hidden");
}

function resizeCanvas() {
  const rect = canvas.getBoundingClientRect();
  dpr = Math.min(window.devicePixelRatio || 1, CONFIG.maxRenderDpr);
  viewWidth = Math.max(1, Math.round(rect.width));
  viewHeight = Math.max(1, Math.round(rect.height));
  canvas.width = Math.round(viewWidth * dpr);
  canvas.height = Math.round(viewHeight * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  updateVideoRect();
  seedParticles();
}

function updateVideoRect() {
  const sourceWidth = video.videoWidth || CONFIG.cameraWidth;
  const sourceHeight = video.videoHeight || CONFIG.cameraHeight;
  const sourceAspect = sourceWidth / sourceHeight;
  const viewAspect = viewWidth / viewHeight;

  if (viewAspect > sourceAspect) {
    videoRect.height = viewHeight;
    videoRect.width = viewHeight * sourceAspect;
    videoRect.x = (viewWidth - videoRect.width) * 0.5;
    videoRect.y = 0;
  } else {
    videoRect.width = viewWidth;
    videoRect.height = viewWidth / sourceAspect;
    videoRect.x = 0;
    videoRect.y = (viewHeight - videoRect.height) * 0.5;
  }
}

function toScreen(point) {
  // MediaPipe sees the unmirrored camera frame. The video is mirrored, so x is flipped.
  return {
    x: videoRect.x + (1 - point.x) * videoRect.width,
    y: videoRect.y + point.y * videoRect.height,
    z: point.z || 0,
  };
}

function seedParticles() {
  const count = clamp(Math.round((viewWidth * viewHeight) / 32000), 24, 64);
  particles = Array.from({ length: count }, () => createParticle(true));
}

function createParticle(randomY = false) {
  const glyphs = ["", "", "", "+", "x", "*"];
  const isCyan = Math.random() > 0.82;
  return {
    x: Math.random() * viewWidth,
    y: randomY ? Math.random() * viewHeight : viewHeight + 16,
    vx: (Math.random() - 0.5) * 0.16,
    vy: -0.12 - Math.random() * 0.34,
    size: 0.8 + Math.random() * 2.2,
    alpha: 0.1 + Math.random() * 0.3,
    glyph: glyphs[Math.floor(Math.random() * glyphs.length)],
    color: isCyan ? "#00eaff" : "#ffffff",
    phase: Math.random() * Math.PI * 2,
  };
}

function drawParticles(dt) {
  ctx.save();
  for (const particle of particles) {
    particle.phase += dt * 0.001;
    particle.x += particle.vx * dt + Math.sin(particle.phase) * 0.025 * dt;
    particle.y += particle.vy * dt;

    if (particle.y < -20 || particle.x < -30 || particle.x > viewWidth + 30) {
      Object.assign(particle, createParticle(false));
    }

    ctx.globalAlpha = particle.alpha;
    ctx.fillStyle = particle.color;
    if (particle.glyph) {
      ctx.font = `${8 + particle.size * 2}px ui-monospace, monospace`;
      ctx.fillText(particle.glyph, particle.x, particle.y);
    } else {
      ctx.beginPath();
      ctx.arc(particle.x, particle.y, particle.size, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  ctx.restore();
}

function buildHand(rawLandmarks, handednessLabel, index) {
  const landmarks = rawLandmarks.map(toScreen);
  const xs = landmarks.map((point) => point.x);
  const ys = landmarks.map((point) => point.y);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const centerX = (minX + maxX) / 2;
  const width = Math.max(90, maxX - minX);
  const anchorY = clamp(minY - Math.max(84, width * 0.62), 28, viewHeight * 0.42);

  // Hands use opposite anchor directions to make two-hand play create crossings.
  const side = index === 0 ? -1 : 1;
  const fanWidth = Math.max(120, width * 1.24);
  const anchorCenter = clamp(centerX + side * fanWidth * 0.55, 56, viewWidth - 56);
  const anchors = FINGERS.map((_, fingerIndex) => ({
    x: clamp(anchorCenter + (fingerIndex - 2) * (fanWidth / 5.2), 34, viewWidth - 34),
    y: anchorY + Math.abs(fingerIndex - 2) * 10,
  }));

  const tips = FINGERS.map((finger) => landmarks[finger.tip]);
  const thumbIndexDistance = distance(rawLandmarks[4], rawLandmarks[8]);
  const adjacentSpread = (
    distance(rawLandmarks[4], rawLandmarks[8]) +
    distance(rawLandmarks[8], rawLandmarks[12]) +
    distance(rawLandmarks[12], rawLandmarks[16]) +
    distance(rawLandmarks[16], rawLandmarks[20])
  ) / 4;

  const fingersExtended = FINGERS.map((finger) => {
    if (finger.name === "thumb") {
      return distance(rawLandmarks[4], rawLandmarks[0]) > distance(rawLandmarks[2], rawLandmarks[0]) + 0.035;
    }
    return rawLandmarks[finger.tip].y < rawLandmarks[finger.lower].y - CONFIG.fistCurlMargin;
  });

  let gesture = "Fist";
  const isPinching = thumbIndexDistance < CONFIG.pinchDistance;
  if (isPinching) {
    gesture = "PINCH!";
  } else if (fingersExtended.every(Boolean) && adjacentSpread > CONFIG.openSpread) {
    gesture = "Open Hand";
  }

  return {
    id: `${handednessLabel || "hand"}-${index}`,
    alpha: 1,
    rawLandmarks,
    landmarks,
    anchors,
    tips,
    gesture,
    isPinching,
    spread: clamp((adjacentSpread / CONFIG.spreadScale) * 100, 0, 100),
    strings: FINGERS.map(() => ({ vibration: 0, phase: Math.random() * Math.PI * 2, velocity: 0 })),
  };
}

function mergeHands(detectedHands) {
  latestHands = detectedHands;
}

function updateVisibleHands(dt) {
  const nextHands = [];
  const usedPrevious = new Set();

  latestHands.forEach((detected, detectedIndex) => {
    const previousIndex = visibleHands.findIndex((hand, index) => !usedPrevious.has(index) && hand.id === detected.id);
    const previous = previousIndex >= 0 ? visibleHands[previousIndex] : visibleHands[detectedIndex];

    if (!previous) {
      if (detected.isPinching) {
        addPinchRipple(getPinchPoint(detected));
      }
      nextHands.push(detected);
      return;
    }

    usedPrevious.add(previousIndex >= 0 ? previousIndex : detectedIndex);
    const smooth = CONFIG.smoothing;
    const hand = {
      ...detected,
      alpha: lerp(previous.alpha, 1, 0.2),
      landmarks: detected.landmarks.map((point, index) => ({
        x: lerp(previous.landmarks[index]?.x ?? point.x, point.x, smooth),
        y: lerp(previous.landmarks[index]?.y ?? point.y, point.y, smooth),
        z: point.z,
      })),
      anchors: detected.anchors.map((point, index) => ({
        x: lerp(previous.anchors[index]?.x ?? point.x, point.x, 0.24),
        y: lerp(previous.anchors[index]?.y ?? point.y, point.y, 0.24),
      })),
      strings: detected.strings,
    };

    hand.tips = FINGERS.map((finger) => hand.landmarks[finger.tip]);
    if (hand.isPinching && !previous.isPinching) {
      addPinchRipple(getPinchPoint(hand));
    }
    hand.strings = FINGERS.map((finger, index) => {
      const oldTip = previous.tips[index] || hand.tips[index];
      const newTip = hand.tips[index];
      const velocity = distance(oldTip, newTip) / Math.max(dt, 1) * 1000;
      const oldString = previous.strings[index] || detected.strings[index];
      const wasPlucked = velocity > CONFIG.pluckVelocity;
      const vibration = wasPlucked
        ? clamp(velocity * 0.22, 5, 18)
        : oldString.vibration * Math.exp(-dt / CONFIG.pluckDecayMs);
      const stoppedVibration = vibration < 0.35 ? 0 : vibration;
      return {
        phase: stoppedVibration > 0 ? oldString.phase + dt * 0.026 : oldString.phase,
        velocity,
        vibration: stoppedVibration,
      };
    });

    nextHands.push(hand);
  });

  visibleHands.forEach((previous, index) => {
    const stillTracked = nextHands.some((hand) => hand.id === previous.id);
    if (!stillTracked) {
      const faded = {
        ...previous,
        alpha: previous.alpha * Math.exp(-dt / 360),
        strings: previous.strings.map((string) => ({
          ...string,
          vibration: 0,
          phase: string.phase,
        })),
      };
      if (faded.alpha > 0.025) {
        nextHands.push(faded);
      }
    }
  });

  visibleHands = nextHands.slice(0, 2);
}

function getPinchPoint(hand) {
  return {
    x: (hand.landmarks[4].x + hand.landmarks[8].x) * 0.5,
    y: (hand.landmarks[4].y + hand.landmarks[8].y) * 0.5,
  };
}

function addPinchRipple(point) {
  pinchRipples.push({
    x: point.x,
    y: point.y,
    born: performance.now(),
  });
}

function drawSkeleton(hand) {
  ctx.save();
  ctx.globalAlpha = 0.17 * hand.alpha;
  ctx.lineWidth = 1.2;
  ctx.lineCap = "round";

  HAND_CONNECTIONS.forEach(([from, to]) => {
    const finger = FINGERS.find((item) => to <= item.tip && to >= item.tip - 3) || FINGERS[1];
    ctx.strokeStyle = finger.color;
    ctx.beginPath();
    ctx.moveTo(hand.landmarks[from].x, hand.landmarks[from].y);
    ctx.lineTo(hand.landmarks[to].x, hand.landmarks[to].y);
    ctx.stroke();
  });
  ctx.restore();
}

function stringPoint(anchor, tip, tension, normal, progress, sag, vibration, phase) {
  const baseX = lerp(anchor.x, tip.x, progress);
  const baseY = lerp(anchor.y, tip.y, progress);
  const curveLift = Math.sin(progress * Math.PI) * sag;
  const ripple = Math.sin(progress * Math.PI * 8 + phase) * vibration * Math.sin(progress * Math.PI);
  return {
    x: baseX + normal.x * (curveLift + ripple),
    y: baseY + normal.y * (curveLift + ripple) + Math.sin(progress * Math.PI) * tension,
  };
}

function drawGlowNode(point, color, radius, alpha) {
  ctx.save();
  ctx.globalAlpha = alpha;
  const gradient = ctx.createRadialGradient(point.x, point.y, 0, point.x, point.y, radius * 4);
  gradient.addColorStop(0, color);
  gradient.addColorStop(0.35, color);
  gradient.addColorStop(1, "rgba(0, 0, 0, 0)");
  ctx.fillStyle = gradient;
  ctx.beginPath();
  ctx.arc(point.x, point.y, radius * 4, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = "#ffffff";
  ctx.beginPath();
  ctx.arc(point.x, point.y, radius, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

function drawString(anchor, tip, color, stringState, alpha) {
  ctx.save();
  ctx.lineCap = "round";
  const layers = [
    { width: 10, alpha: 0.08 },
    { width: 4, alpha: 0.36 },
    { width: 1.55, alpha: 0.95 },
  ];

  layers.forEach((layer, index) => {
    ctx.globalAlpha = layer.alpha * alpha;
    ctx.lineWidth = layer.width;
    ctx.strokeStyle = index === layers.length - 1 ? "#ffffff" : color;
    ctx.shadowBlur = index === layers.length - 1 ? 18 : 26;
    ctx.shadowColor = color;
    ctx.beginPath();
    ctx.moveTo(anchor.x, anchor.y);
    ctx.lineTo(tip.x, tip.y);
    ctx.stroke();
  });
  ctx.restore();

  drawGlowNode(anchor, color, 2.5, 0.74 * alpha);
  drawGlowNode(tip, color, 3.4, 0.9 * alpha);
}

function drawPinchRipples(now) {
  pinchRipples = pinchRipples.filter((ripple) => now - ripple.born < CONFIG.pinchRippleMs);

  ctx.save();
  pinchRipples.forEach((ripple) => {
    const progress = clamp((now - ripple.born) / CONFIG.pinchRippleMs, 0, 1);
    const alpha = (1 - progress) * 0.9;
    const radius = lerp(8, 58, progress);

    ctx.globalAlpha = alpha;
    ctx.strokeStyle = "#00eaff";
    ctx.lineWidth = lerp(4, 1, progress);
    ctx.shadowBlur = 24;
    ctx.shadowColor = "#00eaff";
    ctx.beginPath();
    ctx.arc(ripple.x, ripple.y, radius, 0, Math.PI * 2);
    ctx.stroke();

    ctx.globalAlpha = alpha * 0.28;
    ctx.fillStyle = "#ffffff";
    ctx.beginPath();
    ctx.arc(ripple.x, ripple.y, 5, 0, Math.PI * 2);
    ctx.fill();
  });
  ctx.restore();
}

function getFingerBasePoint(hand, fingerIndex) {
  const finger = FINGERS[fingerIndex];
  const base = hand.landmarks[finger.lower];
  const wrist = hand.landmarks[0];

  // Single-hand mode keeps the strings attached to the hand itself.
  return {
    x: lerp(wrist.x, base.x, finger.name === "thumb" ? 0.48 : 0.68),
    y: lerp(wrist.y, base.y, finger.name === "thumb" ? 0.48 : 0.68),
  };
}

function drawOneHandStrings(hand) {
  drawSkeleton(hand);
  FINGERS.forEach((finger, index) => {
    drawString(getFingerBasePoint(hand, index), hand.tips[index], finger.color, hand.strings[index], hand.alpha);
  });
}

function drawTwoHandBridge(leftHand, rightHand) {
  drawSkeleton(leftHand);
  drawSkeleton(rightHand);

  FINGERS.forEach((finger, index) => {
    const start = leftHand.tips[index];
    const end = rightHand.tips[index];
    const leftString = leftHand.strings[index];
    const rightString = rightHand.strings[index];

    drawString(start, end, finger.color, {
      phase: (leftString.phase + rightString.phase) * 0.5,
      velocity: Math.max(leftString.velocity, rightString.velocity),
      vibration: Math.max(leftString.vibration, rightString.vibration),
    }, Math.min(leftHand.alpha, rightHand.alpha));
  });
}

function drawHandConnections() {
  if (visibleHands.length >= 2) {
    const sortedHands = [...visibleHands].sort((a, b) => a.landmarks[0].x - b.landmarks[0].x);
    drawTwoHandBridge(sortedHands[0], sortedHands[1]);
    return;
  }

  visibleHands.forEach(drawSkeleton);
}

function updateHud() {
  const activeHands = latestHands.length;
  const spreads = latestHands.map((hand) => hand.spread);
  const spread = spreads.length ? spreads.reduce((sum, value) => sum + value, 0) / spreads.length : 0;
  spreadSamples.push(spread);
  while (spreadSamples.length > 5) spreadSamples.shift();
  lastSpread = spreadSamples.reduce((sum, value) => sum + value, 0) / spreadSamples.length;

  const pinchHand = latestHands.find((hand) => hand.gesture === "PINCH!");
  const openHand = latestHands.find((hand) => hand.gesture === "Open Hand");
  lastGesture = pinchHand?.gesture || openHand?.gesture || "Fist";

  handsValue.textContent = String(activeHands);
  fpsValue.textContent = fpsSmoothed ? String(Math.round(fpsSmoothed)) : "--";
  spreadValue.textContent = `${Math.round(lastSpread)}%`;
  gestureValue.textContent = lastGesture;
  gestureValue.className = "gesture";
  if (lastGesture === "PINCH!") {
    gestureValue.classList.add("gesture-pinch");
  } else if (lastGesture === "Open Hand") {
    gestureValue.classList.add("gesture-open");
  } else {
    gestureValue.classList.add("gesture-fist");
  }
}

function render(now) {
  const dt = clamp(now - lastRenderTime, 1, 50);
  lastRenderTime = now;
  const instantFps = 1000 / dt;
  fpsSmoothed = fpsSmoothed ? lerp(fpsSmoothed, instantFps, 0.08) : instantFps;

  ctx.clearRect(0, 0, viewWidth, viewHeight);
  drawParticles(dt);
  updateVisibleHands(dt);
  drawHandConnections();
  drawPinchRipples(now);
  updateHud();

  renderFrame = requestAnimationFrame(render);
}

function handleResults(results) {
  const hands = (results.multiHandLandmarks || []).map((landmarks, index) => {
    const label = results.multiHandedness?.[index]?.label || `hand-${index}`;
    return buildHand(landmarks, label, index);
  });
  mergeHands(hands.slice(0, 2));
}

async function initMediaPipe() {
  if (mediaPipeHands) return;

  if (!window.Hands || !window.Camera) {
    throw new Error("MediaPipe scripts did not load. Check your network connection and refresh.");
  }

  mediaPipeHands = new Hands({
    locateFile: (file) => `https://cdn.jsdelivr.net/npm/@mediapipe/hands/${file}`,
  });
  mediaPipeHands.setOptions(CONFIG.handsOptions);
  mediaPipeHands.onResults(handleResults);
}

async function startCamera() {
  hideStatus();
  loading.classList.remove("is-hidden");
  startButton.disabled = true;

  try {
    await initMediaPipe();
    camera = new Camera(video, {
      onFrame: async () => {
        await mediaPipeHands.send({ image: video });
      },
      width: CONFIG.cameraWidth,
      height: CONFIG.cameraHeight,
    });

    await camera.start();
    startGate.classList.add("is-hidden");
    loading.classList.add("is-hidden");
    resizeCanvas();

    if (!renderFrame) {
      lastRenderTime = performance.now();
      renderFrame = requestAnimationFrame(render);
    }
  } catch (error) {
    loading.classList.add("is-hidden");
    startButton.disabled = false;
    showStatus(error.message || "Camera access failed. Allow webcam permission and try again.");
  }
}

window.addEventListener("resize", resizeCanvas);
video.addEventListener("loadedmetadata", resizeCanvas);
startButton.addEventListener("click", startCamera);

resizeCanvas();
renderFrame = requestAnimationFrame(render);
