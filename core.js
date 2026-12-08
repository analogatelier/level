/* Level math: phone orientation -> gravity vector -> readings. No DOM in here.
   Frames: "device" is the phone's own frame (x right, y toward the top, z out of the screen).
   "screen" is the same thing turned to match how the page is currently displayed. */
(function (root) {
  'use strict';
  const D = Math.PI / 180, R = 180 / Math.PI;
  const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
  const wrap180 = (a) => ((((a + 180) % 360) + 360) % 360) - 180;

  // World "up" in the device frame, rebuilt from DeviceOrientationEvent beta/gamma.
  // Rebuilding the vector (instead of reading the Euler angles) stays stable when
  // the phone is upright, where gamma on its own jumps around.
  function upFromEuler(beta, gamma) {
    const b = beta * D, g = gamma * D;
    return [-Math.sin(g) * Math.cos(b), Math.sin(b), Math.cos(g) * Math.cos(b)];
  }

  function normalize(v) {
    const n = Math.hypot(v[0], v[1], v[2]) || 1;
    return [v[0] / n, v[1] / n, v[2] / n];
  }

  function angleBetween(a, b) {
    return Math.acos(clamp(a[0] * b[0] + a[1] * b[1] + a[2] * b[2], -1, 1)) * R;
  }

  // 2D rotation from device frame into screen frame. angle = screen orientation angle
  // (90 = phone turned counter-clockwise into landscape).
  function rot2(x, y, angle) {
    const a = angle * D, c = Math.cos(a), s = Math.sin(a);
    return [x * c - y * s, x * s + y * c];
  }
  function toScreen(v, angle) {
    const p = rot2(v[0], v[1], angle);
    return [p[0], p[1], v[2]];
  }

  /* ---- Surface: phone lying screen-up ---- */
  // Tilt about each axis: x > 0 means the right side is high, y > 0 the top is high.
  function surfaceTilt(u) {
    return [Math.atan2(u[0], u[2]) * R, Math.atan2(u[1], u[2]) * R];
  }
  // Total tilt from the two axis tilts (exact for any size, not Pythagoras on angles).
  function combine(tx, ty) {
    return Math.atan(Math.hypot(Math.tan(tx * D), Math.tan(ty * D))) * R;
  }

  /* ---- Edge: phone standing on an edge, or a side held against a post ---- */
  // Direction of "up" within the screen plane, from the phone's top toward its right side.
  // 0 = upright, 90 = standing on its left edge, 180 = upside down, -90 = on its right edge.
  function planeAngle(u) { return Math.atan2(u[0], u[1]) * R; }
  // Which edge is down: 0 bottom, 1 left, 2 top, 3 right.
  function quadrant(a) { return (((Math.round(a / 90) % 4) + 4) % 4); }
  // Distance from the nearest edge-down position. > 0 means the user's right end is high.
  function deviation(a) { return a - Math.round(a / 90) * 90; }

  /* ---- Laser: the horizon drawn into the camera picture ----
     The horizon in a photo runs through everything at the same height as the lens,
     which is what a laser level projects. s = up vector in screen frame, f = focal
     length in CSS px, eps = how far above the horizon the line sits (deg).
     Returns the line's centre relative to the picture centre (CSS px, y down) and its
     rotation (deg, clockwise), plus the camera's aim above horizontal. */
  function laserLine(s, f, eps) {
    const rho = Math.hypot(s[0], s[1]);
    if (rho < 0.02) return null; // aimed straight up or down: no horizon in view
    const nx = s[0] / rho, ny = s[1] / rho;
    const aim = Math.asin(clamp(-s[2], -1, 1));
    const d = eps * D - aim;
    if (Math.abs(d) > 85 * D) return null;
    const t = f * Math.tan(d);
    return { x: nx * t, y: -ny * t, rot: Math.atan2(nx, ny) * R, aim: aim * R };
  }
  // Elevation (deg) of the level line that passes through screen point (px, py),
  // measured from the picture centre, CSS px, y down.
  function elevationAt(s, f, px, py) {
    const rho = Math.hypot(s[0], s[1]) || 1;
    const t = (px * s[0] - py * s[1]) / rho;
    const aim = Math.asin(clamp(-s[2], -1, 1));
    return (aim + Math.atan(t / f)) * R;
  }
  // Focal length in CSS px for a video shown with object-fit: cover.
  // fov = field of view across the video's long side.
  function focalPx(fov, vw, vh, W, H) {
    const half = Math.tan(clamp(fov, 20, 150) * D / 2);
    if (!vw || !vh) return Math.max(W, H) / 2 / half;
    return (Math.max(vw, vh) / 2 / half) * Math.max(W / vw, H / vh);
  }

  // Heading (deg, arbitrary zero) of a phone axis projected on the floor. Only used to
  // notice the phone being turned around during calibration. Null if the axis is near vertical.
  function heading(alpha, beta, gamma, axis) {
    if (alpha == null) return null;
    const a = alpha * D, b = beta * D, g = gamma * D;
    let x, y;
    if (axis === 'y') {
      x = -Math.sin(a) * Math.cos(b);
      y = Math.cos(a) * Math.cos(b);
    } else {
      x = Math.sin(g) * Math.cos(a) + Math.sin(b) * Math.cos(g) * Math.sin(a);
      y = Math.sin(g) * Math.sin(a) - Math.sin(b) * Math.cos(g) * Math.cos(a);
    }
    if (Math.hypot(x, y) < 0.3) return null;
    return Math.atan2(x, y) * R;
  }

  /* ---- Units ---- */
  const UNITS = {
    deg: { short: '°', name: 'Degrees' },
    pct: { short: '%', name: 'Percent' },
    inft: { short: 'in/ft', name: 'in/ft' },
    mmm: { short: 'mm/m', name: 'mm/m' },
  };
  const UNIT_ORDER = ['deg', 'pct', 'inft', 'mmm'];

  // Format an angle's size (sign dropped) in a unit. Returns { n, u }.
  function fmt(deg, unit) {
    const a = Math.abs(deg);
    if (!isFinite(a)) return { n: '—', u: '' };
    if (unit === 'deg' || !UNITS[unit]) return { n: a.toFixed(a >= 100 ? 0 : 1), u: '°' };
    if (a >= 89.9) return { n: '—', u: UNITS[unit].short };
    const t = Math.tan(a * D);
    if (unit === 'pct') { const v = t * 100; return { n: v.toFixed(v >= 100 ? 0 : v >= 10 ? 1 : 2), u: '%' }; }
    if (unit === 'inft') { const v = t * 12; return { n: v.toFixed(v >= 100 ? 0 : v >= 10 ? 1 : 2), u: 'in/ft' }; }
    const v = t * 1000;
    return { n: v.toFixed(v >= 100 ? 0 : 1), u: 'mm/m' };
  }

  // Rise per foot as the nearest 1/16 inch: "1/4", "1 3/16". Empty if it rounds to 0.
  function inchFraction(deg) {
    const v = Math.tan(Math.min(Math.abs(deg), 89) * D) * 12;
    const n = Math.round(v * 16);
    if (n === 0 || v > 99) return '';
    const whole = Math.floor(n / 16);
    let num = n % 16, den = 16;
    while (num && num % 2 === 0) { num /= 2; den /= 2; }
    if (!num) return String(whole);
    return (whole ? whole + ' ' : '') + num + '/' + den;
  }

  const api = {
    clamp, wrap180, upFromEuler, normalize, angleBetween, rot2, toScreen,
    surfaceTilt, combine, planeAngle, quadrant, deviation,
    laserLine, elevationAt, focalPx, heading, UNITS, UNIT_ORDER, fmt, inchFraction,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.LevelCore = api;
})(this);
