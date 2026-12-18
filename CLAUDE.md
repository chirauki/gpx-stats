# CLAUDE.md

Context for Claude sessions working on this repo.

## What this is

Static web app that analyses motorcycle ride recordings (GPX) and shows Calimoto-style end-of-ride stats, computed **from GPS data only**:
max lean angle left/right (and per curve), braking and acceleration forces, speeds, elevation, climb.
Recordings come mainly from OsmAnd's Trip recording plugin (Android); Calimoto and DMD2 exports also work.

- Live: https://chirauki.github.io/gpx-stats/ (GitHub Pages, deployed by Actions on push to `main`).
- Phase 1 (done): this web app.
- Phase 2 (not started): port the calculation into a fork of OsmAnd (`OsmAnd-shared` track analysis) so it shows inside the app. `analyze.js` is kept dependency-free for that port.

## Working agreements with the user

- Explain and talk in **Spanish**. Code, comments and commit messages in **English**.
- The algorithm must be **bike-agnostic**: no per-bike tuning; only physical plausibility caps.
- **Ask before** pushing, changing GitHub repo/Pages settings, or anything public. Each push has been explicitly approved.
- Never commit GPX files (personal location data). `.gitignore` excludes `*.gpx`; test files may sit in the working folder.
- Before changing filtering parameters, check them against real recordings and propose the change first.

## Files

| File | Role |
|---|---|
| `analyze.js` | All the maths. Pure functions, no DOM, no deps. Exposes `GpxAnalysis` (`parseGpx`, `splitDays`, `analyze`, `DEFAULTS`, `distance`, `bearing`). |
| `index.html` | UI: inline CSS + one inline script. i18n dictionary (`I18N.es` / `I18N.en`), summary, charts (SVG), lists, sample route generator. |
| `map.js` | `RideMap`: Leaflet + OSM tiles, trace coloured by lean. Calls `onUnavailable` (no Leaflet, or tiles fail) so the page falls back to its SVG trace. |
| `sw.js` | Service worker: offline shell (network-first for own files) + Web Share Target (`POST ./share` → cache `gpx-share` → redirect `./?shared=1`). |
| `manifest.webmanifest` | PWA manifest incl. `share_target` for `.gpx`. |
| `icon-192.png`, `icon-512.png` | App icons (generated with a small pure-Python PNG writer, no PIL available). |
| `.github/workflows/pages.yml` | Copies the site files to `_site/`, stamps `__BUILD_SHA__` / `__BUILD_TIME__` in `index.html`, deploys Pages. |

## Algorithm (analyze.js)

Conventions: lean > 0 = right turn, < 0 = left (degrees). Accel > 0 = accelerating, < 0 = braking (g, `G = 9.80665`).

