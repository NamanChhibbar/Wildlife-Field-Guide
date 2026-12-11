/**
 * Species detail view (#/species/<inat|gbif>/<id>).
 *
 * Shows the combined iNaturalist + GBIF record from GET /api/species/:source/:id
 * in five tabs, with "← Back to Results" and the Add to / Remove from Life
 * List button:
 *   Overview           photo + credit, names, rank, group, status, classification,
 *                      sightings from each source, links, Life List button
 *   About              plain-text summary and "Also known as" names grouped by language
 *   Sightings Map,     loaded when first opened (js/detail-tabs.js)
 *   Related Species,
 *   Museum Specimens
 *
 * Loaded records are kept in a small cache, so Back/Forward between species
 * shows them instantly.
 */

import { getSpecies } from './api.js';
import * as lifeList from './lifelist.js';
import { getSearchHash } from './search.js';
import { LAZY_TABS, createLazyTabs } from './detail-tabs.js';
import {
  PLACEHOLDER_IMG,
  EMPTY,
  escapeHtml,
  safeUrl,
  textOrDash,
  formatNumber,
  capitalize,
  sourceLabel,
  sourceBadgeHtml,
  statusHtml,
  emptyStateHtml,
  showToast,
  requestSignIn,
} from './ui.js';

const CACHE_SIZE = 20;
const AKA_VISIBLE_LANGUAGES = 12; // languages shown before "Show all"
const SOURCES = ['inat', 'gbif'];

const state = {
  route: null, // { source, id } being shown
  detail: null, // the loaded record
  photoIndex: 0, // photo shown in the Overview tab
  requestId: 0, // stale responses are ignored
  controller: null, // AbortController of the in-flight request
  busyId: null, // Life List id with an add/remove in flight
  tabs: null, // lazy-tab controller (sightings, related, specimens) of the species on screen
  origin: 'search', // view the user came from ('search' or 'lifelist'), for the back button
};
const cache = new Map(); // "inat-48662" -> detail record (insertion order = age)

let els = {};

/* ------------------------------------------------------------------ */
/* Public API (used by the router in app.js)                           */
/* ------------------------------------------------------------------ */

export function initDetailView() {
  els = { content: document.getElementById('detailContent') };
  els.content.addEventListener('click', onClick);
  // Bootstrap tab events bubble: load a lazy tab when it opens, resize the map once it is visible.
  els.content.addEventListener('show.bs.tab', (event) => state.tabs && state.tabs.show(event.target.dataset.tab));
  els.content.addEventListener('shown.bs.tab', (event) => state.tabs && state.tabs.shown(event.target.dataset.tab));
  // Keep the button in step with the list (other tab, sign-in/out, …).
  lifeList.onChange(renderLifeListControl);
}

/**
 * Show a species: from the cache if it was loaded recently, else fetched.
 * `from` is the view the user came from; moving between species (Related
 * Species) keeps the original one, so "Back" still returns there.
 */
export function showDetailView({ source, id }, { from = null } = {}) {
  if (from !== 'detail') state.origin = from === 'lifelist' ? 'lifelist' : 'search';
  load(source, id);
}

/** Called by the router when navigating away: cancel in-flight requests and remove the map. */
export function leaveDetailView() {
  state.requestId += 1;
  if (state.controller) state.controller.abort();
  state.controller = null;
  disposeTabs();
}

function disposeTabs() {
  if (state.tabs) state.tabs.dispose();
  state.tabs = null;
}

/* ------------------------------------------------------------------ */
/* Loading                                                             */
/* ------------------------------------------------------------------ */

async function load(source, id, { force = false } = {}) {
  if (state.controller) state.controller.abort();
  const requestId = ++state.requestId;
  const key = `${source}-${id}`;
  state.route = { source, id };

  if (!force && cache.has(key)) {
    render(cache.get(key));
    return;
  }

  state.detail = null;
  renderLoading();
  const controller = new AbortController();
  state.controller = controller;
  try {
    const detail = await getSpecies(source, id, { signal: controller.signal });
    if (requestId !== state.requestId) return;
    remember(key, detail);
    render(detail);
  } catch (err) {
    if (err.name === 'AbortError' || requestId !== state.requestId) return;
    renderError(err);
  } finally {
    if (state.controller === controller) state.controller = null;
  }
}

