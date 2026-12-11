'use strict';

/**
 * iNaturalist API client (https://api.inaturalist.org/v1/docs/).
 * No API key needed. Requests go through services/http.js, which adds the
 * User-Agent, timeout, retry, cache, and the 60 requests/minute limit.
 *
 * Every function returns data already converted to the app's common format
 * (see normalizeTaxonSummary), so routes never handle raw iNaturalist JSON.
 */

const { getJson, buildUrl, UpstreamError } = require('./http');
const {
  groupFromInatIconic,
  statusFromInat,
  groupNamesByLanguage,
  stripHtml,
  toNumberOrNull,
} = require('./normalize');

const API = 'https://api.inaturalist.org/v1';
const WEB = 'https://www.inaturalist.org';

/** iNaturalist rejects requests where page × per_page exceeds this. */
const MAX_RESULT_WINDOW = 10000;

// Classification ranks shown in the detail view, from kingdom to genus.
const CLASSIFICATION_RANKS = ['kingdom', 'phylum', 'class', 'order', 'family', 'genus'];

/* ------------------------------------------------------------------ */
/* URL helpers                                                         */
/* ------------------------------------------------------------------ */

const taxonPageUrl = (id) => `${WEB}/taxa/${id}`;

/**
 * iNaturalist photo URLs end in /{size}.{ext}; swap the size to get another
 * rendition: square (75px), small (240px), medium (500px), large (1024px).
 */
function photoSize(url, size) {
  if (!url) return null;
  return url.replace(/\/(square|thumb|small|medium|large|original)\.(jpe?g|png|gif|webp)(\?.*)?$/i, `/${size}.$2$3`);
}

