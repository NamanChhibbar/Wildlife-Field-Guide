/**
 * Life List view (#/lifelist): the saved species as a grid of cards, for both
 * tiers. It only talks to js/lifelist.js, so it works the same for guests
 * (localStorage) and members (Firestore through /api/favorites).
 *
 *   - banner: guests see "Saved in this browser only · 3 / 10 used · Sign in to
 *     keep your Life List on every device"; members see their account and limit
 *   - each card opens the species' detail view and has a remove (×) button
 *   - empty, loading, and load-error states
 *
 * The view re-renders whenever the list changes (another tab, sign-in/out,
 * adds from the detail view). Removing a species only removes its card, so the
 * other photos do not reload.
 */

import * as lifeList from './lifelist.js';
import { currentUsername } from './auth.js';
import {
  PLACEHOLDER_IMG,
  escapeHtml,
  safeUrl,
  formatNumber,
  speciesHref,
  sourceBadgeHtml,
  skeletonCardsHtml,
  emptyStateHtml,
  showToast,
  requestSignIn,
} from './ui.js';

const GRID = 'row row-cols-1 row-cols-sm-2 row-cols-lg-3 row-cols-xl-4 g-3';
const REFRESH_INTERVAL_MS = 15000; // re-fetch a member's list at most this often when the view opens

const dateFormat = new Intl.DateTimeFormat('en-US', { year: 'numeric', month: 'short', day: 'numeric' });

let els = {};
let renderedIds = null; // ids of the cards on screen, in order (null when no grid is shown)
let lastRefresh = 0;

/* ------------------------------------------------------------------ */
/* Public API (used by the router in app.js)                           */
/* ------------------------------------------------------------------ */

export function initLifeListView() {
  els = {
    heading: document.getElementById('lifelistHeading'),
    content: document.getElementById('lifelistContent'),
  };
  els.content.addEventListener('click', onClick);
  lifeList.onChange(update);
  update();
}

/** Called by the router when #/lifelist is shown. */
export function showLifeListView() {
  update();
  // Members: pick up species added or removed on another device.
  if (lifeList.getTier() === 'member' && !lifeList.isLoading() && Date.now() - lastRefresh > REFRESH_INTERVAL_MS) {
    lastRefresh = Date.now();
    lifeList.refresh().catch(() => {
      // Keep showing the list we have; the error state appears only if there is nothing to show.
    });
  }
}

/* ------------------------------------------------------------------ */
/* Rendering                                                           */
/* ------------------------------------------------------------------ */

/** Re-render for the current list. Removals only take the removed cards out. */
function update() {
  if (!els.content) return;
  const items = lifeList.getAll();

  if (lifeList.isLoading()) return renderFull(loadingHtml());
  if (lifeList.getTier() === 'member' && lifeList.hasLoadError() && items.length === 0) return renderFull(errorHtml());
  if (items.length === 0) return renderFull(`${bannerHtml()}${emptyHtml()}`);

  const ids = items.map((item) => item.id);
  if (renderedIds && isSubsequence(ids, renderedIds)) {
    // Only removals: drop those cards, refresh the banner and count.
    const keep = new Set(ids);
    for (const id of renderedIds) {
      if (!keep.has(id)) els.content.querySelector(`[data-card-id="${CSS.escape(id)}"]`)?.remove();
    }
    renderedIds = ids;
    els.content.querySelector('.lifelist-top').outerHTML = topHtml(items.length);
    return;
  }

  els.content.innerHTML = `${topHtml(items.length)}<div class="${GRID}">${items.map(cardHtml).join('')}</div>`;
  renderedIds = ids;
}

function renderFull(html) {
  els.content.innerHTML = html;
  renderedIds = null;
}

/** True when `small` is `big` with some entries removed (same order). */
function isSubsequence(small, big) {
  let j = 0;
  for (const id of big) if (id === small[j]) j += 1;
  return j === small.length && small.length <= big.length;
}

/** Banner + "N species" line above the grid. */
function topHtml(count) {
  return `
    <div class="lifelist-top">
      ${bannerHtml()}
      <p class="lifelist-summary" aria-live="polite"><strong>${formatNumber(count)}</strong> species · most recently added first</p>
    </div>`;
}

/** Where the list is stored and how much of the limit is used. */
function bannerHtml() {
  const count = lifeList.count();
  const limit = lifeList.limit();
  const used = `${formatNumber(count)} / ${formatNumber(limit)} used`;
  const percent = Math.min(100, Math.round((count / limit) * 100));
  const full = lifeList.isFull();
  const progress = `
    <div class="progress lifelist-progress" role="progressbar" aria-label="Life List space used"
         aria-valuenow="${count}" aria-valuemin="0" aria-valuemax="${limit}">
      <div class="progress-bar ${full ? 'bg-warning' : ''}" style="width: ${percent}%"></div>
    </div>`;

  if (lifeList.getTier() === 'guest') {
    const signIn = '<button type="button" class="btn btn-link p-0 align-baseline" data-action="signin">Sign in</button>';
    const message = full
      ? `Your guest Life List is full. ${signIn} to save up to ${formatNumber(lifeList.memberLimit())} species on every device.`
      : `${signIn} to keep your Life List on every device.`;
    return `
      <div class="lifelist-banner ${full ? 'is-full' : ''}" role="note">
        <span class="lifelist-banner-icon" aria-hidden="true">💻</span>
        <div class="flex-grow-1">
          <div><strong>Saved in this browser only</strong> · ${used} · ${message}</div>
          ${progress}
        </div>
      </div>`;
  }

  const user = currentUsername();
  const message = full ? 'Your Life List is full: remove a species to add another.' : 'Available on every device where you sign in.';
  return `
    <div class="lifelist-banner is-member ${full ? 'is-full' : ''}" role="note">
      <span class="lifelist-banner-icon" aria-hidden="true">☁️</span>
      <div class="flex-grow-1">
        <div><strong>Saved to your account${user ? ` (${escapeHtml(user)})` : ''}</strong> · ${used} · ${message}</div>
        ${progress}
      </div>
    </div>`;
}