function remember(key, detail) {
  cache.delete(key);
  cache.set(key, detail);
  if (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value);
}

/* ------------------------------------------------------------------ */
/* Events                                                              */
/* ------------------------------------------------------------------ */

function onClick(event) {
  const target = event.target.closest('[data-action], [data-photo-index]');
  if (!target || !els.content.contains(target) || target.getAttribute('aria-disabled') === 'true') return;

  if (target.dataset.photoIndex !== undefined) {
    selectPhoto(Number(target.dataset.photoIndex));
    return;
  }
  switch (target.dataset.action) {
    case 'lifelist-add':
      addToLifeList();
      break;
    case 'lifelist-remove':
      removeFromLifeList(target.dataset.id);
      break;
    case 'signin':
      requestSignIn();
      break;
    case 'aka-toggle':
      toggleAllLanguages(target);
      break;
    case 'retry':
      if (state.route) load(state.route.source, state.route.id, { force: true });
      break;
    case 'tab-retry':
      if (state.tabs) state.tabs.retry(target.dataset.tab);
      break;
    default:
  }
}

async function addToLifeList() {
  const detail = state.detail;
  if (!detail) return;
  state.busyId = detail.id;
  renderLifeListControl();
  try {
    await lifeList.add(detail);
    showToast(`${displayName(detail)} was added to your Life List.`);
  } catch (err) {
    showToast(err.message, { variant: 'danger' });
  } finally {
    state.busyId = null;
    renderLifeListControl();
  }
}

async function removeFromLifeList(id) {
  const detail = state.detail;
  if (!detail || !id) return;
  state.busyId = id;
  renderLifeListControl();
  try {
    await lifeList.remove(id);
    showToast(`${displayName(detail)} was removed from your Life List.`, { variant: 'secondary' });
  } catch (err) {
    showToast(err.message, { variant: 'danger' });
  } finally {
    state.busyId = null;
    renderLifeListControl();
  }
}

function selectPhoto(index) {
  if (!state.detail || !state.detail.photos[index]) return;
  state.photoIndex = index;
  const figure = els.content.querySelector('#detailFigure');
  if (figure) figure.innerHTML = figureHtml(state.detail, index);
  els.content.querySelectorAll('[data-photo-index]').forEach((thumb) => {
    thumb.setAttribute('aria-pressed', String(Number(thumb.dataset.photoIndex) === index));
  });
}

function toggleAllLanguages(button) {
  const expand = button.getAttribute('aria-expanded') !== 'true';
  els.content.querySelectorAll('.aka-item.aka-extra').forEach((item) => item.classList.toggle('d-none', !expand));
  button.setAttribute('aria-expanded', String(expand));
  button.textContent = expand ? 'Show fewer languages' : button.dataset.showAllLabel;
}

/* ------------------------------------------------------------------ */
/* Rendering: page states                                              */
/* ------------------------------------------------------------------ */

function render(detail) {
  disposeTabs();
  state.detail = detail;
  state.photoIndex = 0;
  document.title = `${displayName(detail)} · Wildlife Field Guide`;

  els.content.innerHTML = `
    ${backLinkHtml()}
    ${headerHtml(detail)}
    ${otherSourceNoticeHtml(detail)}
    <ul class="nav nav-tabs detail-tabs" role="tablist">
      ${tabButtonHtml('overview', 'Overview', true)}
      ${tabButtonHtml('about', 'About')}
      ${LAZY_TABS.map((tab) => tabButtonHtml(tab.name, tab.label)).join('')}
    </ul>
    <div class="tab-content detail-tab-content">
      ${tabPaneHtml('overview', overviewHtml(detail), true)}
      ${tabPaneHtml('about', aboutHtml(detail))}
      ${LAZY_TABS.map((tab) => tabPaneHtml(tab.name, '')).join('')}
    </div>`;

  state.tabs = createLazyTabs(els.content, detail);
  renderLifeListControl();
  // Move focus to the species name so keyboard and screen-reader users start there.
  els.content.querySelector('.detail-title')?.focus({ preventScroll: true });
}

