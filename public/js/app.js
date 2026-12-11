/**
 * App entry point: a tiny hash router that shows one view at a time.
 *
 *   #/search                     -> Search view (default)
 *   #/lifelist                   -> Life List view
 *   #/species/<inat|gbif>/<id>   -> Species detail view
 *
 * Hash routing keeps everything on one page (served by GET /), while still
 * giving us working browser Back/Forward buttons and refresh-safe URLs.
 * View rendering is added in later steps.
 */

const VIEWS = ['search', 'detail', 'lifelist', 'notfound'];

/** Parse location.hash into { view, params }. */
function parseRoute(hash) {
  const parts = hash.replace(/^#\/?/, '').split('/').filter(Boolean);

  if (parts.length === 0 || parts[0] === 'search') return { view: 'search', params: {} };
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

function handleRoute() {
  const { view } = parseRoute(window.location.hash);
  showView(view);
  window.scrollTo(0, 0);
}

window.addEventListener('hashchange', handleRoute);
handleRoute();
