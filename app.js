/* Level app: sensors, modes, calibration and the camera laser line. Math lives in core.js. */
(function () {
  'use strict';
  const C = window.LevelCore;
  const $ = (s) => document.querySelector(s);
  const D = Math.PI / 180, R = 180 / Math.PI;
  const clamp = C.clamp;

  /* ---------- storage ---------- */
  const store = {
    get(k, d) { try { const v = localStorage.getItem('level.' + k); return v == null ? d : JSON.parse(v); } catch (_) { return d; } },
    set(k, v) { try { localStorage.setItem('level.' + k, JSON.stringify(v)); } catch (_) { /* private mode / full */ } },
  };
  const settings = Object.assign(
    { mode: 'surface', auto: true, unit: 'deg', haptic: true, beep: false, color: 'green', fov: 70, plumb: false },
    store.get('settings', {}));
  if (!['surface', 'edge', 'laser'].includes(settings.mode)) settings.mode = 'surface';
  if (!C.UNITS[settings.unit]) settings.unit = 'deg';
  if (settings.color !== 'red') settings.color = 'green';
  settings.fov = clamp(+settings.fov || 70, 45, 95);
  const saveSettings = () => store.set('settings', settings);

  // Calibration offsets, degrees, in the phone's own frame. kind: '' none, 'cal' true level, 'zero' relative.
  // Edges keep one offset per way up (portrait, left side down, upside down, right side down).
  const blankSurface = () => ({ x: 0, y: 0, kind: '' });
  const blankEdges = () => [0, 1, 2, 3].map(() => ({ d: 0, kind: '' }));
  const isNum = (x) => typeof x === 'number' && isFinite(x);
  let cal = store.get('cal', null);
  if (!cal || !cal.surface || !isNum(cal.surface.x) || !isNum(cal.surface.y) ||
      !Array.isArray(cal.edge) || cal.edge.length !== 4 || !cal.edge.every((e) => e && isNum(e.d))) {
    cal = { surface: blankSurface(), edge: blankEdges() };
  }
  const saveCal = () => store.set('cal', cal);

  /* ---------- small UI helpers ---------- */
  const app = $('#app');
  let toastTimer;
  function toast(msg, ms) {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), ms || 2200);
  }
  function setText(el, s) { if (el._t !== s) { el._t = s; el.textContent = s; } }
  function fmtStr(deg) { const f = C.fmt(deg, settings.unit); return f.n + (f.u === '°' ? '°' : ' ' + f.u); }
  function setBig(el, deg) {
    const f = C.fmt(deg, settings.unit), key = f.n + f.u;
    if (el._k === key) return;
    el._k = key;
    el.querySelector('.n').textContent = f.n;
    const u = el.querySelector('.u');
    u.textContent = f.u;
    u.className = 'u' + (f.u === '°' ? ' deg' : '');
  }
  // Keep the last digit from flickering: only move when the value really moves.
  const shown = {};
  function steady(key, v) {
    if (shown[key] == null || Math.abs(v - shown[key]) > 0.035) shown[key] = v;
    return shown[key];
  }

  // Haptic tap. Android has vibrate(); iPhone Safari (iOS 18+) taps when a switch control is toggled.
  const hapticLabel = (() => {
    const l = document.createElement('label');
    l.setAttribute('aria-hidden', 'true');
    l.style.display = 'none';
    const i = document.createElement('input');
    i.type = 'checkbox';
    i.setAttribute('switch', '');
    l.appendChild(i);
    document.body.appendChild(l);
    return l;
  })();
  function haptic() {
    try { if (navigator.vibrate) navigator.vibrate(15); else hapticLabel.click(); } catch (_) { /* not supported */ }
  }

  let actx = null;
  function unlockAudio() {
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      if (!actx) actx = new AC();
      if (actx.state === 'suspended') actx.resume();
    } catch (_) { /* no audio */ }
  }
  function beep(freq, dur, at) {
    if (!actx || actx.state !== 'running') return;
    const t = actx.currentTime + (at || 0), o = actx.createOscillator(), g = actx.createGain();
    o.type = 'sine';
    o.frequency.value = freq;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.3, t + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g).connect(actx.destination);
    o.start(t);
    o.stop(t + dur + 0.03);
  }
  // n = 1: one beep, 2: done, 0: failed.
  function cue(n) {
    haptic();
    if (n === 0) beep(330, 0.2, 0);
    else for (let i = 0; i < n; i++) beep(i ? 1320 : 990, 0.1, i * 0.15);
  }

  // Keep the screen on while the app is open.
  let wakeLock = null;
  async function keepAwake() {
    if (wakeLock || !('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
    try {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } catch (_) { /* not allowed right now */ }
  }
  document.addEventListener('pointerdown', () => { unlockAudio(); keepAwake(); }, { passive: true });

  /* =====================================================================
     Sensors
     ===================================================================== */
  const sens = { u: null, t: 0, alpha: null, beta: 0, gamma: 0 };
  let live = false;
  function feed(beta, gamma, alpha) {
    const v = C.upFromEuler(beta, gamma);
    const t = performance.now();
    if (!sens.u) sens.u = v;
    else {
      // Calm when still (steady digits), quick to follow when the phone moves.
      const dt = clamp((t - sens.t) / 1000, 0.001, 0.25);
      const tau = Math.max(0.02, 0.22 * Math.exp(-C.angleBetween(sens.u, v) / 0.7));
      const k = 1 - Math.exp(-dt / tau);
      const u = sens.u;
      sens.u = C.normalize([u[0] + (v[0] - u[0]) * k, u[1] + (v[1] - u[1]) * k, u[2] + (v[2] - u[2]) * k]);
    }
    sens.t = t;
    sens.alpha = alpha;
    sens.beta = beta;
    sens.gamma = gamma;
    if (!live) {
      live = true;
      $('#start').hidden = true;
      $('#notice').hidden = true;
    }
  }
  window.addEventListener('deviceorientation', (e) => {
    if (e.beta == null || e.gamma == null) return;
    feed(e.beta, e.gamma, e.alpha);
  });

  const NO_SENSOR = 'No motion sensor found. Open this page on your iPhone to use the level.';
  function showNotice(msg) { const n = $('#notice'); n.textContent = msg; n.hidden = false; }

  // iPhone: motion access must be asked for from a tap.
  const askPermission = typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission === 'function';
  setTimeout(() => {
    if (live) return;
    if (askPermission) $('#start').hidden = false;
    else showNotice(NO_SENSOR);
  }, askPermission ? 400 : 1500);

  $('#startBtn').addEventListener('click', async () => {
    unlockAudio();
    keepAwake();
    const err = $('#startErr');
    err.hidden = true;
    try {
      const res = await DeviceOrientationEvent.requestPermission();
      if (res === 'granted') {
        $('#start').hidden = true;
        setTimeout(() => { if (!live) showNotice(NO_SENSOR); }, 1500);
      } else {
        err.textContent = 'Motion access is off. Close the app completely, open it again and tap Allow.';
        err.hidden = false;
      }
    } catch (e) {
      err.textContent = 'Couldn’t ask for motion access. Make sure the address starts with https.';
      err.hidden = false;
    }
  });

  function screenAngle() {
    if (typeof window.orientation === 'number') return window.orientation;
    const so = screen.orientation;
    return so && typeof so.angle === 'number' ? so.angle : 0;
  }

  // Everything the views need, from the smoothed gravity vector.
  function compute() {
    const u = sens.u, a = screenAngle();
    const raw = C.surfaceTilt(u);
    const tx = clamp(raw[0] - cal.surface.x, -89, 89), ty = clamp(raw[1] - cal.surface.y, -89, 89);
    const v = C.rot2(Math.tan(tx * D), Math.tan(ty * D), a);
    const surf = {
      raw, faceUp: u[2] > 0.1, vx: v[0], vy: v[1],
      x: Math.atan(v[0]) * R, y: Math.atan(v[1]) * R, total: Math.atan(Math.hypot(v[0], v[1])) * R,
    };
    const th = C.planeAngle(u), q = C.quadrant(th), thc = th - cal.edge[q].d;
    const edge = { raw: C.deviation(th), q, dev: C.deviation(thc), scr: C.wrap180(thc - a), upright: Math.hypot(u[0], u[1]) };
    return { u, a, surf, edge };
  }

  /* =====================================================================
     Level feedback
     ===================================================================== */
  const TOL = 0.1, TOL_OUT = 0.15;
  let isLevel = false, lastCue = 0;
  function setLevel(on, now) {
    if (on === isLevel) return;
    isLevel = on;
    app.classList.toggle('is-level', on);
    if (on && !held && !calib && now - lastCue > 800) {
      lastCue = now;
      if (settings.haptic) haptic();
      if (settings.beep) beep(1320, 0.08, 0);
    }
  }
  const within = (val) => (isLevel ? val < TOL_OUT : val < TOL);

  /* =====================================================================
     Surface view
     ===================================================================== */
  const SCALE = 4; // bubble travel = tanh(tilt / SCALE): fine near level, still moves at 10°
  const geo = { vs: 280, bs: 46, travel: 110, tube: 110, etube: 100 };
  const sBig = $('#sBig'), sSub = $('#sSub'), bubble = $('#bubble'), xBub = $('#xBub'), yBub = $('#yBub');

  function drawRings() {
    const k = 200 / geo.vs, half = geo.bs / 2;
    const ring = (deg) => (half + geo.travel * Math.tanh(deg / SCALE)) * k;
    let h = '<line x1="-97" y1="0" x2="97" y2="0"/><line x1="0" y1="-97" x2="0" y2="97"/>';
    for (const d of [1, 2, 5]) {
      const r = ring(d), p = r * Math.SQRT1_2;
      h += `<circle r="${r.toFixed(2)}"/><text x="${(p + 2).toFixed(1)}" y="${(-p - 2).toFixed(1)}">${d}°</text>`;
    }
    h += `<circle class="target" r="${ring(TOL).toFixed(2)}"/>`;
    $('#rings').innerHTML = h;
  }

  function renderSurface(s, now) {
    const total = steady('st', s.total);
    setBig(sBig, total);
    let sub = '';
    if (!s.faceUp) sub = 'Lay the phone flat, screen up';
    else if (within(s.total)) sub = 'Level';
    else if (settings.unit === 'inft') { const fr = C.inchFraction(total); if (fr) sub = `≈ ${fr}″ per foot`; }
    setText(sSub, sub);
    const m = Math.hypot(s.vx, s.vy);
    const k = m > 1e-9 ? (geo.travel * Math.tanh(s.total / SCALE)) / m : 0;
    bubble.style.transform = `translate(${(s.vx * k).toFixed(1)}px,${(-s.vy * k).toFixed(1)}px)`;
    xBub.style.transform = `translateX(${(geo.tube * Math.tanh(s.x / SCALE)).toFixed(1)}px)`;
    yBub.style.transform = `translateY(${(-geo.tube * Math.tanh(s.y / SCALE)).toFixed(1)}px)`;
    setText($('#sX'), fmtStr(steady('sx', s.x)));
    setText($('#sY'), fmtStr(steady('sy', s.y)));
    setLevel(s.faceUp && within(s.total), now);
  }

  /* =====================================================================
     Edge view
     ===================================================================== */
  const horizon = $('#horizon'), eBox = $('#eBox'), eBig = $('#eBig'), eSub = $('#eSub'), eBub = $('#eBub'), eHint = $('#eHint'), eMsg = $('#eMsg');
  let boxQ = 0;
  function renderEdge(e, now) {
    const ok = e.upright > 0.42; // within ~65° of standing up
    eMsg.hidden = ok;
    horizon.style.transform = `rotate(${e.scr.toFixed(2)}deg)`;
    // Turn the numbers in 90° steps so they read upright whichever edge is down.
    if (Math.abs(C.wrap180(e.scr - boxQ * 90)) > 50) boxQ = Math.round(e.scr / 90);
    eBox.style.transform = `rotate(${boxQ * 90}deg)`;
    setBig(eBig, steady('ed', e.dev));
    eBub.style.transform = `translateX(${(geo.etube * Math.tanh(e.dev / SCALE)).toFixed(1)}px)`;
    const lvl = ok && within(Math.abs(e.dev));
    const plumb = e.q % 2 === 0; // upright: most likely held against something vertical
    setText(eSub, lvl ? (plumb ? 'Plumb' : 'Level') : '');
    setText(eHint, lvl || !ok ? '' : plumb ? (e.dev > 0 ? 'Top leans left' : 'Top leans right') : (e.dev > 0 ? 'Right end is high' : 'Left end is high'));
    setLevel(lvl, now);
  }

  /* =====================================================================
     Laser view
     ===================================================================== */
  const laserView = $('#laserView'), cam = $('#cam'), beam = $('#beam'), plumbEl = $('#plumb'), beamLabel = $('#beamLabel');
  let eps = 0;        // how far the line sits above lens height, degrees
  let frozen = null;  // { s, r } while frozen

  // Up vector for the camera, with the edge calibration for this way up applied.
  function laserVec(r) {
    const u = r.u, d = cal.edge[r.edge.q].d * D, c = Math.cos(d), s = Math.sin(d);
    return C.toScreen([u[0] * c - u[1] * s, u[1] * c + u[0] * s, u[2]], r.a);
  }
  function focal() {
    return C.focalPx(settings.fov, cam.videoWidth, cam.videoHeight, laserView.clientWidth, laserView.clientHeight);
  }
  function renderLaser(r) {
    const s = frozen ? frozen.s : laserVec(r), rr = frozen ? frozen.r : r;
    const L = C.laserLine(s, focal(), eps);
    beam.style.visibility = L ? '' : 'hidden';
    plumbEl.style.visibility = L ? '' : 'hidden';
    if (L) {
      beam.style.transform = `translate(${L.x.toFixed(1)}px,${L.y.toFixed(1)}px) rotate(${L.rot.toFixed(2)}deg)`;
      plumbEl.style.transform = `rotate(${(L.rot + 90).toFixed(2)}deg)`;
      setText($('#lAim'), (L.aim < -0.05 ? '−' : L.aim > 0.05 ? '+' : '') + Math.abs(L.aim).toFixed(1) + '°');
    }
    setText(beamLabel, Math.abs(eps) < 0.05 ? 'LENS HEIGHT' : `${Math.abs(eps).toFixed(1)}° ${eps > 0 ? 'ABOVE' : 'BELOW'} LENS`);
    setText($('#lTilt'), Math.abs(rr.edge.dev).toFixed(1) + '°');
  }

  // Tap or drag to run the line through a point; double-tap to put it back at lens height.
  let dragging = false, lastTap = 0;
  function dragTo(e) {
    if (!lastR) return;
    const rect = laserView.getBoundingClientRect();
    const s = frozen ? frozen.s : laserVec(lastR);
    let v = C.elevationAt(s, focal(), e.clientX - rect.left - rect.width / 2, e.clientY - rect.top - rect.height / 2);
    if (Math.abs(v) < 0.4) v = 0; // snap to lens height
    eps = clamp(v, -60, 60);
  }
  laserView.addEventListener('pointerdown', (e) => {
    const now = performance.now();
    if (now - lastTap < 320) { eps = 0; lastTap = 0; dragging = false; return; }
    lastTap = now;
    dragging = true;
    try { laserView.setPointerCapture(e.pointerId); } catch (_) { /* fine */ }
    dragTo(e);
  });
  laserView.addEventListener('pointermove', (e) => { if (dragging) dragTo(e); });
  const endDrag = () => { dragging = false; };
  laserView.addEventListener('pointerup', endDrag);
  laserView.addEventListener('pointercancel', endDrag);

  function lMsg(msg) { const el = $('#lMsg'); el.textContent = msg; el.hidden = !msg; }

  let stream = null, camReq = 0;
  async function startCamera() {
    if (stream) return;
    const id = ++camReq;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      lMsg('The camera needs the secure (https) version of this page.');
      return;
    }
    lMsg('Starting camera…');
    try {
      const st = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
      });
      if (id !== camReq || settings.mode !== 'laser' || document.hidden) { st.getTracks().forEach((t) => t.stop()); return; }
      stream = st;
      cam.srcObject = st;
      await cam.play().catch(() => {});
      lMsg('');
    } catch (err) {
      if (id !== camReq) return;
      lMsg(err && err.name === 'NotAllowedError'
        ? 'Camera access is off. Reopen the app and tap Allow, or check Settings › Apps › Safari › Camera.'
        : 'Couldn’t start the camera.');
    }
  }
  function stopCamera() {
    camReq++;
    if (stream) { stream.getTracks().forEach((t) => t.stop()); stream = null; }
    cam.srcObject = null;
    lMsg('');
  }

  function setFreeze(on) {
    frozen = on && lastR ? { s: laserVec(lastR), r: JSON.parse(JSON.stringify(lastR)) } : null;
    if (frozen) cam.pause(); else if (stream) cam.play().catch(() => {});
    laserView.classList.toggle('frozen', !!frozen);
    $('#freezeBtn').classList.toggle('on', !!frozen);
  }
  function applyPlumb() {
    plumbEl.hidden = !settings.plumb;
    $('#plumbBtn').classList.toggle('on', settings.plumb);
  }

  /* =====================================================================
     Hold
     ===================================================================== */
  let held = null, lastR = null;
  function setHold(on) {
    held = on && lastR ? JSON.parse(JSON.stringify(lastR)) : null;
    $('#holdBtn').classList.toggle('on', !!held);
    $('#holdChip').hidden = !held;
    if (held) haptic();
  }

  /* =====================================================================
     Calibration
     ===================================================================== */
  let calib = null;
  const STILL_MS = 1500, STILL_DEG = 0.08;
  const CAL_TEXT = {
    surface: ['Lay the phone flat, screen up, and let go.',
      'Now spin it around in the same spot, so the top ends up where the bottom was.'],
    edge: ['Stand the phone on an edge on a flat surface and let go.',
      'Now turn it around so the screen faces away. Same edge down, same spot.'],
  };
  const cpNote = $('#cpNote'), cpBar = $('#cpBar');

  function startCalib() {
    if (settings.mode === 'laser') return;
    if (!sens.u) { toast('Waiting for the motion sensor…'); return; }
    if (held) setHold(false);
    calib = { mode: settings.mode, step: 1, q: null, run: [], sum: null, r1: null, h1: null, moved: false, t2: 0 };
    $('#calPanel').hidden = false;
    calUI();
  }
  function calUI() {
    setText($('#cpStep'), `Calibrate ${calib.mode} · step ${calib.step} of 2`);
    setText($('#cpText'), CAL_TEXT[calib.mode][calib.step - 1]);
    setText(cpNote, calib.step === 1 ? 'It beeps when it has a reading.' : 'Two beeps mean done (with sound on).');
    cpBar.style.width = '0%';
  }
  function endCalib() {
    calib = null;
    $('#calPanel').hidden = true;
  }
  function calSample(r) {
    if (calib.mode === 'surface') return r.u[2] < 0.9 ? { why: 'Lay it flat, screen up.' } : { v: r.surf.raw };
    if (r.edge.upright < 0.85) return { why: 'Stand it up on an edge.' };
    if (calib.q != null && r.edge.q !== calib.q) return { why: 'Use the same edge as before.' };
    return { v: [r.edge.raw] };
  }
  const calAxis = () => (calib.mode === 'surface' ? 'y' : 'z');
  function stepCalib(r, now) {
    const c = calib, smp = calSample(r);
    const reset = (why) => { c.run.length = 0; c.sum = null; cpBar.style.width = '0%'; if (why) setText(cpNote, why); };
    if (!smp.v) { reset(smp.why); return; }
    if (c.step === 2 && !c.moved) {
      const h = C.heading(sens.alpha, sens.beta, sens.gamma, calAxis());
      c.moved = h != null && c.h1 != null ? Math.abs(C.wrap180(h - c.h1)) > 120 : now - c.t2 > 4000;
      if (!c.moved) { reset('Waiting for you to turn it around…'); return; }
    }
    // Wait for a run of still readings, then average it.
    if (c.run.length && smp.v.some((x, i) => Math.abs(x - c.sum[i] / c.run.length) > STILL_DEG)) reset();
    if (!c.run.length) c.sum = smp.v.map(() => 0);
    c.run.push(now);
    smp.v.forEach((x, i) => { c.sum[i] += x; });
    const p = (now - c.run[0]) / STILL_MS;
    cpBar.style.width = Math.min(100, p * 100).toFixed(0) + '%';
    setText(cpNote, 'Hold still…');
    if (p < 1) return;
    const mean = c.sum.map((x) => x / c.run.length);
    if (c.step === 1) {
      c.r1 = mean;
      c.h1 = C.heading(sens.alpha, sens.beta, sens.gamma, calAxis());
      c.q = c.mode === 'edge' ? r.edge.q : null;
      c.step = 2;
      c.moved = false;
      c.t2 = now;
      reset();
      calUI();
      cue(1);
      return;
    }
    // Turning the phone around flips the surface's slope but not the phone's own error,
    // so the average is the phone's error and half the difference is the surface's slope.
    const off = mean.map((x, i) => (x + c.r1[i]) / 2);
    const slope = mean.map((x, i) => (c.r1[i] - x) / 2);
    const mode = c.mode, q = c.q;
    endCalib();
    if (off.some((x) => Math.abs(x) > 6)) {
      cue(0);
      toast('That reading looked off. Try again on a steady surface.');
      return;
    }
    if (mode === 'surface') cal.surface = { x: off[0], y: off[1], kind: 'cal' };
    else cal.edge[q] = { d: off[0], kind: 'cal' };
    saveCal();
    cue(2);
    const t = mode === 'surface' ? C.combine(slope[0], slope[1]) : Math.abs(slope[0]);
    toast(`Calibrated. That surface is ${fmtStr(t)} off level.`, 3500);
  }
  $('#cpCancel').addEventListener('click', endCalib);

  function zeroHere() {
    const r = lastR;
    if (!r) { toast('Waiting for the motion sensor…'); return; }
    if (settings.mode === 'surface') {
      if (r.u[2] < 0.5) { toast('Lay the phone screen-up first.'); return; }
      cal.surface = { x: r.surf.raw[0], y: r.surf.raw[1], kind: 'zero' };
    } else {
      if (r.edge.upright < 0.5) { toast('Stand the phone on an edge first.'); return; }
      cal.edge[r.edge.q] = { d: r.edge.raw, kind: 'zero' };
    }
    saveCal();
    haptic();
    toast('Zeroed. Readings are now relative to this surface.', 3000);
  }
  function resetCal(all) {
    if (all || settings.mode === 'surface') cal.surface = blankSurface();
    if (all || settings.mode === 'edge') cal.edge = blankEdges();
    saveCal();
    toast(all ? 'All calibration reset' : 'Calibration reset');
  }

  const KIND = { cal: ['CALIBRATED', 'good'], zero: ['ZEROED', 'on'], '': ['NOT CALIBRATED', ''] };
  const EDGE_NAMES = ['upright', 'on its left side', 'upside down', 'on its right side'];
  const curQ = () => (lastR ? lastR.edge.q : 0);
  function updateCalChip() {
    const kind = settings.mode === 'edge' ? cal.edge[curQ()].kind : cal.surface.kind;
    const chip = $('#calChip');
    if (chip._k === kind) return;
    chip._k = kind;
    const [t, cls] = KIND[kind] || KIND[''];
    chip.textContent = t;
    chip.className = 'chip lvl' + (cls ? ' ' + cls : '');
  }

  const calScrim = $('#calScrim');
  function openCalSheet() {
    if (settings.mode === 'laser') return;
    const edge = settings.mode === 'edge';
    const kind = edge ? cal.edge[curQ()].kind : cal.surface.kind;
    const now = kind === 'cal' ? 'Calibrated to true level.' : kind === 'zero' ? 'Zeroed: reading relative to a surface.' : 'Not calibrated yet.';
    $('#calTitle').innerHTML = `<b>${edge ? 'Edge' : 'Surface'} calibration</b>` +
      (edge ? `For the phone ${EDGE_NAMES[curQ()]}. ` : '') + now;
    calScrim.classList.add('open');
  }
  const closeCalSheet = () => calScrim.classList.remove('open');
  calScrim.addEventListener('click', (e) => {
    const b = e.target.closest('[data-a]');
    if (!b && e.target !== calScrim) return;
    closeCalSheet();
    const a = b && b.dataset.a;
    if (a === 'cal') startCalib();
    else if (a === 'zero') zeroHere();
    else if (a === 'reset') resetCal(false);
  });

  /* =====================================================================
     Modes
     ===================================================================== */
  const modeSeg = $('#modeSeg');
  function setMode(m) {
    if (calib) endCalib();
    if (held) setHold(false);
    if (frozen) setFreeze(false);
    settings.mode = m;
    saveSettings();
    app.dataset.mode = m;
    for (const b of modeSeg.querySelectorAll('button')) b.classList.toggle('on', b.dataset.mode === m);
    if (m === 'laser') startCamera(); else stopCamera();
    autoWant = null;
    updateCalChip();
    layout();
  }
  // Which level mode suits the way the phone is held, or null when in between.
  function wantFor(u) {
    if (Math.abs(u[2]) < 0.57) return 'edge';     // more than ~55° from flat
    if (u[2] > 0.87) return 'surface';            // within ~30° of flat, screen up
    return null;
  }
  let autoWant = null, autoSince = 0;
  function autoSwitch(r, now) {
    if (!settings.auto || calib || held || settings.mode === 'laser') return;
    const w = wantFor(r.u);
    const want = w && w !== settings.mode ? w : null;
    if (want !== autoWant) { autoWant = want; autoSince = now; return; }
    if (want && now - autoSince > 350) setMode(want);
  }
  function applyAuto() { $('#autoChip').classList.toggle('on', settings.auto); }

  modeSeg.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    const m = b.dataset.mode;
    if (m !== 'laser' && settings.auto && sens.u) {
      const w = wantFor(sens.u);
      if (w && w !== m) {
        settings.auto = false;
        applyAuto();
        toast('Auto-switch off. Tap AUTO to turn it back on.');
      }
    }
    setMode(m);
  });
  $('#autoChip').addEventListener('click', () => {
    settings.auto = !settings.auto;
    saveSettings();
    applyAuto();
    toast(settings.auto ? 'Switches between Surface and Edge as you turn the phone' : 'Auto-switch off');
  });

  /* ---------- bottom bar ---------- */
  $('#calBtn').addEventListener('click', openCalSheet);
  $('#calChip').addEventListener('click', openCalSheet);
  $('#holdBtn').addEventListener('click', () => setHold(!held));
  $('#holdChip').addEventListener('click', () => setHold(false));
  function setUnit(u) {
    settings.unit = u;
    saveSettings();
    $('#unitLab').textContent = C.UNITS[u].name;
    for (const b of $('#unitSeg').querySelectorAll('button')) b.classList.toggle('on', b.dataset.unit === u);
  }
  $('#unitBtn').addEventListener('click', () => {
    const order = C.UNIT_ORDER;
    setUnit(order[(order.indexOf(settings.unit) + 1) % order.length]);
  });
  $('#plumbBtn').addEventListener('click', () => { settings.plumb = !settings.plumb; saveSettings(); applyPlumb(); });
  $('#freezeBtn').addEventListener('click', () => setFreeze(!frozen));
  $('#lineBtn').addEventListener('click', () => { eps = 0; toast('Line back at lens height', 1200); });

  /* =====================================================================
     Settings
     ===================================================================== */
  const sheet = $('#setSheet');
  function syncSettings() {
    $('#optAuto').checked = settings.auto;
    $('#optHaptic').checked = settings.haptic;
    $('#optBeep').checked = settings.beep;
    $('#optFov').value = settings.fov;
    $('#fovOut').textContent = settings.fov + '°';
    for (const b of $('#colorSeg').querySelectorAll('button')) b.classList.toggle('on', b.dataset.color === settings.color);
    const sk = cal.surface.kind, ss = $('#calSurfStat');
    ss.textContent = sk === 'cal' ? 'Calibrated' : sk === 'zero' ? 'Zeroed (relative)' : 'Not calibrated';
    ss.className = 'val' + (sk === 'cal' ? ' good' : sk === 'zero' ? ' rel' : '');
    const nc = cal.edge.filter((e) => e.kind === 'cal').length, nz = cal.edge.filter((e) => e.kind === 'zero').length;
    const es = $('#calEdgeStat');
    es.textContent = nc || nz ? [nc && `${nc} calibrated`, nz && `${nz} zeroed`].filter(Boolean).join(', ') + ' of 4 ways up' : 'Not calibrated';
    es.className = 'val' + (nc ? ' good' : nz ? ' rel' : '');
  }
  $('#setBtn').addEventListener('click', () => { syncSettings(); sheet.classList.add('open'); sheet.setAttribute('aria-hidden', 'false'); });
  $('#setClose').addEventListener('click', () => { sheet.classList.remove('open'); sheet.setAttribute('aria-hidden', 'true'); });
  $('#unitSeg').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setUnit(b.dataset.unit); });
  $('#colorSeg').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    settings.color = b.dataset.color;
    saveSettings();
    app.dataset.color = settings.color;
    syncSettings();
  });
  $('#optAuto').addEventListener('change', (e) => { settings.auto = e.target.checked; saveSettings(); applyAuto(); });
  $('#optHaptic').addEventListener('change', (e) => { settings.haptic = e.target.checked; saveSettings(); if (settings.haptic) haptic(); });
  $('#optBeep').addEventListener('change', (e) => { settings.beep = e.target.checked; saveSettings(); unlockAudio(); if (settings.beep) setTimeout(() => beep(1320, 0.08, 0), 30); });
  $('#optFov').addEventListener('input', (e) => { settings.fov = +e.target.value; $('#fovOut').textContent = settings.fov + '°'; saveSettings(); });
  $('#calResetAll').addEventListener('click', () => {
    if (!confirm('Reset all calibration?')) return;
    resetCal(true);
    syncSettings();
    updateCalChip();
  });

  /* =====================================================================
     Layout and loop
     ===================================================================== */
  function layout() {
    if (settings.mode === 'surface') {
      const sv = $('#surfaceView');
      const W = sv.clientWidth, H = sv.clientHeight, readH = $('.sread').offsetHeight;
      const vs = Math.floor(clamp(Math.min(W - 30 - 14, H - readH - 30 - 20 - 14 * 2), 120, 560));
      geo.vs = vs;
      geo.bs = Math.round(clamp(vs * 0.16, 30, 64));
      geo.travel = vs / 2 - geo.bs / 2 - 6;
      geo.tube = vs / 2 - 22 - 6;
      sv.style.setProperty('--vs', vs + 'px');
      sv.style.setProperty('--bs', geo.bs + 'px');
      drawRings();
    } else if (settings.mode === 'edge') {
      const ev = $('#edgeView'), eb = Math.floor(Math.min(ev.clientWidth, ev.clientHeight));
      ev.style.setProperty('--eb', eb + 'px');
      geo.etube = eb * 0.4 - 22 - 6;
    }
  }
  window.addEventListener('resize', layout);
  window.addEventListener('orientationchange', () => setTimeout(layout, 120));

  function frame(now) {
    requestAnimationFrame(frame);
    if (!sens.u) return;
    const r = compute();
    lastR = r;
    autoSwitch(r, now);
    if (calib) stepCalib(r, now);
    const show = held || r;
    if (settings.mode === 'surface') renderSurface(show.surf, now);
    else if (settings.mode === 'edge') renderEdge(show.edge, now);
    else { renderLaser(r); setLevel(false, now); }
    updateCalChip();
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      if (frozen) setFreeze(false);
      stopCamera();
    } else {
      keepAwake();
      if (settings.mode === 'laser') startCamera();
    }
  });
  document.addEventListener('gesturestart', (e) => e.preventDefault());

  // For testing in a desktop browser: levelDebug.feed(beta, gamma, alpha).
  window.levelDebug = { feed, compute: () => (sens.u ? compute() : null) };

  /* ---------- start ---------- */
  app.dataset.color = settings.color;
  setUnit(settings.unit);
  applyAuto();
  applyPlumb();
  setMode(settings.mode);
  requestAnimationFrame(frame);

  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
})();