function renderLoading() {
  disposeTabs();
  document.title = 'Loading species… · Wildlife Field Guide';
  els.content.innerHTML = `
    ${backLinkHtml()}
    <p class="visually-hidden" role="status">Loading species details…</p>
    <div class="detail-skeleton" aria-hidden="true">
      <div class="placeholder-wave mb-4">
        <span class="placeholder skeleton-title"></span>
        <span class="placeholder col-6 col-md-3"></span>
      </div>
      <div class="detail-tab-content detail-tab-content-skeleton">
        <div class="row g-4">
          <div class="col-lg-6"><div class="detail-photo skeleton-block"></div></div>
          <div class="col-lg-6 placeholder-wave">
            <span class="placeholder skeleton-button mb-4"></span>
            <span class="placeholder col-10"></span>
            <span class="placeholder col-7"></span>
            <span class="placeholder col-9"></span>
            <span class="placeholder col-11"></span>
            <span class="placeholder col-6"></span>
            <span class="placeholder col-8"></span>
          </div>
        </div>
      </div>
    </div>`;
}

function renderError(err) {
  disposeTabs();
  const notFound = err.status === 404 || err.status === 400;
  document.title = `${notFound ? 'Species not found' : 'Error'} · Wildlife Field Guide`;
  els.content.innerHTML = `
    ${backLinkHtml()}
    ${emptyStateHtml({
      icon: notFound ? '🔎' : '⚠️',
      title: notFound ? 'Species not found' : 'Could not load this species',
      text: err.message || 'Something went wrong. Please try again.',
      extraHtml: notFound
        ? '<a class="btn btn-success" href="#/search">Go to Search</a>'
        : '<button type="button" class="btn btn-success" data-action="retry">Try again</button>',
    })}`;
}

/* ------------------------------------------------------------------ */
/* Rendering: pieces                                                   */
/* ------------------------------------------------------------------ */

/**
 * "← Back to Results" returns to the search on screen (same query, page,
 * filters) without searching again; from the Life List it says "Back to Life List".
 */
function backLinkHtml() {
  if (state.origin === 'lifelist') {
    return '<a class="btn btn-sm btn-outline-secondary back-link" href="#/lifelist"><span aria-hidden="true">←</span> Back to Life List</a>';
  }
  const hash = getSearchHash();
  const label = hash === '#/search' ? 'Back to Search' : 'Back to Results';
  return `<a class="btn btn-sm btn-outline-secondary back-link" href="${escapeHtml(hash)}"><span aria-hidden="true">←</span> ${label}</a>`;
}

function headerHtml(detail) {
  const sources = SOURCES.filter((s) => detail.records[s].status === 'ok');
  return `
    <header class="detail-header">
      <h1 class="detail-title" tabindex="-1">${
        detail.commonName ? escapeHtml(detail.commonName) : `<i>${escapeHtml(detail.scientificName || 'Unknown species')}</i>`
      }</h1>
      <p class="detail-sci">${scientificNameHtml(detail)}</p>
      <div class="d-flex flex-wrap align-items-center gap-2">
        <span class="small text-body-secondary">Data from</span>
        ${sources.map((s) => sourceBadgeHtml(s)).join(' ')}
        ${detail.extinct ? '<span class="badge text-bg-dark">Extinct</span>' : ''}
      </div>
    </header>`;
}

/** Italic binomial followed by the (non-italic) authorship, e.g. "Danaus plexippus (Linnaeus, 1758)". */
function scientificNameHtml(detail) {
  if (!detail.scientificName) return EMPTY;
  const authorship = detail.authorship ? ` <span class="authorship">${escapeHtml(detail.authorship)}</span>` : '';
  return `<i>${escapeHtml(detail.scientificName)}</i>${authorship}`;
}

