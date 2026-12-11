/**
 * Search view: search form, debounced search-as-you-type, skeleton loading
 * state, result cards, pagination, and source-failure / empty-state messages.
 *
 * The current search (params + last response) is kept in `state`, and its
 * parameters are mirrored into the URL hash (#/search?query=…&page=…). When
 * the user comes back from a detail view, the results already on screen are
 * shown again without a new request ("Back to Results").
 */

import { searchSpecies } from './api.js';
import {
  escapeHtml,
  formatNumber,
  sourceLabel,
  speciesCardHtml,
  skeletonCardsHtml,
  emptyStateHtml,
  debounce,
} from './ui.js';

const DEBOUNCE_MS = 300; // wait this long after the last keystroke
const MIN_TYPED_LENGTH = 2; // search-as-you-type starts at 2 characters
const MIN_SKELETON_MS = 350; // keep skeletons up briefly so fast (cached) responses don't flash
const SKELETON_COUNT = 8;
const SOURCES = ['both', 'inat', 'gbif'];
const EXAMPLES = ['monarch butterfly', 'sea otter', 'California poppy', 'Danaus plexippus'];
const RESULTS_GRID = 'row row-cols-1 row-cols-sm-2 row-cols-lg-3 row-cols-xl-4 g-3';

const DEFAULT_PARAMS = { query: '', page: 1, source: 'both', hasPhoto: true };

const state = {
  params: { ...DEFAULT_PARAMS }, // parameters of the search currently on screen
  data: null, // last successful /api/search response
  requestId: 0, // increases with every request; stale responses are ignored
  controller: null, // AbortController of the in-flight request
  scrollY: 0, // scroll position to restore when returning to the results
};

let els = {};

/* ------------------------------------------------------------------ */
/* Public API (used by the router in app.js)                           */
/* ------------------------------------------------------------------ */

/** Wire up the form once at startup. */
export function initSearchView() {
  els = {
    form: document.getElementById('searchForm'),
    input: document.getElementById('searchInput'),
    source: document.getElementById('sourceSelect'),
    photoOnly: document.getElementById('photoOnly'),
    announcer: document.getElementById('searchAnnouncer'),
    notice: document.getElementById('searchNotice'),
    meta: document.getElementById('searchMeta'),
    results: document.getElementById('searchResults'),
    pagination: document.getElementById('searchPagination'),
  };

  els.form.addEventListener('submit', onSubmit);
  els.input.addEventListener('input', onInput);
  els.source.addEventListener('change', onFilterChange);
  els.photoOnly.addEventListener('change', onFilterChange);
  els.pagination.addEventListener('click', onPaginationClick);
  els.results.addEventListener('click', onResultsAreaClick);

  renderIdle();
}

/**
 * Called by the router whenever #/search is shown. If the URL describes a
 * different search than the one on screen (refresh, shared link), run it;
 * otherwise keep the existing results and restore the scroll position.
 */
export function showSearchView(routeParams = {}) {
  const fromUrl = paramsFromRoute(routeParams);
  const needsFetch = fromUrl && (!sameParams(fromUrl, state.params) || (!state.data && !state.controller));

  if (needsFetch) {
    applyParamsToForm(fromUrl);
    window.scrollTo({ top: 0, behavior: 'instant' }); // jump, don't animate (Bootstrap enables smooth scrolling)
    runSearch(fromUrl, { force: true });
    return;
  }

  // Same search (or no search in the URL): show what is already rendered.
  if (state.params.query) history.replaceState(null, '', hashFor(state.params));
  requestAnimationFrame(() => window.scrollTo({ top: state.scrollY, behavior: 'instant' }));
}

/** Called by the router when navigating away from the search view. */
export function leaveSearchView() {
  state.scrollY = window.scrollY;
}

/** Hash URL of the current search, for "← Back to Results". */
export function getSearchHash() {
  return state.params.query ? hashFor(state.params) : '#/search';
}

/* ------------------------------------------------------------------ */
/* Event handlers                                                      */
/* ------------------------------------------------------------------ */

// Search-as-you-type: fires 300 ms after the user stops typing.
const debouncedSearch = debounce(() => {
  const params = paramsFromForm();
  if (params.query.length >= MIN_TYPED_LENGTH) runSearch(params);
}, DEBOUNCE_MS);

function onInput() {
  clearValidation();
  const query = els.input.value.trim();

  if (query.length === 0) {
    // Field cleared (typing, the ✕ button, or Esc): back to the start screen.
    debouncedSearch.cancel();
    resetToIdle();
  } else if (query.length < MIN_TYPED_LENGTH) {
    debouncedSearch.cancel();
  } else {
    debouncedSearch();
  }
}