/** Wikipedia article URL with underscores for spaces, percent-encoded once. */
function wikipediaLink(url) {
  if (!url || !/^https?:\/\//i.test(url)) return null;
  const withUnderscores = String(url).replace(/ /g, '_');
  return /%[0-9a-f]{2}/i.test(withUnderscores) ? withUnderscores : encodeURI(withUnderscores);
}

/* ------------------------------------------------------------------ */
/* Normalizers                                                         */
/* ------------------------------------------------------------------ */

/**
 * Convert an iNaturalist taxon (search result or detail) into the common
 * result-card format shared with GBIF. Values iNaturalist lacks are null.
 */
function normalizeTaxonSummary(taxon) {
  const photo = taxon.default_photo || null;
  return {
    id: `inat-${taxon.id}`,
    source: 'inat',
    sourceId: String(taxon.id),
    commonName: taxon.preferred_common_name || null,
    scientificName: taxon.name || null,
    rank: taxon.rank || null,
    group: groupFromInatIconic(taxon.iconic_taxon_name),
    status: statusFromInat(taxon.conservation_status),
    sightings: toNumberOrNull(taxon.observations_count),
    family: null, // not included in iNaturalist search results
    photoUrl: photo ? photo.medium_url || photoSize(photo.url, 'medium') : null,
    photoCredit: photo ? photo.attribution || null : null,
  };
}

/** One sighting (observation) as a map point. */
function normalizeObservation(obs) {
  const coords = obs.geojson && obs.geojson.coordinates; // [longitude, latitude]
  if (!Array.isArray(coords) || coords.length < 2) return null;
  const [lng, lat] = coords.map(Number);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;

  const photo = (obs.photos || [])[0];
  return {
    id: `inat-obs-${obs.id}`,
    source: 'inat',
    lat,
    lng,
    date: obs.observed_on || null,
    place: obs.place_guess || null,
    observer: (obs.user && (obs.user.name || obs.user.login)) || null,
    dataset: null,
    photoUrl: photo ? photoSize(photo.url, 'small') : null,
    photoCredit: photo ? photo.attribution || null : null,
    url: obs.uri || `${WEB}/observations/${obs.id}`,
    // true when iNaturalist deliberately blurred the location (privacy or sensitive species)
    approximate: Boolean(obs.obscured),
    accuracyMeters: toNumberOrNull(obs.public_positional_accuracy ?? obs.positional_accuracy),
  };
}

/** Normalize a taxon_photos[] entry or default_photo into { url, largeUrl, thumbUrl, credit }. */
function normalizePhoto(photo) {
  if (!photo) return null;
  const base = photo.medium_url || photo.url;
  if (!base) return null;
  return {
    url: photoSize(base, 'medium'),
    largeUrl: photo.large_url || photoSize(base, 'large'),
    thumbUrl: photo.square_url || photoSize(base, 'square'),
    credit: photo.attribution || null,
  };
}

/* ------------------------------------------------------------------ */
/* API calls                                                           */
/* ------------------------------------------------------------------ */

/**
 * Search species by name.
 * @returns {{ total: number, results: object[] }} results in the common format
 */
async function searchTaxa(query, { page = 1, perPage = 10 } = {}) {
  const url = buildUrl(`${API}/taxa`, {
    q: query,
    rank: 'species',
    is_active: true,
    page,
    per_page: perPage,
  });
  const data = await getJson(url);
  return {
    total: toNumberOrNull(data.total_results) || 0,
    results: (data.results || []).map(normalizeTaxonSummary),
  };
}

/**
 * Full details for one taxon, normalized for the detail view.
 * all_names=true adds every common name with its locale, used (with GBIF's
 * names) for the "Also known as" list.
 * Throws UpstreamError with status 404 when the taxon does not exist.
 */
async function getTaxon(id) {
  const url = buildUrl(`${API}/taxa/${encodeURIComponent(id)}`, { all_names: true });
  const data = await getJson(url);
  const taxon = (data.results || [])[0];
  if (!taxon) throw new UpstreamError(`iNaturalist taxon ${id} not found`, { status: 404, url });

  const classification = (taxon.ancestors || [])
    .filter((a) => CLASSIFICATION_RANKS.includes(a.rank))
    .map((a) => ({ rank: a.rank, name: a.name, id: String(a.id) }));
  const genus = classification.find((c) => c.rank === 'genus');

  // Default photo first, then the other taxon photos, without duplicates.
  const defaultPhotoId = taxon.default_photo && taxon.default_photo.id;
  const taxonPhotos = (taxon.taxon_photos || []).map((tp) => tp.photo).filter(Boolean);
  const ordered = [
    taxonPhotos.find((p) => p.id === defaultPhotoId) || taxon.default_photo,
    ...taxonPhotos.filter((p) => p.id !== defaultPhotoId),
  ];
  const photos = ordered.map(normalizePhoto).filter(Boolean);

  // Prefer the global status (no place) over regional ones.
  const globalStatus =
    taxon.conservation_status ||
    (taxon.conservation_statuses || []).find((s) => !s.place && !s.place_id) ||
    null;

  return {
    ...normalizeTaxonSummary(taxon),
    status: statusFromInat(globalStatus),
    photos,
    classification,
    genusId: genus ? genus.id : null,
    otherNames: groupNamesByLanguage(
      (taxon.names || []).filter((n) => n.is_valid !== false).map((n) => ({ code: n.locale, name: n.name })),
      { exclude: [taxon.name] }
    ),
    summary: stripHtml(taxon.wikipedia_summary),
    wikipediaUrl: wikipediaLink(taxon.wikipedia_url),
    extinct: Boolean(taxon.extinct),
    url: taxonPageUrl(taxon.id),
  };
}

/**
 * Cross-reference helper: find the species whose scientific name matches
 * exactly (case-insensitive). Returns a summary in the common format, or null.
 */
async function findExactSpecies(scientificName) {
  const name = String(scientificName || '').trim();
  if (!name) return null;
  const { results } = await searchTaxa(name, { page: 1, perPage: 10 });
  const target = name.toLowerCase();
  return results.find((r) => r.scientificName && r.scientificName.toLowerCase() === target) || null;
}

/**
 * Other species in the same genus, most-observed first, excluding `excludeId`.
 * @returns {object[]} up to `limit` summaries in the common format
 */
async function getGenusSpecies(genusId, { excludeId = null, limit = 12 } = {}) {
  const url = buildUrl(`${API}/taxa`, {
    parent_id: genusId,
    rank: 'species',
    is_active: true,
    per_page: limit + 1, // one extra in case the current species is in the list
    order_by: 'observations_count',
    order: 'desc',
  });
  const data = await getJson(url);
  return (data.results || [])
    .filter((t) => String(t.id) !== String(excludeId))
    .slice(0, limit)
    .map(normalizeTaxonSummary);
}

/**
 * Recent research-grade sightings with coordinates and photos, as map points.
 * @returns {{ total: number, points: object[] }}
 */
async function getObservations(taxonId, { limit = 100 } = {}) {
  const url = buildUrl(`${API}/observations`, {
    taxon_id: taxonId,
    geo: true,
    photos: true,
    quality_grade: 'research',
    per_page: limit,
    order_by: 'observed_on',
  });
  const data = await getJson(url, { cacheTtlMs: 5 * 60 * 1000 });
  return {
    total: toNumberOrNull(data.total_results) || 0,
    points: (data.results || []).map(normalizeObservation).filter(Boolean),
  };
}

module.exports = {
  MAX_RESULT_WINDOW,
  searchTaxa,
  getTaxon,
  findExactSpecies,
  getGenusSpecies,
  getObservations,
  normalizeTaxonSummary,
  taxonPageUrl,
  photoSize,
};
