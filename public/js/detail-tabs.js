/**
 * The detail-view tabs that need extra data:
 *   Sightings Map      GET /api/species/:source/:id/sightings  (Leaflet map, js/map.js)
 *   Related Species    GET /api/species/:source/:id/related
 *   Museum Specimens   GET /api/specimens?name=<scientific name>
 *
 * Each tab loads the first time it is opened, so opening a species costs one
 * request rather than four (and stays well inside iNaturalist's rate limit).
 * Loaded data is cached per species, so returning to a species is instant.
 */

import { getSightings, getRelatedSpecies, getSpecimens } from './api.js';
import { createSightingsMap } from './map.js';
import {
  PLACEHOLDER_IMG,
  escapeHtml,
  safeUrl,
  textOrDash,
  formatNumber,
  sourceLabel,
  speciesHref,
  emptyStateHtml,
} from './ui.js';

/** Tabs handled here, in display order (after Overview and About). */
export const LAZY_TABS = [
  { name: 'sightings', label: 'Sightings Map' },
  { name: 'related', label: 'Related Species' },
  { name: 'specimens', label: 'Museum Specimens' },
];

const LOADERS = {
  sightings: (detail, signal) => getSightings(detail.source, detail.sourceId, { signal }),
  related: (detail, signal) => getRelatedSpecies(detail.source, detail.sourceId, { signal }),
  specimens: (detail, signal) => getSpecimens(detail.scientificName, { signal }),
};

const CACHE_SIZE = 30;
const cache = new Map(); // "inat-48662:sightings" -> response (insertion order = age)

function remember(key, data) {
  cache.delete(key);
  cache.set(key, data);
  if (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value);
}

/* ------------------------------------------------------------------ */
/* Controller for one rendered species                                 */
/* ------------------------------------------------------------------ */

/**
 * Manage the lazy tabs of the species currently on screen.
 * @param {HTMLElement} root   element containing the tab panes (#tab-<name>)
 * @param {object} detail      the species record from /api/species/:source/:id
 * @returns {{ show(name): void, shown(name): void, retry(name): void, dispose(): void }}
 */
export function createLazyTabs(root, detail) {
  const controller = new AbortController(); // aborted when the user leaves this species
  let map = null;
  let disposed = false;

  const pane = (name) => root.querySelector(`#tab-${name}`);

  async function load(name, { force = false } = {}) {
    const el = pane(name);
    if (!el || !LOADERS[name]) return;
    const key = `${detail.id}:${name}`;

    if (!force && cache.has(key)) {
      renderReady(name, cache.get(key));
      return;
    }
    if (name === 'specimens' && !detail.scientificName) {
      renderReady(name, { name: null, totalRecords: 0, specimens: [] });
      return;
    }

    el.dataset.state = 'loading';
    el.setAttribute('aria-busy', 'true');
    el.innerHTML = loadingHtml(name);
    try {
      const data = await LOADERS[name](detail, controller.signal);
      if (disposed) return;
      remember(key, data);
      renderReady(name, data);
    } catch (err) {
      if (disposed || err.name === 'AbortError') return;
      el.dataset.state = 'error';
      el.removeAttribute('aria-busy');
      el.innerHTML = errorHtml(name, err);
    }
  }

  function renderReady(name, data) {
    const el = pane(name);
    el.dataset.state = 'ready';
    el.removeAttribute('aria-busy');
    if (name === 'sightings') renderSightings(el, data);
    else if (name === 'related') el.innerHTML = relatedHtml(data);
    else el.innerHTML = specimensHtml(data, detail);
  }

  function renderSightings(el, data) {
    if (map) map.destroy();
    map = null;
    el.innerHTML = sightingsHtml(data, detail);
    const container = el.querySelector('.sightings-map');
    if (!container) return; // no points: an empty state was rendered instead
    try {
      map = createSightingsMap(container, data);
    } catch (err) {
      container.outerHTML = emptyStateHtml({ icon: '🗺️', title: 'The map could not be shown', text: err.message });
    }
  }

  return {
    /** A tab is being opened: load its data the first time. */
    show(name) {
      const el = pane(name);
      if (el && LOADERS[name] && !el.dataset.state) load(name);
    },
    /** A tab finished opening: a map created while hidden must re-measure itself. */
    shown(name) {
      if (name === 'sightings' && map) map.refresh();
    },
    retry(name) {
      load(name, { force: true });
    },
    dispose() {
      disposed = true;
      controller.abort();
      if (map) map.destroy();
      map = null;
    },
  };
}

/* ------------------------------------------------------------------ */
/* Shared states                                                       */
/* ------------------------------------------------------------------ */

