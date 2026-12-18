(() => {
  'use strict';

  const CANVAS_ID = 'safeschool-snow-canvas';
  let canvas = null;
  let ctx = null;
  let rafId = null;
  let flakes = [];
  let running = false;
  let resizeBound = false;
  let visibilityBound = false;

  function prefersReducedMotion() {
    return Boolean(
      window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    );
  }

  function resolveFlakeCount() {
    const w = window.innerWidth || 1024;
    return w < 768 ? 28 : 40;
  }

  function createFlake(w, h, startAtTop = false) {
    const radius = 1.4 + Math.random() * 2.4;
    return {
      x: Math.random() * w,
      y: startAtTop ? -8 - Math.random() * 32 : Math.random() * h,
      r: radius,
      speedY: 0.45 + Math.random() * 0.75,
      driftPhase: Math.random() * Math.PI * 2,
      driftAmp: 0.25 + Math.random() * 0.45,
      alpha: 0.28 + Math.random() * 0.45,
    };
  }

  function syncCanvasSize() {
    if (!canvas) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    const w = window.innerWidth || 360;
    const h = window.innerHeight || 640;
    canvas.width = Math.floor(w * dpr);
    canvas.height = Math.floor(h * dpr);
    canvas.style.width = `${w}px`;
    canvas.style.height = `${h}px`;
    if (ctx) ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const desired = resolveFlakeCount();
    if (flakes.length === 0) {
      flakes = Array.from({ length: desired }, () => createFlake(w, h, false));
    } else if (flakes.length > desired) {
      flakes.length = desired;
    } else {
      while (flakes.length < desired) flakes.push(createFlake(w, h, false));
    }
  }

  function drawFrame() {
    if (!running || !ctx || !canvas || document.hidden) {
      rafId = null;
      return;
    }
    const w = window.innerWidth || 360;
    const h = window.innerHeight || 640;
    const isDark = document.documentElement.classList.contains('dark');
    ctx.clearRect(0, 0, w, h);

    for (let i = 0; i < flakes.length; i += 1) {
      const f = flakes[i];
      f.y += f.speedY;
      f.driftPhase += 0.015;
      f.x += Math.sin(f.driftPhase) * f.driftAmp;

      if (f.y > h + 10) {
        flakes[i] = createFlake(w, h, true);
      } else if (f.x < -10) {
        f.x = w + 6;
      } else if (f.x > w + 10) {
        f.x = -6;
      }

      ctx.beginPath();
      ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2);
      ctx.fillStyle = isDark
        ? `rgba(241, 245, 249, ${f.alpha.toFixed(2)})`
        : `rgba(180, 214, 200, ${Math.min(0.62, f.alpha + 0.1).toFixed(2)})`;
      ctx.fill();
    }

    rafId = window.requestAnimationFrame(drawFrame);
  }

  function onVisibilityChange() {
    if (!running) return;
    if (document.hidden) {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
    } else if (rafId === null) {
      rafId = window.requestAnimationFrame(drawFrame);
    }
  }

  function start() {
    if (prefersReducedMotion()) {
      stop();
      return;
    }
    if (!canvas) {
      canvas = document.getElementById(CANVAS_ID);
    }
    if (!canvas) {
      canvas = document.createElement('canvas');
      canvas.id = CANVAS_ID;
      canvas.className = 'snowfall-canvas';
      canvas.setAttribute('aria-hidden', 'true');
      document.body.appendChild(canvas);
    }
    ctx = canvas.getContext('2d');
    if (!ctx) return;

    syncCanvasSize();
    if (!resizeBound) {
      resizeBound = true;
      window.addEventListener('resize', syncCanvasSize, { passive: true });
    }
    if (!visibilityBound) {
      visibilityBound = true;
      document.addEventListener('visibilitychange', onVisibilityChange);
    }

    running = true;
    canvas.hidden = false;
    if (rafId === null && !document.hidden) {
      rafId = window.requestAnimationFrame(drawFrame);
    }
  }

  function stop() {
    running = false;
    if (rafId !== null) {
      window.cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (canvas) {
      canvas.hidden = true;
      if (ctx) {
        ctx.clearRect(0, 0, canvas.width, canvas.height);
      }
    }
  }

  window.SafeSchoolSnow = {
    start,
    stop,
    isRunning: () => running,
  };
})();
