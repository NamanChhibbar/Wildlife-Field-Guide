/**
 * Sightings map for the detail view (Leaflet + OpenStreetMap tiles).
 *
 *   - one marker per sighting, in the source's colour (same colours as the
 *     iNaturalist / GBIF badges); approximate (obscured) locations are hollow
 *     with a dashed outline and say so in their popup
 *   - clicking (or pressing Enter on) a marker opens a popup with the photo and
 *     its credit, date, place, observer or dataset, and a link to the record
 *   - a legend that also turns each source on and off
 *   - the view zooms to fit every marker
 *
 * Leaflet is loaded from the CDN as a global (window.L) before the app modules.
 */

import { escapeHtml, safeUrl, sourceLabel, formatNumber, PLACEHOLDER_IMG } from './ui.js';

const SOURCES = ['inat', 'gbif'];
const TILE_URL = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const TILE_ATTRIBUTION = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';
const FIT_OPTIONS = { padding: [28, 28], maxZoom: 9 }; // don't zoom to street level for one sighting

const dateFormat = new Intl.DateTimeFormat('en-US', { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' });

/** "2024-06-12" -> "Jun 12, 2024"; partial dates ("2019-05", "2019") are shown as they are. */
function formatDate(value) {
  if (!value) return null;
  return /^\d{4}-\d{2}-\d{2}$/.test(value) ? dateFormat.format(new Date(`${value}T00:00:00Z`)) : value;
}

/** Marker icon: a coloured dot (hollow and dashed when the location is approximate). */
function markerIcon(L, point) {
  return L.divIcon({
    className: `sighting-marker sighting-${point.source}${point.approximate ? ' sighting-approx' : ''}`,
    iconSize: [14, 14],
    iconAnchor: [7, 7],
    popupAnchor: [0, -8],
  });
}

/** Short label used as the marker's tooltip and accessible name. */
function markerTitle(point) {
  const parts = [`${sourceLabel(point.source)} sighting`, formatDate(point.date), point.place];
  return parts.filter(Boolean).join(' · ') + (point.approximate ? ' (approximate location)' : '');
}

/** Popup: photo + credit, date, place, observer / dataset, approximate warning, link. */
function popupHtml(point) {
  const photoUrl = safeUrl(point.photoUrl);
  const photo = photoUrl
    ? `<figure class="sighting-figure">
         <img src="${escapeHtml(photoUrl)}" alt="Photo of this sighting" data-fallback="${PLACEHOLDER_IMG}">
         ${point.photoCredit ? `<figcaption class="photo-credit-line">${escapeHtml(point.photoCredit)}</figcaption>` : ''}
       </figure>`
    : '';
  const rows = [
    ['Date', formatDate(point.date)],
    ['Place', point.place],
    ['Observer', point.observer],
    ['Dataset', point.dataset],
  ]
    .filter(([, value]) => value)
    .map(([label, value]) => `<dt>${label}</dt><dd>${escapeHtml(value)}</dd>`)
    .join('');
  const meters = point.accuracyMeters;
  const accuracy = !meters
    ? ''
    : meters >= 1000
      ? ` (accurate to about ${formatNumber(Math.round(meters / 1000))} km)`
      : ` (accurate to about ${formatNumber(Math.round(meters))} m)`;
  const approx = point.approximate
    ? `<p class="sighting-approx-note"><span aria-hidden="true">⚠️</span> Approximate location: the exact coordinates are obscured${escapeHtml(accuracy)}.</p>`
    : '';
  const url = safeUrl(point.url);
  const link = url
    ? `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">View on ${escapeHtml(sourceLabel(point.source))} <span aria-hidden="true">↗</span><span class="visually-hidden"> (opens in a new tab)</span></a>`
    : '';

  return `
    <div class="sighting-popup">
      ${photo}
      <span class="badge source-badge badge-${escapeHtml(point.source)}">${escapeHtml(sourceLabel(point.source))}</span>
      ${rows ? `<dl class="sighting-facts">${rows}</dl>` : ''}
      ${approx}
      ${link}
    </div>`;
}

/** Legend with one checkbox per source (turns its markers on and off). */
function legendHtml(sightings) {
  const rows = SOURCES.map((source) => {
    const { status, points } = sightings[source];
    const available = status === 'ok' && points.length > 0;
    const note = status === 'error' ? 'unavailable' : status === 'not_found' ? 'no match' : formatNumber(points.length);
    return `
      <label class="map-legend-row ${available ? '' : 'is-empty'}">
        <input type="checkbox" class="form-check-input" data-source="${source}" ${available ? 'checked' : 'disabled'}>
        <span class="sighting-marker sighting-${source}" aria-hidden="true"></span>
        ${escapeHtml(sourceLabel(source))} <span class="map-legend-count">(${note})</span>
      </label>`;
  }).join('');
  const anyApprox = SOURCES.some((s) => sightings[s].points.some((p) => p.approximate));
  return `
    <div class="map-legend-title">Sightings</div>
    ${rows}
    ${anyApprox ? '<div class="map-legend-row map-legend-approx"><span class="sighting-marker sighting-approx" aria-hidden="true"></span> Approximate location</div>' : ''}`;
}

/**
 * Draw the map in `container`.
 * @param {HTMLElement} container  must be in the DOM (it may be hidden; call refresh() once shown)
 * @param {{ inat: {status, points}, gbif: {status, points} }} sightings  from /api/species/:source/:id/sightings
 * @returns {{ refresh(): void, destroy(): void }}
 */
export function createSightingsMap(container, sightings) {
  const L = window.L;
  if (!L) throw new Error('The map library could not be loaded.');

  const map = L.map(container, { worldCopyJump: true, minZoom: 1, scrollWheelZoom: false });
  L.tileLayer(TILE_URL, { maxZoom: 19, attribution: TILE_ATTRIBUTION }).addTo(map);

  // Scroll-wheel zoom only after the user clicks or focuses the map, so scrolling the page doesn't zoom it.
  const enableWheel = () => map.scrollWheelZoom.enable();
  map.once('click focus', enableWheel);

  const layers = {};
  const latLngs = [];
  let openMarker = null; // marker whose popup is open (focus returns to it on Escape)
  for (const source of SOURCES) {
    layers[source] = L.layerGroup().addTo(map);
    for (const point of sightings[source].points) {
      const marker = L.marker([point.lat, point.lng], {
        icon: markerIcon(L, point),
        title: markerTitle(point),
        keyboard: true, // markers can be reached with Tab and opened with Enter
        riseOnHover: true,
      })
        .bindPopup(() => popupHtml(point), { maxWidth: 260, minWidth: 200 })
        .on('popupopen', () => { openMarker = marker; })
        .on('popupclose', () => { if (openMarker === marker) openMarker = null; })
        .addTo(layers[source]);
      latLngs.push([point.lat, point.lng]);
    }
  }

  // Leaflet closes popups on Escape only when the map itself has focus; also do it
  // when focus is on a marker or inside the popup, and put focus back on the marker.
  container.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !openMarker) return;
    const marker = openMarker;
    map.closePopup();
    const icon = marker.getElement();
    if (icon) icon.focus();
  });

  // Legend + source toggles.
  const legend = L.control({ position: 'topright' });
  legend.onAdd = () => {
    const div = L.DomUtil.create('div', 'map-legend');
    div.innerHTML = legendHtml(sightings);
    L.DomEvent.disableClickPropagation(div);
    L.DomEvent.disableScrollPropagation(div);
    div.addEventListener('change', (event) => {
      const source = event.target.dataset.source;
      if (!layers[source]) return;
      if (event.target.checked) layers[source].addTo(map);
      else map.removeLayer(layers[source]);
    });
    return div;
  };
  legend.addTo(map);

  // Fit all markers. A map in a hidden tab has no size yet, so fitting waits for refresh().
  const bounds = latLngs.length ? L.latLngBounds(latLngs) : null;
  let fitted = false;
  function fitIfVisible() {
    if (fitted || container.clientWidth === 0) return;
    if (bounds) map.fitBounds(bounds, FIT_OPTIONS);
    else map.setView([20, 0], 2);
    fitted = true;
  }
  fitIfVisible();

  return {
    /** Call when the map's tab becomes visible: Leaflet must re-measure its container. */
    refresh() {
      map.invalidateSize();
      fitIfVisible();
    },
    destroy() {
      map.remove();
    },
  };
}
