'use strict';

/**
 * GBIF API client (https://techdocs.gbif.org/en/openapi/).
 * No API key needed. GBIF may answer 429 when busy; services/http.js retries
 * those with backoff and sends the User-Agent GBIF asks for.
 *
 * Every function returns data in the app's common format, matching what
 * services/inat.js produces, so routes never handle raw GBIF JSON.
 */

const crypto = require('crypto');
const { getJson, buildUrl, mapLimit } = require('./http');
const {
  groupFromGbifClassification,
  statusFromGbifCategory,
  statusFromGbifThreatStatuses,
  licenseLabel,
  pickEnglishName,
  languageName,
  toNumberOrNull,
} = require('./normalize');

const API = 'https://api.gbif.org/v1';
const WEB = 'https://www.gbif.org';

/** GBIF Backbone Taxonomy: without it, the same species appears once per checklist. */
const BACKBONE_DATASET_KEY = 'd7dddbf4-2cf0-4f39-9b2a-bb099caae36c';

/** GBIF rejects species searches with an offset above this. */
const MAX_OFFSET = 100000;

const CLASSIFICATION_RANKS = ['kingdom', 'phylum', 'class', 'order', 'family', 'genus'];

// Image sizes served by GBIF's image cache (resized, always HTTPS).
const IMAGE_SIZES = { thumb: '200x', card: '400x', large: '800x' };

// At most this many photo lookups run at once for one page of results.
const PHOTO_LOOKUP_CONCURRENCY = 10;

/* ------------------------------------------------------------------ */
/* URL helpers                                                         */
/* ------------------------------------------------------------------ */

const speciesPageUrl = (key) => `${WEB}/species/${key}`;

/**
 * GBIF serves resized copies of occurrence images from its own cache, keyed by
 * the occurrence key and the MD5 of the original image URL. This gives small,
 * fast, HTTPS images even when the original is a multi-megabyte file or an
 * http:// URL that Chrome would block on our HTTPS page.
 */
function imageCacheUrl(occurrenceKey, identifier, size) {
  const md5 = crypto.createHash('md5').update(identifier).digest('hex');
  return `${API}/image/cache/${size}/occurrence/${occurrenceKey}/media/${md5}`;
}

/** Canonical (authorship-free) scientific name, with fallbacks for records that lack canonicalName. */
function canonicalNameOf(sp) {
  if (sp.canonicalName) return sp.canonicalName;
  if (sp.species) return sp.species;
  if (sp.scientificName && sp.authorship) return sp.scientificName.replace(sp.authorship.trim(), '').trim();
  return sp.scientificName || null;
}

/* ------------------------------------------------------------------ */
/* Normalizers                                                         */
/* ------------------------------------------------------------------ */

/** Convert a GBIF species record into the common result-card format (photo added later). */
function normalizeSpeciesSummary(sp) {
  return {
    id: `gbif-${sp.key}`,
    source: 'gbif',
    sourceId: String(sp.key),
    commonName: pickEnglishName(sp.vernacularNames) || null,
    scientificName: canonicalNameOf(sp),
    rank: sp.rank ? sp.rank.toLowerCase() : null,
    group: groupFromGbifClassification(sp),
    status: statusFromGbifThreatStatuses(sp.threatStatuses),
    sightings: null, // not included in GBIF search results
    family: sp.family || null,
    photoUrl: null,
    photoCredit: null,
  };
}

/** Credit line for an occurrence photo, e.g. "(c) Jane Doe (CC BY 4.0), via iNaturalist research-grade observations on GBIF". */
function photoCredit(media, occ = {}) {
  const who = media.creator || media.rightsHolder || occ.rightsHolder || occ.recordedBy || null;
  const license = licenseLabel(media.license || occ.license);
  const via = occ.datasetName || media.publisher || null;
  const publicDomain = license === 'CC0' || license === 'Public domain';

  let credit = who ? `${publicDomain ? '' : '(c) '}${who}` : 'Photo';
  if (license) credit += ` (${license})`;
  credit += via ? `, via ${via} on GBIF` : ', via GBIF';
  return credit;
}

/** First still image of an occurrence as { url, largeUrl, thumbUrl, credit }, or null. */
function occurrencePhoto(occ) {
  const media = (occ.media || []).find((m) => m && m.identifier && (!m.type || m.type === 'StillImage'));
  if (!media) return null;
  return {
    url: imageCacheUrl(occ.key, media.identifier, IMAGE_SIZES.card),
    largeUrl: imageCacheUrl(occ.key, media.identifier, IMAGE_SIZES.large),
    thumbUrl: imageCacheUrl(occ.key, media.identifier, IMAGE_SIZES.thumb),
    credit: photoCredit(media, occ),
  };
}

