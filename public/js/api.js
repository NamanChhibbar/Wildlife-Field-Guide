/**
 * Thin client for our own /api/... routes. The browser never calls iNaturalist,
 * GBIF, the Smithsonian, or Firestore directly: everything goes through the
 * Express server. This is the only file that knows the API URLs.
 */

/** Error with the HTTP status and parsed body of a failed API call (status 0 = network error). */
export class ApiError extends Error {
  constructor(message, status, body = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.body = body;
  }
}

/**
 * fetch() wrapper: sends/parses JSON, includes the session cookie, and turns
 * non-2xx responses into ApiError using the server's { error } message.
 * An aborted request rejects with the original AbortError so callers can ignore it.
 */
async function request(path, { method = 'GET', body, signal } = {}) {
  let response;
  try {
    response = await fetch(path, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      credentials: 'same-origin',
      signal,
    });
  } catch (err) {
    if (err.name === 'AbortError') throw err;
    throw new ApiError('Could not reach the server. Please check your connection and try again.', 0);
  }

  let data = null;
  try {
    data = await response.json();
  } catch {
    // Empty or non-JSON body: leave data as null.
  }

  if (!response.ok) {
    const message = (data && data.error) || `Request failed (HTTP ${response.status}).`;
    throw new ApiError(message, response.status, data);
  }
  return data;
}

/**
 * Search iNaturalist and/or GBIF through GET /api/search.
 * @param {{ query: string, page: number, source: 'both'|'inat'|'gbif', hasPhoto: boolean }} params
 */
export function searchSpecies({ query, page = 1, source = 'both', hasPhoto = true }, { signal } = {}) {
  const qs = new URLSearchParams({ query, page: String(page), source, hasPhoto: String(hasPhoto) });
  return request(`/api/search?${qs}`, { signal });
}

/**
 * Combined species details (iNaturalist + GBIF) through GET /api/species/:source/:id.
 * @param {'inat'|'gbif'} source
 * @param {string} id
 */
export function getSpecies(source, id, { signal } = {}) {
  return request(`/api/species/${encodeURIComponent(source)}/${encodeURIComponent(id)}`, { signal });
}

/** Sighting points for the map: { scientificName, inat: { status, total, points }, gbif: {…} }. */
export function getSightings(source, id, { signal } = {}) {
  return request(`/api/species/${encodeURIComponent(source)}/${encodeURIComponent(id)}/sightings`, { signal });
}

/** Up to 12 other species in the same genus: { genus, source, results }. */
export function getRelatedSpecies(source, id, { signal } = {}) {
  return request(`/api/species/${encodeURIComponent(source)}/${encodeURIComponent(id)}/related`, { signal });
}

/** Smithsonian NMNH specimens for a scientific name: { name, totalRecords, specimens }. */
export function getSpecimens(scientificName, { signal } = {}) {
  return request(`/api/specimens?${new URLSearchParams({ name: scientificName })}`, { signal });
}

/* ------------------------------------------------------------------ */
/* Accounts (/api/auth). The session is an HttpOnly cookie the server  */
/* sets and clears; page scripts never see the token.                  */
/* ------------------------------------------------------------------ */

/** @returns {Promise<{ signedIn: boolean, username: string|null }>} */
export function getSession() {
  return request('/api/auth/me');
}

/** @returns {Promise<{ username: string }>} 400 with { fields } or 409 when the name is taken */
export function registerAccount({ username, password }) {
  return request('/api/auth/register', { method: 'POST', body: { username, password } });
}

/** @returns {Promise<{ username: string }>} 401 for a wrong username or password */
export function signIn({ username, password }) {
  return request('/api/auth/login', { method: 'POST', body: { username, password } });
}

export function signOut() {
  return request('/api/auth/logout', { method: 'POST' });
}

/* ------------------------------------------------------------------ */
/* Member Life List (/api/favorites). These require a signed-in       */
/* session and answer 401 otherwise. Used only by lifelist.js.         */
/* ------------------------------------------------------------------ */

/** @returns {Promise<{ items: object[] }>} */
export function getFavorites() {
  return request('/api/favorites');
}

/** @returns {Promise<{ item: object }>} the saved item */
export function addFavorite(item) {
  return request('/api/favorites', { method: 'POST', body: item });
}

export function removeFavorite(id) {
  return request(`/api/favorites/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

/** Copy guest items into the account: { added, skipped, items }. */
export function mergeFavorites(items) {
  return request('/api/favorites/merge', { method: 'POST', body: { items } });
}