/** Warning when the other source failed (not when it simply has no match). */
function otherSourceNoticeHtml(detail) {
  const failed = SOURCES.filter((s) => detail.records[s].status === 'error');
  if (failed.length === 0) return '';
  const name = sourceLabel(failed[0]);
  return `
    <div class="alert alert-warning d-flex align-items-center gap-2 py-2 mt-3 mb-0" role="alert">
      <span aria-hidden="true">⚠️</span>
      <span>${escapeHtml(name)} is unavailable right now, so some details from ${escapeHtml(name)} are missing.</span>
    </div>`;
}

function tabButtonHtml(name, label, active = false) {
  return `
    <li class="nav-item" role="presentation">
      <button class="nav-link ${active ? 'active' : ''}" id="tab-${name}-btn" type="button" role="tab"
              data-bs-toggle="tab" data-bs-target="#tab-${name}" aria-controls="tab-${name}"
              aria-selected="${active}" data-tab="${name}">${label}</button>
    </li>`;
}

function tabPaneHtml(name, html, active = false) {
  return `
    <div class="tab-pane fade ${active ? 'show active' : ''}" id="tab-${name}" role="tabpanel"
         aria-labelledby="tab-${name}-btn" tabindex="0">${html}</div>`;
}

/* ---------- Overview tab ---------- */

function overviewHtml(detail) {
  return `
    <div class="row g-4">
      <div class="col-lg-6">
        <figure id="detailFigure" class="detail-figure">${figureHtml(detail, 0)}</figure>
        ${thumbnailsHtml(detail)}
      </div>
      <div class="col-lg-6">
        <div id="lifeListControl" class="lifelist-control"></div>
        <dl class="detail-facts">
          <dt>Common name</dt><dd>${textOrDash(detail.commonName)}</dd>
          <dt>Scientific name</dt><dd>${scientificNameHtml(detail)}</dd>
          <dt>Rank</dt><dd>${textOrDash(capitalize(detail.rank))}</dd>
          <dt>Group</dt><dd>${textOrDash(detail.group)}</dd>
          <dt>Conservation status</dt><dd>${statusHtml(detail.status)}</dd>
          <dt>Classification</dt><dd>${classificationHtml(detail.classification)}</dd>
          <dt>Sightings</dt><dd>${sightingsHtml(detail)}</dd>
          <dt>Source pages</dt><dd>${sourceLinksHtml(detail)}</dd>
        </dl>
      </div>
    </div>`;
}

/** Large photo with its credit line (required by the photo licences), or a placeholder. */
function figureHtml(detail, index) {
  const photo = detail.photos[index];
  const name = displayName(detail);
  const src = photo && safeUrl(photo.largeUrl || photo.url);
  if (!src) {
    return `
      <div class="detail-photo"><img src="${PLACEHOLDER_IMG}" alt="No photo available for ${escapeHtml(name)}"></div>
      <figcaption class="text-body-secondary small mt-2">No photo is available for this species.</figcaption>`;
  }
  return `
    <div class="detail-photo">
      <img src="${escapeHtml(src)}" alt="${escapeHtml(name)}${detail.photos.length > 1 ? `, photo ${index + 1} of ${detail.photos.length}` : ''}"
           decoding="async" data-fallback="${PLACEHOLDER_IMG}">
    </div>
    <figcaption class="photo-credit-line">
      <span class="detail-credit">${escapeHtml(photo.credit || 'Photo credit not provided')}</span>
      <span class="text-nowrap">· via ${escapeHtml(sourceLabel(photo.source))}</span>
    </figcaption>`;
}

function thumbnailsHtml(detail) {
  if (detail.photos.length < 2) return '';
  const thumbs = detail.photos
    .map((photo, i) => {
      const src = safeUrl(photo.thumbUrl || photo.url);
      if (!src) return '';
      return `
        <button type="button" class="photo-thumb" data-photo-index="${i}" aria-pressed="${i === 0}"
                aria-label="Show photo ${i + 1} of ${detail.photos.length}">
          <img src="${escapeHtml(src)}" alt="" loading="lazy" decoding="async" data-fallback="${PLACEHOLDER_IMG}">
        </button>`;
    })
    .join('');
  return `<div class="photo-thumbs" role="group" aria-label="More photos">${thumbs}</div>`;
}