/** One sighting (occurrence) as a map point. */
function normalizeOccurrence(occ) {
  const lat = Number(occ.decimalLatitude);
  const lng = Number(occ.decimalLongitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;

  const placeParts = [occ.locality || occ.verbatimLocality, occ.stateProvince, occ.country].filter(Boolean);
  const uncertainty = toNumberOrNull(occ.coordinateUncertaintyInMeters);
  const photo = occurrencePhoto(occ);

  return {
    id: `gbif-occ-${occ.key}`,
    source: 'gbif',
    lat,
    lng,
    date: occ.eventDate ? String(occ.eventDate).slice(0, 10) : null,
    place: [...new Set(placeParts)].join(', ') || null,
    observer: occ.recordedBy || null,
    dataset: occ.datasetName || null,
    photoUrl: photo ? photo.thumbUrl : null,
    photoCredit: photo ? photo.credit : null,
    url: `${WEB}/occurrence/${occ.key}`,
    // GBIF has no "obscured" flag: treat withheld/generalized coordinates or an
    // uncertainty above 10 km as approximate.
    approximate: Boolean(occ.informationWithheld || occ.dataGeneralizations) || (uncertainty !== null && uncertainty > 10000),
    accuracyMeters: uncertainty,
  };
}

/* ------------------------------------------------------------------ */
/* API calls                                                           */
/* ------------------------------------------------------------------ */

/**
 * Search accepted species in the GBIF Backbone Taxonomy. Results have no photos
 * yet: call attachPhotos() on the page you are going to show.
 * @returns {{ total: number, results: object[] }}
 */
async function searchSpecies(query, { offset = 0, limit = 10 } = {}) {
  const url = buildUrl(`${API}/species/search`, {
    q: query,
    datasetKey: BACKBONE_DATASET_KEY,
    rank: 'SPECIES',
    status: 'ACCEPTED',
    limit,
    offset,
  });
  const data = await getJson(url);
  return {
    total: toNumberOrNull(data.count) || 0,
    results: (data.results || []).map(normalizeSpeciesSummary),
  };
}

/**
 * A representative photo for a species. GBIF's species media is sparse and
 * often contains journal figure plates, so we use the first sighting
 * (occurrence) that has a still image, which exists for most species.
 * @returns {Promise<{url, largeUrl, thumbUrl, credit} | null>}
 */
async function getSpeciesPhoto(key) {
  const url = buildUrl(`${API}/occurrence/search`, { taxonKey: key, mediaType: 'StillImage', limit: 1 });
  const data = await getJson(url, { timeoutMs: 6000 });
  const occ = (data.results || [])[0];
  return occ ? occurrencePhoto(occ) : null;
}

/**
 * Fill in photoUrl/photoCredit for a page of GBIF summaries (in parallel,
 * bounded). A failed lookup just leaves that result without a photo.
 */
async function attachPhotos(results) {
  return mapLimit(results, PHOTO_LOOKUP_CONCURRENCY, async (result) => {
    try {
      const photo = await getSpeciesPhoto(result.sourceId);
      return photo ? { ...result, photoUrl: photo.url, photoCredit: photo.credit } : result;
    } catch (err) {
      console.warn(`[gbif] photo lookup failed for ${result.sourceId}: ${err.message}`);
      return result;
    }
  });
}

/**
 * Common names grouped by language. English names are used for the main
 * common name; the rest feed the "Also known as" list.
 * @returns {{ englishName: string|null, otherLanguages: {language, code, names: string[]}[] }}
 */
async function getVernacularNames(key) {
  const data = await getJson(buildUrl(`${API}/species/${encodeURIComponent(key)}/vernacularNames`, { limit: 100 }));
  const entries = data.results || [];

  const byLanguage = new Map(); // code -> Map(lowercased name -> name as written)
  for (const v of entries) {
    const code = String(v.language || '').toLowerCase();
    const name = String(v.vernacularName || '').trim();
    if (!code || code === 'eng' || !name) continue;
    if (!byLanguage.has(code)) byLanguage.set(code, new Map());
    const names = byLanguage.get(code);
    if (!names.has(name.toLowerCase())) names.set(name.toLowerCase(), name);
  }

  const otherLanguages = [...byLanguage.entries()]
    .map(([code, names]) => ({ language: languageName(code) || code, code, names: [...names.values()] }))
    .sort((a, b) => a.language.localeCompare(b.language));

  return { englishName: pickEnglishName(entries), otherLanguages };
}

/**
 * Full details for one species, normalized for the detail view, including its
 * best English name and other-language names. Throws UpstreamError (404) when
 * the key does not exist.
 */
async function getSpecies(key) {
  const sp = await getJson(`${API}/species/${encodeURIComponent(key)}`);

  // Names are a nice-to-have: the details still load if this call fails.
  const names = await getVernacularNames(key).catch((err) => {
    console.warn(`[gbif] vernacular names failed for ${key}: ${err.message}`);
    return { englishName: null, otherLanguages: [] };
  });

  const classification = CLASSIFICATION_RANKS.filter((rank) => sp[rank]).map((rank) => ({
    rank,
    name: sp[rank],
    id: sp[`${rank}Key`] ? String(sp[`${rank}Key`]) : null,
  }));

  return {
    ...normalizeSpeciesSummary(sp),
    commonName: names.englishName || sp.vernacularName || null,
    scientificNameWithAuthorship: sp.scientificName || null,
    authorship: (sp.authorship || '').trim() || null,
    classification,
    genusKey: sp.genusKey ? String(sp.genusKey) : null,
    otherLanguageNames: names.otherLanguages,
    taxonomicStatus: sp.taxonomicStatus || null,
    acceptedKey: sp.acceptedKey ? String(sp.acceptedKey) : null,
    url: speciesPageUrl(sp.key),
  };
}

/**
 * IUCN Red List category as published through GBIF.
 * Returns null when the species is not evaluated or has no category.
 */
async function getIucnStatus(key) {
  try {
    const data = await getJson(`${API}/species/${encodeURIComponent(key)}/iucnRedListCategory`);
    return statusFromGbifCategory(data && data.category);
  } catch (err) {
    if (err.status === 404 || err.status === 204) return null; // no assessment
    throw err;
  }
}

/** Total number of GBIF occurrences (sightings) recorded for a species. */
async function getOccurrenceCount(key) {
  const data = await getJson(buildUrl(`${API}/occurrence/search`, { taxonKey: key, limit: 0 }));
  return toNumberOrNull(data.count) || 0;
}

/**
 * Species-level images (used as extra photos in the detail view). Only HTTPS
 * images are kept so the page never loads mixed content.
 */
async function getSpeciesMedia(key, { limit = 10 } = {}) {
  const data = await getJson(buildUrl(`${API}/species/${encodeURIComponent(key)}/media`, { limit }));
  return (data.results || [])
    .filter((m) => m.identifier && /^https:\/\//i.test(m.identifier) && (!m.type || m.type === 'StillImage'))
    .map((m) => ({
      url: m.identifier,
      largeUrl: m.identifier,
      thumbUrl: m.identifier,
      credit: photoCredit(m),
    }));
}

/**
 * Cross-reference helper: match a scientific name to a GBIF species key.
 * Only an EXACT match at species rank is accepted; a synonym resolves to its
 * accepted species.
 * @returns {Promise<{ key, scientificName, canonicalName } | null>}
 */
async function matchExactSpecies(scientificName) {
  const name = String(scientificName || '').trim();
  if (!name) return null;
  const m = await getJson(buildUrl(`${API}/species/match`, { name, strict: true }));
  if (m.matchType !== 'EXACT' || !m.usageKey || m.rank !== 'SPECIES') return null;

  const key = m.status === 'SYNONYM' && m.acceptedUsageKey ? m.acceptedUsageKey : m.usageKey;
  return { key: String(key), scientificName: m.scientificName || null, canonicalName: m.canonicalName || null };
}

/**
 * Other accepted species in the same genus (fallback for species that have no
 * iNaturalist match). Returns summaries with photos attached.
 */
async function getGenusSpecies(genusKey, { excludeKey = null, limit = 12 } = {}) {
  const data = await getJson(buildUrl(`${API}/species/${encodeURIComponent(genusKey)}/children`, { limit: 100 }));
  const species = (data.results || [])
    .filter((sp) => sp.rank === 'SPECIES' && sp.taxonomicStatus === 'ACCEPTED' && String(sp.key) !== String(excludeKey))
    .slice(0, limit)
    .map(normalizeSpeciesSummary);
  return attachPhotos(species);
}

/**
 * Sightings with coordinates (and no geospatial issues) as map points.
 * @returns {{ total: number, points: object[] }}
 */
async function getOccurrences(key, { limit = 100 } = {}) {
  const url = buildUrl(`${API}/occurrence/search`, {
    taxonKey: key,
    hasCoordinate: true,
    hasGeospatialIssue: false,
    mediaType: 'StillImage',
    limit,
  });
  const data = await getJson(url, { cacheTtlMs: 5 * 60 * 1000 });
  return {
    total: toNumberOrNull(data.count) || 0,
    points: (data.results || []).map(normalizeOccurrence).filter(Boolean),
  };
}

module.exports = {
  MAX_OFFSET,
  searchSpecies,
  attachPhotos,
  getSpeciesPhoto,
  getSpecies,
  getVernacularNames,
  getIucnStatus,
  getOccurrenceCount,
  getSpeciesMedia,
  matchExactSpecies,
  getGenusSpecies,
  getOccurrences,
  normalizeSpeciesSummary,
  speciesPageUrl,
};