const LOADING_TEXT = {
  sightings: 'Loading sightings…',
  related: 'Loading related species…',
  specimens: 'Loading museum specimens…',
};

function loadingHtml(name) {
  const status = `<p class="visually-hidden" role="status">${LOADING_TEXT[name]}</p>`;
  if (name === 'sightings') {
    return `${status}<div class="sightings-map skeleton-block" aria-hidden="true"></div>`;
  }
  if (name === 'related') {
    const card = `
      <div class="col"><div class="card related-card skeleton-card h-100" aria-hidden="true">
        <div class="related-media skeleton-block"></div>
        <div class="card-body p-2 placeholder-wave"><span class="placeholder col-9"></span><span class="placeholder col-7"></span></div>
      </div></div>`;
    return `${status}<div class="${RELATED_GRID}">${card.repeat(6)}</div>`;
  }
  const card = `
    <div class="col"><div class="card specimen-card skeleton-card h-100" aria-hidden="true">
      <div class="card-body d-flex gap-3">
        <div class="specimen-thumb skeleton-block"></div>
        <div class="flex-grow-1 placeholder-wave">
          <span class="placeholder col-6 mb-2"></span><span class="placeholder col-10"></span>
          <span class="placeholder col-8"></span><span class="placeholder col-9"></span><span class="placeholder col-7"></span>
        </div>
      </div>
    </div></div>`;
  return `${status}<div class="${SPECIMEN_GRID}">${card.repeat(4)}</div>`;
}

const ERROR_TITLES = {
  sightings: 'Sightings could not be loaded',
  related: 'Related species could not be loaded',
  specimens: 'Museum specimens could not be loaded',
};

function errorHtml(name, err) {
  return emptyStateHtml({
    icon: '⚠️',
    title: ERROR_TITLES[name],
    text: err.message || 'Something went wrong. Please try again.',
    extraHtml: `<button type="button" class="btn btn-success" data-action="tab-retry" data-tab="${name}">Try again</button>`,
  });
}

/** Italic scientific name, or a fallback text. */
const sciHtml = (name, fallback = 'this species') => (name ? `<i>${escapeHtml(name)}</i>` : escapeHtml(fallback));

/* ------------------------------------------------------------------ */
/* Sightings Map tab                                                   */
/* ------------------------------------------------------------------ */

function sightingsHtml(data, detail) {
  const notices = ['inat', 'gbif']
    .map((source) => {
      const { status } = data[source];
      if (status === 'error') {
        return `<div class="alert alert-warning py-2 mb-2" role="alert">${escapeHtml(sourceLabel(source))} sightings are unavailable right now.</div>`;
      }
      if (status === 'not_found') {
        return `<p class="small text-body-secondary mb-2">${escapeHtml(sourceLabel(source))} has no matching species, so only the other source's sightings are shown.</p>`;
      }
      return '';
    })
    .join('');

  const shown = data.inat.points.length + data.gbif.points.length;
  if (shown === 0) {
    return `${notices}${emptyStateHtml({
      icon: '🗺️',
      title: 'No mapped sightings',
      text: 'Neither source has sightings with coordinates and photos for this species yet.',
    })}`;
  }

  const counts = ['inat', 'gbif']
    .filter((source) => data[source].status === 'ok')
    .map((source) => {
      const { points, total } = data[source];
      const of = total > points.length ? ` of ${formatNumber(total)}` : '';
      return `<span class="text-nowrap"><span class="badge source-badge badge-${source}">${escapeHtml(sourceLabel(source))}</span> ${formatNumber(points.length)}${of}</span>`;
    })
    .join('<span class="text-body-secondary mx-2">·</span>');

  return `
    ${notices}
    <div class="d-flex flex-wrap align-items-center justify-content-between gap-2 mb-2">
      <p class="tab-intro mb-0">Recent sightings with photos. Click a marker for details; use the legend to show or hide a source.</p>
      <div class="small">${counts}</div>
    </div>
    <div class="sightings-map" role="region" aria-label="Map of sightings of ${escapeHtml(detail.commonName || detail.scientificName || 'this species')}"></div>`;
}

/* ------------------------------------------------------------------ */
/* Related Species tab                                                 */
/* ------------------------------------------------------------------ */

const RELATED_GRID = 'row row-cols-2 row-cols-sm-3 row-cols-lg-4 row-cols-xl-6 g-3';

function relatedHtml(data) {
  if (!data.results || data.results.length === 0) {
    return emptyStateHtml({
      icon: '🌿',
      title: 'No related species found',
      text: data.genus
        ? `No other species in the genus ${data.genus} were found.`
        : 'This species has no genus to look up.',
    });
  }
  const order = data.source === 'inat' ? ', most observed first' : '';
  return `
    <p class="tab-intro">Other species in the genus ${sciHtml(data.genus, 'of this species')}, from ${escapeHtml(sourceLabel(data.source))}${order}.</p>
    <div class="${RELATED_GRID}">${data.results.map(relatedCardHtml).join('')}</div>`;
}