/** Animalia › Arthropoda › Insecta › Lepidoptera › Nymphalidae › Danaus */
function classificationHtml(classification) {
  if (!classification || classification.length === 0) return EMPTY;
  const items = classification
    .map(({ rank, name }) => {
      const text = rank === 'genus' ? `<i>${escapeHtml(name)}</i>` : escapeHtml(name);
      return `<li title="${escapeHtml(capitalize(rank))}"><span class="visually-hidden">${escapeHtml(capitalize(rank))}: </span>${text}</li>`;
    })
    .join('');
  return `<ol class="classification">${items}</ol>`;
}

/** Sighting count from each source; explains a missing one. */
function sightingsHtml(detail) {
  const rows = SOURCES.map((source) => {
    const record = detail.records[source];
    let value;
    if (record.status === 'ok' || detail.sightings[source] !== null) value = formatNumber(detail.sightings[source]);
    else value = `${EMPTY} <span class="small text-body-secondary">${record.status === 'error' ? 'unavailable' : 'no matching species'}</span>`;
    return `<li>${sourceBadgeHtml(source)} <span class="ms-1">${value}</span></li>`;
  });
  return `<ul class="list-unstyled sightings-list mb-0">${rows.join('')}</ul>`;
}

function sourceLinksHtml(detail) {
  const links = SOURCES.map((source) => {
    const url = safeUrl(detail.links[source]);
    if (!url) {
      const why = detail.records[source].status === 'error' ? 'unavailable' : 'no matching species';
      return `<span class="small text-body-secondary">${escapeHtml(sourceLabel(source))}: ${why}</span>`;
    }
    return `
      <a class="btn btn-sm btn-outline-success" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">
        View on ${escapeHtml(sourceLabel(source))} <span aria-hidden="true">↗</span><span class="visually-hidden"> (opens in a new tab)</span>
      </a>`;
  });
  return `<div class="d-flex flex-wrap align-items-center gap-2">${links.join('')}</div>`;
}

/* ---------- Life List button ---------- */

/** The saved id for this species, checking the cross-referenced record too (same species, other source). */
function savedIdFor(detail) {
  const candidates = [detail.id, ...SOURCES.map((s) => (detail.records[s].id ? `${s}-${detail.records[s].id}` : null))];
  return candidates.find((id) => id && lifeList.has(id)) || null;
}

function renderLifeListControl() {
  const container = els.content && els.content.querySelector('#lifeListControl');
  if (!container || !state.detail) return;
  const hadFocus = container.contains(document.activeElement);
  container.innerHTML = lifeListControlHtml(state.detail);
  if (hadFocus) container.querySelector('button:not([disabled])')?.focus();
}

