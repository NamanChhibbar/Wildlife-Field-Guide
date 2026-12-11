/**
 * App entry point: a tiny hash router that shows one view at a time.
 *
 *   #/search[?query=…&page=…&source=…&hasPhoto=…]  -> Search view (default)
 *   #/lifelist                                     -> Life List view
 *   #/species/<inat|gbif>/<id>                     -> Species detail view
 *
 * Hash routing keeps everything on one page (served by GET /), while still
 * giving working browser Back/Forward buttons and refresh-safe URLs.
 */

import { installImageFallback } from './ui.js';
import { initSearchView, showSearchView, leaveSearchView } from './search.js';
import { initDetailView, showDetailView, leaveDetailView } from './detail.js';
import { initLifeList, useGuestList, onChange as onLifeListChange } from './lifelist.js';
import { initAuth } from './auth.js';
import { initLifeListView, showLifeListView } from './lifelist-view.js';

const VIEWS = ['search', 'detail', 'lifelist', 'notfound'];
const APP_TITLE = 'Wildlife Field Guide';
const VIEW_TITLES = {
  search: APP_TITLE,
  detail: `Species · ${APP_TITLE}`, // replaced with the species name once it loads
  lifelist: `My Life List · ${APP_TITLE}`,
  notfound: `Page not found · ${APP_TITLE}`,
};
let currentView = null;

/** Parse location.hash into { view, params }. Query-string values go into params. */
function parseRoute(hash) {
  const [path, queryString = ''] = hash.replace(/^#\/?/, '').split('?');
  const parts = path.split('/').filter(Boolean);
  const query = Object.fromEntries(new URLSearchParams(queryString));

  if (parts.length === 0 || parts[0] === 'search') return { view: 'search', params: query };
  if (parts[0] === 'lifelist') return { view: 'lifelist', params: {} };
  if (parts[0] === 'species' && /^(inat|gbif)$/.test(parts[1] || '') && /^\d+$/.test(parts[2] || '')) {
    return { view: 'detail', params: { source: parts[1], id: parts[2] } };
  }
  return { view: 'notfound', params: {} };
}

/** Show exactly one view section and highlight the matching nav link. */
function showView(view) {
  for (const name of VIEWS) {
    document.getElementById(`view-${name}`).classList.toggle('d-none', name !== view);
  }
  document.querySelectorAll('[data-nav]').forEach((link) => {
    const isActive = link.dataset.nav === view;
    link.classList.toggle('active', isActive);
    if (isActive) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
}

/** Collapse the mobile (hamburger) menu after a navigation. */
function collapseMobileNav() {
  const menu = document.getElementById('mainNav');
  if (menu.classList.contains('show') && window.bootstrap) {
    window.bootstrap.Collapse.getOrCreateInstance(menu).hide();
  }
}

function handleRoute() {
  const { view, params } = parseRoute(window.location.hash);
  const previousView = currentView;

  if (currentView === 'search' && view !== 'search') leaveSearchView();
  if (currentView === 'detail' && view !== 'detail') leaveDetailView();
  showView(view);
  currentView = view;
  document.title = VIEW_TITLES[view];
  collapseMobileNav();

  if (view === 'search') {
    showSearchView(params); // restores results and scroll, or runs the search in the URL
    return;
  }
  window.scrollTo({ top: 0, behavior: 'instant' }); // jump, don't animate (Bootstrap enables smooth scrolling)
  if (view === 'detail') showDetailView(params, { from: previousView }); // "Back to Results" or "Back to Life List"
  if (view === 'lifelist') showLifeListView();
}

/**
 * Navbar badge: number of saved species (guest or member list). While a list
 * is loading (sign-in, merge) the badge keeps its last value instead of
 * dropping to 0 for a moment.
 */
function updateLifeListBadge({ count, loading }) {
  if (loading) return;
  const badge = document.getElementById('lifelistBadge');
  const changed = badge.textContent !== String(count);
  badge.textContent = String(count);
  badge.setAttribute('aria-label', `${count} species saved`);
  if (changed) {
    badge.classList.remove('badge-bump');
    void badge.offsetWidth; // restart the animation
    badge.classList.add('badge-bump');
  }
}

installImageFallback();
onLifeListChange(updateLifeListBadge);
initLifeList();
initSearchView();
initDetailView();
initLifeListView();
// Ask the server who is signed in and switch the Life List to the member's list if so.
// If the sign-in code itself fails, fall back to the guest list rather than loading forever.
initAuth().catch((err) => {
  console.error('Sign-in setup failed:', err);
  useGuestList();
});
window.addEventListener('hashchange', handleRoute);
handleRoute();