function onSubmit(event) {
  event.preventDefault();
  debouncedSearch.cancel();

  const params = paramsFromForm();
  if (!params.query) {
    showValidation();
    return;
  }
  // An explicit Search always fetches, even if the same results are on screen.
  runSearch(params, { force: true });
}

/** Source dropdown or photo checkbox changed: re-run the current query from page 1. */
function onFilterChange() {
  if (!els.input.value.trim()) return;
  debouncedSearch.cancel();
  runSearch(paramsFromForm());
}

function onPaginationClick(event) {
  const button = event.target.closest('button[data-page]');
  if (!button || button.disabled) return;
  const delta = button.dataset.page === 'next' ? 1 : -1;

  // Bring the top of the results into view when paging from the bottom of the list.
  if (els.meta.getBoundingClientRect().top < 0) {
    els.meta.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  runSearch({ ...state.params, page: state.params.page + delta });
}

function onResultsAreaClick(event) {
  const example = event.target.closest('[data-example]');
  if (example) {
    els.input.value = example.dataset.example;
    clearValidation();
    runSearch(paramsFromForm(), { force: true });
    return;
  }
  if (event.target.closest('[data-action="retry"]')) {
    runSearch(state.params, { force: true });
  }
}

/* ------------------------------------------------------------------ */
/* Searching                                                           */
/* ------------------------------------------------------------------ */

/**
 * Fetch one page of results and render it. Any request still in flight is
 * aborted, and a response that arrives after a newer request started is
 * ignored, so fast typing can never show results for an older query.
 */
async function runSearch(params, { force = false } = {}) {
  // Same search already shown or already loading: nothing to do (unless forced by the Search button).
  if (!force && sameParams(params, state.params) && (state.data || state.controller)) return;

  state.controller?.abort();
  const controller = new AbortController();
  const requestId = ++state.requestId;
  state.controller = controller;
  state.params = params;
  state.data = null;

  history.replaceState(null, '', hashFor(params));
  renderLoading(params);
  const startedAt = performance.now();

  try {
    const data = await searchSpecies(params, { signal: controller.signal });
    await sleep(MIN_SKELETON_MS - (performance.now() - startedAt));
    if (requestId !== state.requestId) return; // a newer search has started

    state.data = data;
    renderResults(data);
  } catch (err) {
    if (err.name === 'AbortError' || requestId !== state.requestId) return;
    renderError(err);
  } finally {
    if (requestId === state.requestId) state.controller = null;
  }
}

/** Cancel any search and return to the start screen (keeps the filter choices). */
function resetToIdle() {
  state.controller?.abort();
  state.controller = null;
  state.requestId++;
  state.params = { ...paramsFromForm(), query: '' };
  state.data = null;
  history.replaceState(null, '', '#/search');
  renderIdle();
}

/* ------------------------------------------------------------------ */
/* Rendering                                                           */
/* ------------------------------------------------------------------ */

function renderIdle() {
  const chips = EXAMPLES.map(
    (q) => `<button type="button" class="btn btn-sm btn-outline-success rounded-pill" data-example="${escapeHtml(q)}">${escapeHtml(q)}</button>`
  ).join('');

  els.notice.innerHTML = '';
  els.meta.innerHTML = '';
  els.pagination.innerHTML = '';
  els.results.innerHTML = emptyStateHtml({
    icon: '🦋',
    title: 'Search iNaturalist and GBIF together',
    text: 'Start typing a species name (results appear as you type), or try one of these:',
    extraHtml: `<div class="d-flex flex-wrap justify-content-center gap-2">${chips}</div>`,
  });
}

function renderLoading(params) {
  const where = params.source === 'both' ? 'iNaturalist and GBIF' : sourceLabel(params.source);
  els.notice.innerHTML = '';
  els.meta.innerHTML = `<span class="text-body-secondary">Searching ${escapeHtml(where)} for “${escapeHtml(params.query)}”…</span>`;
  els.results.innerHTML = `<div class="${RESULTS_GRID}" aria-busy="true">${skeletonCardsHtml(SKELETON_COUNT)}</div>`;
  els.pagination.innerHTML = '';
  announce('Loading results…');
}

function renderResults(data) {
  const { results, pagination, sources } = data;
  els.notice.innerHTML = sourceNoticeHtml(sources);

  if (pagination.totalResults === 0) {
    els.meta.innerHTML = '';
    els.pagination.innerHTML = '';
    els.results.innerHTML = emptyStateHtml({
      icon: '🔎',
      title: 'No species found',
      text: `Nothing matched “${data.query}”. Check the spelling, try a scientific name, or switch the source.`,
    });
    announce('No species found.');
    return;
  }

  els.meta.innerHTML = resultsMetaHtml(data);
  els.pagination.innerHTML = paginationHtml(pagination);

  if (results.length === 0) {
    // Matches exist, but none on this page has a photo (or the page is past the end).
    els.results.innerHTML = emptyStateHtml({
      icon: '🖼️',
      title: 'No species with photos on this page',
      text: 'Try another page, or uncheck “Only species with photos”.',
    });
  } else {
    els.results.innerHTML = `<div class="${RESULTS_GRID}">${results.map(speciesCardHtml).join('')}</div>`;
  }
  announce(`${results.length} species shown. Page ${pagination.currentPage} of ${pagination.totalPages}.`);
}

function renderError(err) {
  els.notice.innerHTML = '';
  els.meta.innerHTML = '';
  els.pagination.innerHTML = '';
  els.results.innerHTML = emptyStateHtml({
    icon: '⚠️',
    title: 'Search failed',
    text: err.message || 'Something went wrong. Please try again.',
    extraHtml: '<button type="button" class="btn btn-success" data-action="retry">Try again</button>',
  });
  announce('Search failed.');
}

/** "GBIF is unavailable; showing iNaturalist results only." when exactly one source failed. */
function sourceNoticeHtml(sources = {}) {
  const failed = ['inat', 'gbif'].filter((s) => sources[s] === 'error');
  const working = ['inat', 'gbif'].filter((s) => sources[s] === 'ok');
  if (failed.length === 0 || working.length === 0) return '';
  return `
    <div class="alert alert-warning d-flex align-items-center gap-2 py-2" role="alert">
      <span aria-hidden="true">⚠️</span>
      <span>${escapeHtml(sourceLabel(failed[0]))} is unavailable; showing ${escapeHtml(sourceLabel(working[0]))} results only.</span>
    </div>`;
}

/** "1,434 matches · iNaturalist 509 · GBIF 925" */
function resultsMetaHtml({ pagination }) {
  const perSource = pagination.perSource || {};
  const breakdown = Object.entries(perSource)
    .map(([source, info]) => `${escapeHtml(sourceLabel(source))} ${formatNumber(info.totalResults)}`)
    .join(' · ');
  const showBreakdown = Object.keys(perSource).length > 1;
  return `<strong>${formatNumber(pagination.totalResults)}</strong> ${pagination.totalResults === 1 ? 'match' : 'matches'}${
    showBreakdown ? ` <span class="text-body-secondary">· ${breakdown}</span>` : ''
  }`;
}

function paginationHtml({ currentPage, totalPages, hasPrevious, hasNext }) {
  if (!totalPages) return '';
  return `
    <div class="pagination-bar">
      <button type="button" class="btn btn-outline-success" data-page="prev" ${hasPrevious ? '' : 'disabled'}>
        <span aria-hidden="true">‹</span> Previous
      </button>
      <span class="page-indicator" aria-live="polite">Page ${formatNumber(currentPage)} of ${formatNumber(totalPages)}</span>
      <button type="button" class="btn btn-outline-success" data-page="next" ${hasNext ? '' : 'disabled'}>
        Next <span aria-hidden="true">›</span>
      </button>
    </div>`;
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function paramsFromForm(page = 1) {
  return {
    query: els.input.value.trim(),
    page,
    source: els.source.value,
    hasPhoto: els.photoOnly.checked,
  };
}

function applyParamsToForm(params) {
  els.input.value = params.query;
  els.source.value = params.source;
  els.photoOnly.checked = params.hasPhoto;
  clearValidation();
}

/** Validate search params read from the URL hash; null when there is no query. */
function paramsFromRoute(route) {
  const query = String(route.query || '').trim().slice(0, 100);
  if (!query) return null;
  const page = /^\d+$/.test(route.page || '') && Number(route.page) >= 1 ? Number(route.page) : 1;
  const source = SOURCES.includes(route.source) ? route.source : 'both';
  const hasPhoto = route.hasPhoto !== 'false';
  return { query, page, source, hasPhoto };
}

/** Hash URL for a search; default values are left out to keep it short. */
function hashFor(params) {
  const qs = new URLSearchParams({ query: params.query });
  if (params.page > 1) qs.set('page', String(params.page));
  if (params.source !== 'both') qs.set('source', params.source);
  if (!params.hasPhoto) qs.set('hasPhoto', 'false');
  return `#/search?${qs}`;
}

function sameParams(a, b) {
  return a.query === b.query && a.page === b.page && a.source === b.source && a.hasPhoto === b.hasPhoto;
}

function showValidation() {
  els.input.classList.add('is-invalid');
  els.input.setAttribute('aria-invalid', 'true');
  els.input.focus();
}

function clearValidation() {
  els.input.classList.remove('is-invalid');
  els.input.removeAttribute('aria-invalid');
}

function announce(message) {
  els.announcer.textContent = message;
}

function sleep(ms) {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}
