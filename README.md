# Estadísticas de ruta en moto

Analizador de grabaciones GPX de rutas en moto: inclinación en curva, frenadas y aceleraciones, velocidades, altitud y desnivel, calculados solo con el GPS. Todo se procesa en el navegador; el GPX no sale del dispositivo (las teselas del mapa sí se piden a OpenStreetMap).

## Archivos

- `index.html`: la página (interfaz, gráficas, listas).
- `analyze.js`: el cálculo, sin dependencias ni DOM. Es la parte a portar a OsmAnd.
- `map.js`: mapa Leaflet + OpenStreetMap con la traza coloreada por inclinación. Sin conexión vuelve a una traza en SVG.
- `sw.js`, `manifest.webmanifest`, `icon-*.png`: app instalable, uso sin conexión y destino de «Compartir» en Android.

## Publicar en GitHub Pages

1. Crea un repositorio y sube estos archivos (los `.gpx` quedan fuera por `.gitignore`).
2. En el repositorio: Settings → Pages → Source: «Deploy from a branch», rama `main`, carpeta `/ (root)`.
3. La página queda en `https://<usuario>.github.io/<repositorio>/`.

## Instalar en Android y compartir desde OsmAnd

1. Abre la página en Chrome → menú ⋮ → «Instalar aplicación» (o «Añadir a pantalla de inicio»).
2. En OsmAnd, en la pista grabada, usa «Compartir» y elige «Ruta moto».

## Probar en local

```sh
python3 -m http.server 8000
```

y abre `http://localhost:8000`. El service worker funciona en `localhost` y en HTTPS.

## Parámetros

Los parámetros de filtrado están en `DEFAULTS`, al principio de `analyze.js`, con un comentario cada uno. La ventana de giro (±5 s) se calibró con una ruta de carretera grabada a la vez con Calimoto (33° frente a 32°).