function lifeListControlHtml(detail) {
  const savedId = savedIdFor(detail);
  const isGuest = lifeList.getTier() === 'guest';
  const used = `${formatNumber(lifeList.count())} / ${formatNumber(lifeList.limit())} used`;
  const usage = isGuest ? `${used} · saved in this browser only` : `${used} · saved to your account`;
  const busy = state.busyId !== null && (state.busyId === savedId || state.busyId === detail.id);
  const spinner = '<span class="spinner-border spinner-border-sm me-1" aria-hidden="true"></span>';
  // While saving, the button is aria-disabled (not disabled) so keyboard focus stays on it.
  const busyAttrs = busy ? 'aria-disabled="true" aria-busy="true"' : '';

  if (savedId) {
    return `
      <button type="button" class="btn btn-outline-danger ${busy ? 'is-busy' : ''}" data-action="lifelist-remove" data-id="${escapeHtml(savedId)}" ${busyAttrs}>
        ${busy ? `${spinner}Removing…` : '<span aria-hidden="true">✕</span> Remove from Life List'}
      </button>
      <p class="lifelist-note"><span class="text-success" aria-hidden="true">★</span> In your Life List · ${escapeHtml(usage)}</p>`;
  }

  if (lifeList.isFull()) {
    const disabledAdd = `
      <button type="button" class="btn btn-success" disabled aria-describedby="lifeListLimitNote">
        <span aria-hidden="true">＋</span> Add to Life List
      </button>`;
    if (isGuest) {
      return `${disabledAdd}
        <p id="lifeListLimitNote" class="lifelist-note lifelist-note-limit">
          Your guest Life List is full (${used}).
          <button type="button" class="btn btn-link p-0 align-baseline" data-action="signin">Sign in</button>
          to save up to ${formatNumber(lifeList.memberLimit())} species on every device.
        </p>`;
    }
    return `${disabledAdd}
      <p id="lifeListLimitNote" class="lifelist-note lifelist-note-limit">
        Your Life List is full (${used}). Remove a species from your <a href="#/lifelist">Life List</a> to add another.
      </p>`;
  }

  return `
    <button type="button" class="btn btn-success ${busy ? 'is-busy' : ''}" data-action="lifelist-add" ${busyAttrs}>
      ${busy ? `${spinner}Saving…` : '<span aria-hidden="true">＋</span> Add to Life List'}
    </button>
    <p class="lifelist-note">${escapeHtml(usage)}</p>`;
}

/* ---------- About tab ---------- */

function aboutHtml(detail) {
  return `
    <section aria-labelledby="aboutSummaryHeading">
      <h2 id="aboutSummaryHeading" class="h5">Summary</h2>
      ${summaryHtml(detail)}
    </section>
    <section class="mt-4" aria-labelledby="akaHeading">
      ${alsoKnownAsHtml(detail.otherNames)}
    </section>`;
}

/** Plain-text summary (the server strips Wikipedia's HTML), split into paragraphs, with its source. */
function summaryHtml(detail) {
  if (!detail.summary) {
    return '<p class="text-body-secondary">No summary is available for this species.</p>';
  }
  const paragraphs = detail.summary
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => `<p>${escapeHtml(p)}</p>`)
    .join('');
  const source = detail.summarySource;
  const url = source && safeUrl(source.url);
  const credit = url
    ? `<p class="small text-body-secondary mb-0">Source: <a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(source.name)}<span class="visually-hidden"> (opens in a new tab)</span></a>, via iNaturalist</p>`
    : '';
  return `<div class="detail-summary">${paragraphs}</div>${credit}`;
}

/** "Also known as": common names in other languages, one group per language. */
function alsoKnownAsHtml(groups) {
  const heading = (count) => `
    <h2 id="akaHeading" class="h5">Also known as
      ${count ? `<span class="fw-normal text-body-secondary fs-6">· ${count} ${count === 1 ? 'language' : 'languages'}</span>` : ''}
    </h2>`;
  if (!groups || groups.length === 0) {
    return `${heading(0)}<p class="text-body-secondary mb-0">No common names in other languages were found.</p>`;
  }

  const items = groups
    .map((group, i) => {
      const lang = /^[a-z]{2,3}$/.test(group.code || '') ? ` lang="${escapeHtml(group.code)}"` : '';
      const names = group.names.map((name) => `<li>${escapeHtml(name)}</li>`).join('');
      return `
        <div class="aka-item ${i >= AKA_VISIBLE_LANGUAGES ? 'aka-extra d-none' : ''}">
          <dt>${escapeHtml(group.language)}</dt>
          <dd${lang}><ul class="aka-names">${names}</ul></dd>
        </div>`;
    })
    .join('');

  const showAllLabel = `Show all ${groups.length} languages`;
  const toggle = groups.length > AKA_VISIBLE_LANGUAGES
    ? `<button type="button" class="btn btn-link px-0 mt-2" data-action="aka-toggle" aria-expanded="false"
               data-show-all-label="${escapeHtml(showAllLabel)}">${escapeHtml(showAllLabel)}</button>`
    : '';
  return `${heading(groups.length)}<dl class="aka-list">${items}</dl>${toggle}`;
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function displayName(detail) {
  return detail.commonName || detail.scientificName || 'This species';
}