/** One saved species: the whole card opens its detail view; × removes it. */
function cardHtml(item) {
  const name = item.commonName || item.scientificName || 'Unknown species';
  const photoUrl = safeUrl(item.photoUrl);
  const photo = photoUrl
    ? `<img src="${escapeHtml(photoUrl)}" alt="${escapeHtml(name)}" loading="lazy" decoding="async" data-fallback="${PLACEHOLDER_IMG}">`
    : `<img src="${PLACEHOLDER_IMG}" alt="No photo available for ${escapeHtml(name)}">`;
  const credit = photoUrl && item.photoCredit
    ? `<div class="photo-credit" title="${escapeHtml(item.photoCredit)}">${escapeHtml(item.photoCredit)}</div>`
    : '';
  const added = Date.parse(item.addedAt) > 0 ? `Added ${dateFormat.format(new Date(item.addedAt))}` : null;
  const meta = [item.group, added].filter(Boolean).map(escapeHtml).join(' · ');
  const title = item.commonName ? escapeHtml(item.commonName) : `<i>${escapeHtml(name)}</i>`;

  return `
    <div class="col" data-card-id="${escapeHtml(item.id)}">
      <article class="card species-card lifelist-card h-100">
        <div class="species-card-media">
          ${photo}
          ${sourceBadgeHtml(item.source, 'species-card-badge')}
          ${credit}
        </div>
        <div class="card-body">
          <h2 class="species-card-title">
            <a class="stretched-link" href="${speciesHref(item)}">${title}</a>
          </h2>
          ${item.commonName && item.scientificName ? `<p class="species-card-sci mb-1"><i>${escapeHtml(item.scientificName)}</i></p>` : ''}
          ${meta ? `<p class="lifelist-card-meta mb-0">${meta}</p>` : ''}
        </div>
        <button type="button" class="lifelist-remove" data-action="remove" data-id="${escapeHtml(item.id)}"
                aria-label="Remove ${escapeHtml(name)} from your Life List" title="Remove from Life List">
          <span aria-hidden="true">×</span>
        </button>
      </article>
    </div>`;
}

function emptyHtml() {
  const guestNote = lifeList.getTier() === 'guest'
    ? ` As a guest you can save up to ${lifeList.limit()} species in this browser.`
    : '';
  return emptyStateHtml({
    icon: '📋',
    title: 'Your Life List is empty',
    text: `Open any species and choose “Add to Life List” to save it here.${guestNote}`,
    extraHtml: '<a class="btn btn-success" href="#/search">Search species</a>',
  });
}

function loadingHtml() {
  return `
    <p class="visually-hidden" role="status">Loading your Life List…</p>
    <div class="lifelist-banner lifelist-banner-skeleton placeholder-wave" aria-hidden="true">
      <span class="placeholder col-7"></span>
    </div>
    <div class="${GRID}">${skeletonCardsHtml(4)}</div>`;
}

function errorHtml() {
  return emptyStateHtml({
    icon: '⚠️',
    title: 'Your Life List could not be loaded',
    text: 'Please check your connection and try again.',
    extraHtml: '<button type="button" class="btn btn-success" data-action="retry">Try again</button>',
  });
}

/* ------------------------------------------------------------------ */
/* Events                                                              */
/* ------------------------------------------------------------------ */

function onClick(event) {
  const target = event.target.closest('[data-action]');
  if (!target) return;
  if (target.dataset.action === 'remove') removeSpecies(target);
  else if (target.dataset.action === 'signin') requestSignIn();
  else if (target.dataset.action === 'retry') lifeList.refresh().catch((err) => showToast(err.message, { variant: 'danger' }));
}

async function removeSpecies(button) {
  const id = button.dataset.id;
  const item = lifeList.getAll().find((i) => i.id === id);
  if (!item || button.disabled) return;
  const name = item.commonName || item.scientificName || 'This species';
  const index = renderedIds ? renderedIds.indexOf(id) : -1;

  button.disabled = true;
  button.classList.add('is-busy');
  button.innerHTML = '<span class="spinner-border spinner-border-sm" aria-hidden="true"></span>';
  try {
    await lifeList.remove(id);
  } catch (err) {
    showToast(err.message, { variant: 'danger' });
    if (button.isConnected) {
      button.disabled = false;
      button.classList.remove('is-busy');
      button.innerHTML = '<span aria-hidden="true">×</span>';
    }
    return;
  }
  showToast(`${name} was removed from your Life List.`, { variant: 'secondary' });
  focusAfterRemoval(index);
}

/** Keep keyboard users in place: focus the next card's × (or the previous one, or the heading). */
function focusAfterRemoval(index) {
  const buttons = [...els.content.querySelectorAll('.lifelist-remove')];
  const next = buttons[Math.min(Math.max(index, 0), buttons.length - 1)];
  if (next) {
    next.focus({ preventScroll: false });
  } else {
    els.heading.setAttribute('tabindex', '-1');
    els.heading.focus();
  }
}