/** Thumbnail card linking to the species' own detail view. */
function relatedCardHtml(item) {
  const name = item.commonName || item.scientificName || 'Unknown species';
  const photoUrl = safeUrl(item.photoUrl);
  const photo = photoUrl
    ? `<img src="${escapeHtml(photoUrl)}" alt="${escapeHtml(name)}" loading="lazy" decoding="async" data-fallback="${PLACEHOLDER_IMG}">`
    : `<img src="${PLACEHOLDER_IMG}" alt="No photo available for ${escapeHtml(name)}">`;
  const credit = photoUrl && item.photoCredit
    ? `<div class="photo-credit" title="${escapeHtml(item.photoCredit)}">${escapeHtml(item.photoCredit)}</div>`
    : '';
  const title = item.commonName ? escapeHtml(item.commonName) : sciHtml(item.scientificName, 'Unknown species');
  return `
    <div class="col">
      <a class="card related-card h-100" href="${speciesHref(item)}">
        <div class="species-card-media related-media">${photo}${credit}</div>
        <div class="card-body p-2">
          <div class="related-name">${title}</div>
          ${item.commonName && item.scientificName ? `<div class="related-sci">${sciHtml(item.scientificName)}</div>` : ''}
        </div>
      </a>
    </div>`;
}

/* ------------------------------------------------------------------ */
/* Museum Specimens tab                                                */
/* ------------------------------------------------------------------ */

const SPECIMEN_GRID = 'row row-cols-1 row-cols-md-2 g-3';

function specimensHtml(data, detail) {
  const name = data.name || detail.scientificName;
  if (!data.specimens || data.specimens.length === 0) {
    return emptyStateHtml({
      icon: '🏛️',
      title: 'No museum specimens found',
      text: name
        ? `The Smithsonian National Museum of Natural History has no specimen records for ${name}.`
        : 'This species has no scientific name to look up.',
    });
  }
  const count = data.specimens.length;
  const more = data.totalRecords > count
    ? ` Smithsonian Open Access has ${formatNumber(data.totalRecords)} records that mention this name.`
    : '';
  return `
    <p class="tab-intro">${count} specimen ${count === 1 ? 'record' : 'records'} from the Smithsonian National Museum of Natural History for ${sciHtml(name)}.${more}</p>
    <div class="${SPECIMEN_GRID}">${data.specimens.map(specimenCardHtml).join('')}</div>`;
}

function specimenCardHtml(specimen) {
  const thumb = safeUrl(specimen.thumbnailUrl);
  const media = thumb
    ? `<figure class="specimen-media">
         <img src="${escapeHtml(thumb)}" alt="Specimen: ${escapeHtml(specimen.title)}" loading="lazy" decoding="async" data-fallback="${PLACEHOLDER_IMG}">
         ${specimen.imageCredit ? `<figcaption class="photo-credit-line">${escapeHtml(specimen.imageCredit)}</figcaption>` : ''}
       </figure>`
    : '<div class="specimen-thumb specimen-no-image" title="No image for this record"><span aria-hidden="true">🏛️</span><span class="visually-hidden">No image</span></div>';
  const identifier = specimen.identifier;
  const link = safeUrl(specimen.recordUrl);

  return `
    <div class="col">
      <article class="card specimen-card h-100">
        <div class="card-body d-flex gap-3">
          ${media}
          <div class="flex-grow-1 min-w-0">
            <h3 class="h6 specimen-title">${escapeHtml(specimen.title)}</h3>
            <dl class="specimen-facts">
              <dt>Collected</dt><dd>${textOrDash(specimen.date)}</dd>
              <dt>Collector</dt><dd>${textOrDash(specimen.collector)}</dd>
              <dt>Place</dt><dd>${textOrDash(specimen.place)}</dd>
              <dt>Department</dt><dd>${textOrDash(specimen.department)}</dd>
              <dt>Preparation</dt><dd>${textOrDash(specimen.preparation)}</dd>
              <dt>${identifier ? escapeHtml(identifier.label) : 'Identifier'}</dt><dd>${identifier ? escapeHtml(identifier.value) : '—'}</dd>
            </dl>
            ${link
              ? `<a class="small" href="${escapeHtml(link)}" target="_blank" rel="noopener noreferrer">View full record <span aria-hidden="true">↗</span><span class="visually-hidden"> (opens in a new tab)</span></a>`
              : ''}
          </div>
        </div>
      </article>
    </div>`;
}
