/*
 * Tile map (Leaflet + OpenStreetMap) for the ride trace, coloured by lean.
 * If Leaflet is missing or tiles cannot load (offline, sandboxed page),
 * calls onUnavailable() so the page can fall back to its plain SVG drawing.
 *
 * Embedded in the page the map does not capture page scrolling: no wheel zoom,
 * and on touch screens no one-finger panning. setExpanded(true) (full-screen
 * view) turns all gestures on.
 */
(function (root) {
  'use strict';

  function create(el, { onPick, onUnavailable }) {
    const L = root.L;
    if (!L) { onUnavailable(); return null; }

    const touch = root.matchMedia && root.matchMedia('(pointer: coarse)').matches;
    const map = L.map(el, {
      preferCanvas: true, zoomControl: true, attributionControl: true,
      scrollWheelZoom: false, dragging: !touch
    });
    const tiles = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
    }).addTo(map);

    // Give up on tiles if the first ones fail and none ever loads.
    let loaded = false, failed = 0, gaveUp = false;
    tiles.on('tileload', () => { loaded = true; });
    tiles.on('tileerror', () => {
      if (loaded || gaveUp) return;
      if (++failed >= 2) { gaveUp = true; setTimeout(() => { map.remove(); onUnavailable(); }, 0); }
    });

    const layer = L.layerGroup().addTo(map);
    const cursor = L.circleMarker([0, 0], { radius: 8, weight: 3, color: '#13242e', fillColor: '#fff', fillOpacity: 1 });
    let series = null, bounds = null;

    // Leaflet's canvas renderer needs concrete colours, not CSS variables.
    const probe = document.createElement('span');
    probe.hidden = true;
    document.body.appendChild(probe);
    const resolve = (css) => { probe.style.color = css; return getComputedStyle(probe).color; };

    map.on('click', (ev) => {
      if (!series) return;
      const p = map.latLngToContainerPoint(ev.latlng);
      let best = -1, bd = Infinity;
      for (let i = 0; i < series.lat.length; i++) {
        const q = map.latLngToContainerPoint([series.lat[i], series.lon[i]]);
        const d = (q.x - p.x) ** 2 + (q.y - p.y) ** 2;
        if (d < bd) { bd = d; best = i; }
      }
      if (bd < 900) onPick(best);
    });

    const ro = new ResizeObserver(() => map.invalidateSize());
    ro.observe(el);

    return {
      draw(res, { leanBin, colors, marks, startLabel, endLabel }) {
        series = res.series;
        layer.clearLayers();
        const S = series, n = S.t.length;
        if (!n) return;
        const cols = colors.map(resolve);
        // Split the trace into runs of equal lean bin; each run shares its first
        // point with the previous run so the line stays continuous.
        const byBin = colors.map(() => []);
        const all = [];
        let run = null, bin = -1, seg = null;
        for (let i = 0; i < n; i++) {
          const ll = [S.lat[i], S.lon[i]];
          if (S.segStart[i]) { seg = [ll]; all.push(seg); run = null; bin = -1; continue; }
          seg.push(ll);
          const b = leanBin(S.lean[i]);
          if (b !== bin) { run = [[S.lat[i - 1], S.lon[i - 1]]]; byBin[b].push(run); bin = b; }
          run.push(ll);
        }
        L.polyline(all, { color: '#ffffff', weight: 7, opacity: 0.85, interactive: false }).addTo(layer);
        byBin.forEach((runs, b) => {
          if (runs.length) L.polyline(runs, { color: cols[b], weight: b ? 5 : 4, opacity: 1, interactive: false }).addTo(layer);
        });
        L.circleMarker([S.lat[0], S.lon[0]], { radius: 7, weight: 3, color: '#13242e', fillColor: '#fff', fillOpacity: 1 })
          .bindTooltip(startLabel).addTo(layer);
        L.circleMarker([S.lat[n - 1], S.lon[n - 1]], { radius: 7, weight: 3, color: '#fff', fillColor: '#13242e', fillOpacity: 1 })
          .bindTooltip(endLabel).addTo(layer);
        for (const m of marks) {
          L.circleMarker([S.lat[m.i], S.lon[m.i]], { radius: 7, weight: 2, color: '#fff', fillColor: resolve(m.color), fillOpacity: 1 })
            .bindTooltip(m.label, { permanent: true, direction: 'top', className: 'leanTip' })
            .on('click', () => onPick(m.i))
            .addTo(layer);
        }
        bounds = L.latLngBounds(all.flat());
        map.fitBounds(bounds, { padding: [20, 20] });
      },
      cursor(i) {
        if (i === null || !series) { cursor.remove(); return; }
        const ll = [series.lat[i], series.lon[i]];
        cursor.setLatLng(ll).addTo(map).bringToFront();
        if (!map.getBounds().pad(-0.1).contains(ll)) map.panTo(ll);
      },
      setExpanded(on) {
        if (on || !touch) map.dragging.enable(); else map.dragging.disable();
        if (on) map.scrollWheelZoom.enable(); else map.scrollWheelZoom.disable();
        // wait for the new layout before re-fitting the trace
        setTimeout(() => { map.invalidateSize(); if (bounds) map.fitBounds(bounds, { padding: [20, 20] }); }, 60);
      }
    };
  }

  root.RideMap = { create };
})(typeof globalThis !== 'undefined' ? globalThis : this);
