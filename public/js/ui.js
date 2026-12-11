/**
 * Small, shared UI helpers: HTML escaping, formatting, species cards, skeleton
 * placeholders, empty states, and debounce. Used by the search view now and by
 * the Life List and Related Species views later, so every card looks the same.
 *
 * Every value that comes from an API is passed through escapeHtml() before it
 * is put into innerHTML, so text from external sources can never inject markup.
 */

export const PLACEHOLDER_IMG = '/img/placeholder.svg';
export const EMPTY = '—';

const SOURCE_LABELS = { inat: 'iNaturalist', gbif: 'GBIF' };

/* ------------------------------------------------------------------ */
/* Formatting                                                          */
/* ------------------------------------------------------------------ */

/** Escape text for safe use inside HTML content and attribute values. */
export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Escaped text, or "—" when the value is missing. */
export function textOrDash(value) {
  return value === null || value === undefined || value === '' ? EMPTY : escapeHtml(value);
}

/** 574431 -> "574,431"; missing -> "—". */
export function formatNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value.toLocaleString('en-US') : EMPTY;
}

/** "species" -> "Species". */
export function capitalize(value) {
  if (!value) return value;
  return String(value).charAt(0).toUpperCase() + String(value).slice(1);
}

export function sourceLabel(source) {
  return SOURCE_LABELS[source] || source;
}

/** Coloured badge naming the data source (same colours as the map markers). */
export function sourceBadgeHtml(source, extraClass = '') {
  return `<span class="badge source-badge badge-${escapeHtml(source)} ${extraClass}">${escapeHtml(sourceLabel(source))}</span>`;
}

/**
 * Conservation status with its authority, e.g. "[NT] Near Threatened" + "NatureServe G4".
 * The authority is always shown (the assignment requires it); CSS puts it on its
 * own line on cards. Returns "—" when there is no status.
 */
export function statusHtml(status) {
  if (!status) return EMPTY;
  const code = status.code ? `<span class="status-pill status-${escapeHtml(status.code)}">${escapeHtml(status.code)}</span> ` : '';
  const authorityText = [status.authority, status.authorityCode].filter(Boolean).join(' ');
  const authority = authorityText ? ` <span class="status-authority">${escapeHtml(authorityText)}</span>` : '';
  return `${code}<span class="status-label">${escapeHtml(status.label)}</span>${authority}`;
}

/* ------------------------------------------------------------------ */
/* Species cards                                                       */
/* ------------------------------------------------------------------ */

/** Hash URL of a species' detail view. */
export function speciesHref(item) {
  return `#/species/${encodeURIComponent(item.source)}/${encodeURIComponent(item.sourceId)}`;
}

/**
 * One species card in the common format. Every card shows the same fields, so
 * an iNaturalist card and a GBIF card can be compared side by side; values a
 * source does not provide are shown as "—".
 */
export function speciesCardHtml(item) {
  const name = item.commonName || item.scientificName || 'Unknown species';
  const photo = item.photoUrl
    ? `<img src="${escapeHtml(item.photoUrl)}" alt="${escapeHtml(name)}" loading="lazy" decoding="async" data-fallback="${PLACEHOLDER_IMG}">`
    : `<img src="${PLACEHOLDER_IMG}" alt="No photo available for ${escapeHtml(name)}">`;
  const credit = item.photoUrl && item.photoCredit
    ? `<div class="photo-credit" title="${escapeHtml(item.photoCredit)}">${escapeHtml(item.photoCredit)}</div>`
    : '';

  return `
    <div class="col">
      <a class="card species-card h-100" href="${speciesHref(item)}">
        <div class="species-card-media">
          ${photo}
          ${sourceBadgeHtml(item.source, 'species-card-badge')}
          ${credit}
        </div>
        <div class="card-body">
          <h2 class="species-card-title ${item.commonName ? '' : 'text-body-secondary'}">${textOrDash(item.commonName)}</h2>
          <p class="species-card-sci">${item.scientificName ? `<i>${escapeHtml(item.scientificName)}</i>` : EMPTY}</p>
          <dl class="species-facts">
            <dt>Rank</dt><dd>${textOrDash(capitalize(item.rank))}</dd>
            <dt>Group</dt><dd>${textOrDash(item.group)}</dd>
            <dt>Status</dt><dd>${statusHtml(item.status)}</dd>
            <dt>Sightings</dt><dd>${formatNumber(item.sightings)}</dd>
            <dt>Family</dt><dd>${textOrDash(item.family)}</dd>
          </dl>
        </div>
      </a>
    </div>`;
}

/** Grey, animated stand-ins for cards while results load (same layout as a real card). */
export function skeletonCardsHtml(count = 8) {
  const card = `
    <div class="col">
      <div class="card species-card skeleton-card h-100" aria-hidden="true">
        <div class="species-card-media skeleton-block"></div>
        <div class="card-body placeholder-wave">
          <span class="placeholder col-8 placeholder-lg mb-2"></span>
          <span class="placeholder col-6 mb-3"></span>
          <span class="placeholder col-10"></span>
          <span class="placeholder col-7"></span>
          <span class="placeholder col-9"></span>
          <span class="placeholder col-5"></span>
        </div>
      </div>
    </div>`;
  return card.repeat(count);
}

/** Centered empty/info state with an icon, a title, and optional extra HTML. */
export function emptyStateHtml({ icon = '🔍', title, text = '', extraHtml = '' }) {
  return `
    <div class="empty-state text-center">
      <div class="empty-state-icon" aria-hidden="true">${icon}</div>
      <h2 class="h5 mb-1">${escapeHtml(title)}</h2>
      ${text ? `<p class="text-body-secondary mb-3">${escapeHtml(text)}</p>` : ''}
      ${extraHtml}
    </div>`;
}

/* ------------------------------------------------------------------ */
/* Behaviour helpers                                                   */
/* ------------------------------------------------------------------ */

/**
 * Replace any <img data-fallback="..."> that fails to load with its fallback
 * image. Image error events do not bubble, so one capturing listener on the
 * document covers every image the app renders.
 */
export function installImageFallback() {
  document.addEventListener(
    'error',
    (event) => {
      const img = event.target;
      if (!(img instanceof HTMLImageElement) || !img.dataset.fallback) return;
      const fallback = img.dataset.fallback;
      delete img.dataset.fallback; // only once, to avoid an error loop
      img.src = fallback;
      img.closest('.species-card-media')?.querySelector('.photo-credit')?.remove();
    },
    true
  );
}

/**
 * Debounce: run `fn` only after `waitMs` has passed without another call.
 * The returned function has .cancel() to drop a pending call.
 */
export function debounce(fn, waitMs) {
  let timer = null;
  const debounced = (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      fn(...args);
    }, waitMs);
  };
  debounced.cancel = () => {
    clearTimeout(timer);
    timer = null;
  };
  return debounced;
}
