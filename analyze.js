/*
 * GPX ride analysis: lean angle, longitudinal acceleration, speed, elevation.
 * GPS-only. Pure functions, no DOM: runs in a browser (window.GpxAnalysis)
 * and in a JS shell for testing. Kept dependency-free so it can be ported
 * to Kotlin/Java (OsmAnd-shared) later.
 *
 * Sign conventions:
 *   lean  > 0 : right turn,  lean < 0 : left turn   (degrees)
 *   accel > 0 : accelerating, accel < 0 : braking    (g)
 */
(function (root) {
  'use strict';

  const G = 9.80665;
  const EARTH_R = 6371008.8;

  // Filtering parameters, calibrated on real 1 Hz recordings (Calimoto, DMD2).
  const DEFAULTS = {
    maxHdop: 20,              // drop points with worse reported accuracy (only if present)
    segmentGapS: 10,          // a time gap longer than this splits the track
    maxSpeedMs: 250 / 3.6,    // implied speed above this = position jump
    maxAccelG: 1.2,           // implied speed change above this vs last valid point = jump
    jumpCheckMaxDt: 5,        // only apply the accel jump test over short intervals
    hampelWindow: 7,          // speed outlier filter window (samples)
    hampelK: 3,               // ... threshold in robust sigmas
    hampelFloorMs: 10 / 3.6,  // ... but never flag deviations below this
    speedSmoothWindow: 5,     // centered moving average on speed (samples)
    leanWindowS: 5,           // heading change measured over +/- this many seconds
                              // (5 s matched Calimoto's reported max lean: 33 vs 32 deg)
    leanMinChordM: 3,         // each chord must be at least this long
    leanMinSpeedMs: 15 / 3.6, // no lean below this speed
    leanMaxDeg: 60,           // physically implausible above this
    curveMinLeanDeg: 10,      // a curve is a run above this lean
    curveMergeGapS: 3,        // short dips below threshold do not split a curve
    curveMinDurationS: 2,
    eventMinG: 0.15,          // braking/acceleration event threshold
    eventMinDurationS: 2,
    eleMedianWindow: 5,
    eleMeanWindow: 5,
    eleHysteresisM: 3,        // ignore elevation wiggles smaller than this
    movingMinSpeedMs: 5 / 3.6,
    lowSamplingS: 2           // warn when the median interval is above this
  };

  // ---------- geometry ----------
  const rad = (d) => d * Math.PI / 180;
  const deg = (r) => r * 180 / Math.PI;

  function distance(lat1, lon1, lat2, lon2) {
    const p1 = rad(lat1), p2 = rad(lat2);
    const dp = p2 - p1, dl = rad(lon2 - lon1);
    const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
    return 2 * EARTH_R * Math.asin(Math.min(1, Math.sqrt(a)));
  }

  function bearing(lat1, lon1, lat2, lon2) {
    const p1 = rad(lat1), p2 = rad(lat2), dl = rad(lon2 - lon1);
    const y = Math.sin(dl) * Math.cos(p2);
    const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
    return Math.atan2(y, x);
  }

  function wrapPi(a) {
    while (a > Math.PI) a -= 2 * Math.PI;
    while (a < -Math.PI) a += 2 * Math.PI;
    return a;
  }

  // ---------- filters ----------
  function median(arr) {
    const s = arr.slice().sort((x, y) => x - y);
    const m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }

  function medianFilter(x, w) {
    const h = w >> 1, out = new Array(x.length);
    for (let i = 0; i < x.length; i++) {
      out[i] = median(x.slice(Math.max(0, i - h), i + h + 1));
    }
    return out;
  }

  function movingAverage(x, w) {
    const h = w >> 1, out = new Array(x.length);
    for (let i = 0; i < x.length; i++) {
      let s = 0, n = 0;
      for (let j = Math.max(0, i - h); j <= Math.min(x.length - 1, i + h); j++) { s += x[j]; n++; }
      out[i] = s / n;
    }
    return out;
  }

  // Replace samples that deviate from the local median by more than
  // max(k * robust sigma, floor) with that median.
  function hampel(x, w, k, floor) {
    const h = w >> 1, out = x.slice();
    let replaced = 0;
    for (let i = 0; i < x.length; i++) {
      const win = x.slice(Math.max(0, i - h), i + h + 1);
      const m = median(win);
      const mad = 1.4826 * median(win.map((v) => Math.abs(v - m)));
      if (Math.abs(x[i] - m) > Math.max(k * mad, floor)) { out[i] = m; replaced++; }
    }
    return { values: out, replaced };
  }

  // Median of 3 on a series with nulls; keeps nulls where the window is incomplete.
  function median3(x) {
    const out = new Array(x.length).fill(null);
    for (let i = 1; i < x.length - 1; i++) {
      const a = x[i - 1], b = x[i], c = x[i + 1];
      if (a === null || b === null || c === null) continue;
      out[i] = Math.max(Math.min(a, b), Math.min(Math.max(a, b), c));
    }
    return out;
  }

  // ---------- parsing ----------
  // Regex-based so it is fast on 20+ MB files and works without DOMParser.
  // Handles GPX 1.0 (<speed>) and 1.1 with extensions (<osmand:speed>, <gpxtpx:speed>...).
  function parseGpx(text) {
    const num = (s) => { const v = parseFloat(s); return Number.isFinite(v) ? v : null; };
    const tag = (body, name) => {
      const m = body.match(new RegExp('<(?:[\\w-]+:)?' + name + '\\b[^>]*>\\s*([^<]*?)\\s*</'));
      return m ? m[1] : null;
    };
    const attr = (s, name) => {
      const m = s.match(new RegExp('\\b' + name + '\\s*=\\s*["\']([^"\']+)'));
      return m ? m[1] : null;
    };
    const creatorM = text.match(/<gpx\b[^>]*\bcreator\s*=\s*["']([^"']*)/);
    const nameM = text.match(/<(?:metadata|trk)\b[\s\S]*?<name>\s*([^<]*?)\s*<\/name>/);
    const points = [];
    const re = /<\/trkseg>|<trkpt\b([^>]*?)(?:\/>|>([\s\S]*?)<\/trkpt>)/g;
    let m, segStart = true;
    while ((m = re.exec(text))) {
      if (m[0] === '</trkseg>') { segStart = true; continue; }
      const lat = num(attr(m[1], 'lat')), lon = num(attr(m[1], 'lon'));
      const body = m[2] || '';
      const time = tag(body, 'time');
      const t = time ? Date.parse(time) / 1000 : NaN;
      if (lat === null || lon === null || !Number.isFinite(t)) continue;
      const ele = tag(body, 'ele'), spd = tag(body, 'speed'), hdop = tag(body, 'hdop');
      points.push({
        lat, lon, t,
        ele: ele === null ? null : num(ele),
        speed: spd === null ? null : num(spd),
        hdop: hdop === null ? null : num(hdop),
        segStart
      });
      segStart = false;
    }
    return {
      creator: creatorM ? creatorM[1] : '',
      name: nameM ? nameM[1] : '',
      points
    };
  }

  // ---------- days ----------
  function localDateKey(t) {
    const d = new Date(t * 1000);
    return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
  }

  // One entry per local calendar day; pauses within a day do not split it.
  function splitDays(points) {
    const days = [];
    let cur = null, prev = null;
    for (const p of points) {
      if (!prev || localDateKey(p.t) !== localDateKey(prev.t)) {
        cur = [];
        days.push(cur);
        cur.push(Object.assign({}, p, { segStart: true }));
      } else {
        cur.push(p);
      }
      prev = p;
    }
    return days.filter((d) => d.length >= 10);
  }

  // ---------- sampling ----------
  function sampling(points, o) {
    const dts = [];
    let gaps = 0;
    for (let i = 1; i < points.length; i++) {
      const dt = points[i].t - points[i - 1].t;
      if (dt <= 0) continue;
      if (dt > o.segmentGapS) gaps++; else dts.push(dt);
    }
    const medianDt = dts.length ? median(dts) : NaN;
    return { medianDt, gaps, lowSampling: !(medianDt <= o.lowSamplingS) };
  }

  // ---------- cleaning & segmentation ----------
  function segment(points, o) {
    const segs = [];
    const dropped = { hdop: 0, time: 0, jump: 0 };
    let cur = null, last = null, vLast = null, rejectRun = 0;
    const start = (p) => { cur = [p]; segs.push(cur); last = p; vLast = null; rejectRun = 0; };
    for (const p of points) {
      if (p.hdop !== null && p.hdop > o.maxHdop) { dropped.hdop++; continue; }
      if (!last || p.segStart || p.t - last.t > o.segmentGapS) { start(p); continue; }
      const dt = p.t - last.t;
      if (dt <= 0) { dropped.time++; continue; }
      const v = distance(last.lat, last.lon, p.lat, p.lon) / dt;
      const bad = v > o.maxSpeedMs ||
        (vLast !== null && dt <= o.jumpCheckMaxDt && Math.abs(v - vLast) / dt > o.maxAccelG * G);
      if (bad) {
        // A few consecutive rejections means the previous point was the bad one,
        // or the receiver re-acquired after a gap: restart from here.
        if (rejectRun < 3) { rejectRun++; dropped.jump++; continue; }
        start(p);
        continue;
      }
      rejectRun = 0;
      cur.push(p);
      last = p;
      vLast = v;
    }
    return { segs: segs.filter((s) => s.length >= 5), dropped };
  }

  // ---------- main analysis ----------
  function analyze(points, opts) {
    const o = Object.assign({}, DEFAULTS, opts);
    const samp = sampling(points, o);
    const withSpeed = points.filter((p) => p.speed !== null).length;
    const useGpsSpeed = points.length > 0 && withSpeed / points.length >= 0.9;
    const { segs, dropped } = segment(points, o);

    // Flat series over all segments; segStart marks breaks for drawing.
    const S = { lat: [], lon: [], t: [], d: [], ele: [], v: [], a: [], lean: [], segStart: [] };
    let cumD = 0, movingTime = 0, movingDist = 0, hampelReplaced = 0;

    for (const seg of segs) {
      const n = seg.length;
      const t = seg.map((p) => p.t);
      const step = new Array(n).fill(0);
      for (let i = 1; i < n; i++) step[i] = distance(seg[i - 1].lat, seg[i - 1].lon, seg[i].lat, seg[i].lon);

      // speed (m/s)
      let v = new Array(n);
      for (let i = 0; i < n; i++) {
        const gps = seg[i].speed;
        if (useGpsSpeed && gps !== null && gps >= 0) { v[i] = gps; continue; }
        const i0 = Math.max(0, i - 1), i1 = Math.min(n - 1, i + 1);
        let dd = 0;
        for (let j = i0 + 1; j <= i1; j++) dd += step[j];
        v[i] = dd / Math.max(t[i1] - t[i0], 1e-3);
      }
      const h = hampel(v, o.hampelWindow, o.hampelK, o.hampelFloorMs);
      hampelReplaced += h.replaced;
      const vs = movingAverage(h.values, o.speedSmoothWindow);

      // longitudinal acceleration (g)
      const a = new Array(n).fill(null);
      for (let i = 1; i < n - 1; i++) {
        const g = (vs[i + 1] - vs[i - 1]) / (t[i + 1] - t[i - 1]) / G;
        a[i] = Math.abs(g) > o.maxAccelG ? null : g;
      }

      // lean angle (deg): theta = atan(v * omega / g), omega from heading change
      let lean = new Array(n).fill(null);
      const W = o.leanWindowS - 0.25; // tolerate timestamp jitter (0.99 s steps)
      let j0 = 0, j2 = 0;
      for (let i = 0; i < n; i++) {
        while (j0 < i && t[i] - t[j0 + 1] >= W) j0++;
        if (j2 < i) j2 = i;
        while (j2 < n - 1 && t[j2] - t[i] < W) j2++;
        if (t[i] - t[j0] < W || t[j2] - t[i] < W) continue;
        if (vs[i] < o.leanMinSpeedMs) continue;
        const p0 = seg[j0], p1 = seg[i], p2 = seg[j2];
        if (distance(p0.lat, p0.lon, p1.lat, p1.lon) < o.leanMinChordM) continue;
        if (distance(p1.lat, p1.lon, p2.lat, p2.lon) < o.leanMinChordM) continue;
        const dh = wrapPi(bearing(p1.lat, p1.lon, p2.lat, p2.lon) - bearing(p0.lat, p0.lon, p1.lat, p1.lon));
        const omega = dh / ((t[j2] - t[j0]) / 2);
        lean[i] = deg(Math.atan(vs[i] * omega / G));
      }
      lean = median3(lean).map((x) => (x !== null && Math.abs(x) > o.leanMaxDeg ? null : x));

      // elevation
      const eleRaw = seg.map((p) => p.ele);
      let ele = new Array(n).fill(null);
      if (eleRaw.every((e) => e !== null)) {
        ele = movingAverage(medianFilter(eleRaw, o.eleMedianWindow), o.eleMeanWindow);
      }

      for (let i = 0; i < n; i++) {
        if (i > 0) {
          cumD += step[i];
          const dt = t[i] - t[i - 1];
          if ((vs[i] + vs[i - 1]) / 2 >= o.movingMinSpeedMs) { movingTime += dt; movingDist += step[i]; }
        }
        S.lat.push(seg[i].lat); S.lon.push(seg[i].lon); S.t.push(t[i]); S.d.push(cumD);
        S.ele.push(ele[i]); S.v.push(vs[i]); S.a.push(a[i]); S.lean.push(lean[i]);
        S.segStart.push(i === 0);
      }
    }

    const N = S.t.length;
    const summary = {
      distance: cumD, movingTime, movingDist,
      totalTime: N ? S.t[N - 1] - S.t[0] : 0,
      start: N ? S.t[0] : null, end: N ? S.t[N - 1] : null,
      vAvg: movingTime > 0 ? movingDist / movingTime : null,
      vMax: null, leanL: null, leanR: null, brake: null, accel: null,
      eleMax: null, eleMin: null, gain: 0, loss: 0
    };
    const better = (cur, i, val, cmp) => (cur === null || cmp(val, cur.value) ? { value: val, i } : cur);
    let ref = null;
    for (let i = 0; i < N; i++) {
      summary.vMax = better(summary.vMax, i, S.v[i], (x, y) => x > y);
      if (S.lean[i] !== null) {
        if (S.lean[i] < 0) summary.leanL = better(summary.leanL, i, S.lean[i], (x, y) => x < y);
        else summary.leanR = better(summary.leanR, i, S.lean[i], (x, y) => x > y);
      }
      if (S.a[i] !== null) {
        if (S.a[i] < 0) summary.brake = better(summary.brake, i, S.a[i], (x, y) => x < y);
        else summary.accel = better(summary.accel, i, S.a[i], (x, y) => x > y);
      }
      const e = S.ele[i];
      if (e !== null) {
        summary.eleMax = better(summary.eleMax, i, e, (x, y) => x > y);
        summary.eleMin = better(summary.eleMin, i, e, (x, y) => x < y);
        if (ref === null) ref = e;
        else if (e - ref >= o.eleHysteresisM) { summary.gain += e - ref; ref = e; }
        else if (ref - e >= o.eleHysteresisM) { summary.loss += ref - e; ref = e; }
      }
    }

    return {
      params: o,
      sampling: samp,
      speedSource: useGpsSpeed ? 'gps' : 'positions',
      dropped: Object.assign(dropped, { speedOutliers: hampelReplaced }),
      inputPoints: points.length,
      series: S,
      summary,
      curves: findRuns(S, S.lean, (x) => Math.abs(x) >= o.curveMinLeanDeg, o.curveMergeGapS, o.curveMinDurationS),
      brakes: findRuns(S, S.a, (x) => x <= -o.eventMinG, 1.5, o.eventMinDurationS),
      accels: findRuns(S, S.a, (x) => x >= o.eventMinG, 1.5, o.eventMinDurationS)
    };
  }

  // Group samples that satisfy `hit` (same sign, within mergeGapS, same segment)
  // into runs lasting at least minDurS. Each run reports its peak.
  function findRuns(S, x, hit, mergeGapS, minDurS) {
    const runs = [];
    let cur = null;
    const close = () => {
      if (cur && S.t[cur.end] - S.t[cur.start] >= minDurS) runs.push(cur);
      cur = null;
    };
    for (let i = 0; i < x.length; i++) {
      if (S.segStart[i]) close();
      const val = x[i];
      if (val === null || !hit(val)) continue;
      const sign = Math.sign(val);
      if (cur && (sign !== cur.sign || S.t[i] - S.t[cur.end] > mergeGapS)) close();
      if (!cur) cur = { start: i, end: i, sign, peak: i };
      cur.end = i;
      if (Math.abs(val) > Math.abs(x[cur.peak])) cur.peak = i;
    }
    close();
    return runs
      .map((r) => ({
        peakValue: x[r.peak], peak: r.peak, start: r.start, end: r.end,
        duration: S.t[r.end] - S.t[r.start],
        vPeak: S.v[r.peak], vStart: S.v[r.start], vEnd: S.v[r.end], d: S.d[r.peak]
      }))
      .sort((p, q) => Math.abs(q.peakValue) - Math.abs(p.peakValue));
  }

  const api = { G, DEFAULTS, parseGpx, splitDays, analyze, distance, bearing };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.GpxAnalysis = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