1. **Parse** with regexes (fast on 20+ MB files; no DOMParser). Handles GPX 1.0 `<speed>` and 1.1 extensions (`<osmand:speed>`, any `ns:speed`), `<hdop>`, `</trkseg>` breaks.
2. **Segment & clean**: drop hdop > 20 (only if present), drop dt ≤ 0, split on gaps > 10 s, drop position jumps (> 250 km/h, or > 1.2 g speed change vs last valid point; after 3 rejections restart the segment).
3. **Speed**: GPS speed if ≥ 90 % of points have it, else central difference of positions. Then Hampel filter (7 pts, 3σ, floor 10 km/h) and 5-pt moving average.
4. **Accel**: central difference of smoothed speed; |a| > 1.2 g → null.
5. **Lean**: heading change between chords p(i−W)→p(i) and p(i)→p(i+W), with W = **±5 s** (time-based, not index-based), chords ≥ 3 m, speed ≥ 15 km/h; θ = atan(v·ω/g); then median-of-3; |θ| > 60° → null.
6. **Curves**: runs of |lean| ≥ 10°, same sign, merged across dips < 3 s, duration ≥ 2 s. **Brake/accel events**: |a| ≥ 0.15 g for ≥ 2 s.
7. **Elevation**: median-5 + mean-5, climb with 3 m hysteresis.
8. **Days**: `splitDays` splits by local calendar date only (pauses within a day don't split).

All parameters live in `DEFAULTS` with comments. The UI exposes only the lean window (±3…±6 s).

### Calibration evidence (why the numbers are what they are)

- Tested on three real 1 Hz recordings: Calimoto road ride, DMD2 road ride, DMD multi-day off-road log (108k points, GPX 1.0 with `<speed>`). None had hdop.
- A ±2-sample heading window gave 47–50° spikes: off-road they were single-point GPS zigzags (+48 → −50), removed by median-of-3.
- The same road ride was reported by Calimoto as: max lean 32° left, max 117 km/h, max accel 5.2 m/s², avg 61 km/h. With current defaults: 33° / 120.5 km/h / 5.4 m/s² / 64 km/h. Window sweep on that ride: ±3 s 39°, ±4 s 35.5°, **±5 s 33°**, ±6 s 31°.
- Average speed differs mainly by the moving-time threshold (5 km/h); not tuned.
- Known limit: at 1 Hz, short curves (hairpins) and brief hard stops are under-estimated. Lean is bike+rider combined (off-road with the bike pushed under you, the bike leans more).

## i18n

- Static text: `data-i18n` (textContent), `data-i18n-html`, `data-i18n-aria` → applied by `applyStatic()`.
- Dynamic text: `t(key, vars)` with `{name}` placeholders; some entries are functions (plurals, parameter table).
- **Every new string goes in both `I18N.es` and `I18N.en`.** Language: saved `localStorage.gpxLang`, else browser language (es/ca/gl/eu → es, otherwise en). Number/date locale follows (`es-ES` / `en-GB`).

## Testing

No Node on this Mac. Use the built-in JavaScriptCore shell to run `analyze.js` against GPX files:

```sh
JSC=/System/Library/Frameworks/JavaScriptCore.framework/Versions/Current/Helpers/jsc
cat > /tmp/check.js <<'EOF'
load('analyze.js'); const A = globalThis.GpxAnalysis;
for (const f of arguments) {
  const g = A.parseGpx(readFile(f)), r = A.analyze(g.points), s = r.summary;
  print(f, 'pts', g.points.length, 'days', A.splitDays(g.points).length, 'speed', r.speedSource,
    'leanL', s.leanL && s.leanL.value.toFixed(1), 'leanR', s.leanR && s.leanR.value.toFixed(1),
    'vmax', (s.vMax.value * 3.6).toFixed(1), 'brake', s.brake && s.brake.value.toFixed(2),
    'accel', s.accel && s.accel.value.toFixed(2), 'km', (s.distance / 1000).toFixed(1));
}
EOF
$JSC /tmp/check.js -- *.gpx
```

UI: `python3 -m http.server 8765 --bind 127.0.0.1` and open `http://localhost:8765/` (service worker works on localhost). The footer shows "versión local (sin desplegar)" when unstamped. When testing in the user's Chrome, clean up afterwards (unregister the service worker, delete caches, remove `localStorage.gpxLang`).

A synthetic sample route (`synthRoute()` in `index.html`, labelled as made-up) loads at start; it is also a sanity check: known 0.28 g accel / 0.42 g braking / ≤ 42° designed leans.

## Deployment notes

- Push to `main` → `pages.yml` deploys. Pages source is "GitHub Actions" (not branch).
- If you add a site file, add it to the `cp` list in `pages.yml` **and** to `ASSETS` in `sw.js`.
- When changing cached assets in a way that matters offline, bump `SHELL` in `sw.js` (`gpx-stats-vN`).
- A private Claude artifact copy of the page also exists (owner's account). Inside artifacts external tiles are blocked by CSP, so the map falls back to SVG; that path must keep working.

## Open items

- **Share target untested on a real device** (Android tablet not at hand). Test: install from Chrome (⋮ → Install app), share a GPX from OsmAnd, check "Ruta moto" appears. If not, adjust `share_target.params.files[0].accept` to the MIME type OsmAnd sends.
- **No real OsmAnd recording analysed yet.** When one arrives: check speed extension name, hdop presence and units (threshold 20 assumes metres), real sampling interval (user should set Trip recording to 1 s).
- More Calimoto comparisons would confirm the ±5 s lean window.
- Phase 2 (OsmAnd fork) not started: locate track analysis in `OsmAnd-shared`, port `analyze.js`, add metrics to the analysis screen/charts. Personal APK only (not Google Play without OsmAnd's permission); upstream PRs need the AI disclaimer from OsmAnd's `AGENTS.md`.
