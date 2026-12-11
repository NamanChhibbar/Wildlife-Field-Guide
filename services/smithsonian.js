'use strict';

/**
 * Smithsonian Open Access API client (https://edan.si.edu/openaccess/apidocs/).
 *
 * Needs a free api.data.gov key in the SI_API_KEY environment variable. The
 * key is added here, on the server, and never reaches the browser; http.js
 * redacts it from every log line and error message.
 *
 * Specimen records are messy: every "freetext" field is an array of
 * { label, content } entries, a field can hold unrelated labels (freetext.name
 * has "Collector" next to "Microhabitat Description"), many records lack most
 * fields, and some values are placeholders such as "x" or "[Not Stated]". The
 * normalizer below picks entries by label and turns placeholders into null.
 */

const config = require('../config');
const { getJson, buildUrl } = require('./http');
const { toNumberOrNull } = require('./normalize');

const API = 'https://api.si.edu/openaccess/api/v1.0';
const ROWS_REQUESTED = 30; // then keep NMNH rows only
const MAX_SPECIMENS = 8;
const CACHE_TTL_MS = 60 * 60 * 1000; // museum records rarely change; saves the 1,000/hour key quota

/** Thrown when SI_API_KEY is not set (a server configuration problem, not the user's). */
class SmithsonianConfigError extends Error {
  constructor() {
    super('SI_API_KEY is not set');
    this.name = 'SmithsonianConfigError';
  }
}

/* ------------------------------------------------------------------ */
/* Value cleaning                                                      */
/* ------------------------------------------------------------------ */

// Values that mean "no data": x, -, ?, n/a, none, unknown, "Collector unknown", [Not Stated], …
const PLACEHOLDER =
  /^\[?\s*(?:x+|-+|—|\?+|n\/?a|none|null|unknown|(?:collector|date|locality)\s+unknown|unknown\s+(?:collector|date|locality)|not\s+(?:stated|recorded|given))\s*\]?\.?$/i;

/** Trimmed, whitespace-collapsed text, or null for empty values and placeholders. */
function clean(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).replace(/\s+/g, ' ').trim();
  return text && !PLACEHOLDER.test(text) ? text : null;
}

/** "[Not Stated], Grenada" -> "Grenada": drop placeholder parts of a comma-separated place. */
function cleanPlace(value) {
  const text = clean(value);
  if (!text) return null;
  return clean(text.split(',').map(clean).filter(Boolean).join(', '));
}

/**
 * Content of the first freetext entry whose label matches `labelPattern` and
 * whose value is not a placeholder. With `anyLabel`, fall back to the first
 * meaningful entry whatever its label.
 */
function pick(entries, labelPattern = null, { anyLabel = !labelPattern } = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const meaningful = list.filter((e) => e && clean(e.content));
  const match = labelPattern ? meaningful.find((e) => labelPattern.test(String(e.label || ''))) : null;
  const chosen = match || (anyLabel ? meaningful[0] : null);
  return chosen ? clean(chosen.content) : null;
}

/** The first identifier with its label, e.g. { label: 'USNM Number', value: '637381' }. */
function firstIdentifier(entries) {
  const entry = (Array.isArray(entries) ? entries : []).find((e) => e && clean(e.content));
  return entry ? { label: clean(entry.label) || 'Identifier', value: clean(entry.content) } : null;
}

/** https version of a URL (n2t.net and ids.si.edu both serve https), or null if it is not a web URL. */
function httpsUrl(url) {
  const text = clean(url);
  if (!text || !/^https?:\/\//i.test(text)) return null;
  return text.replace(/^http:\/\/(n2t\.net|ids\.si\.edu)\//i, 'https://$1/');
}

/**
 * First image of a record as { thumbnailUrl, credit }, or null. Smithsonian
 * thumbnails are 90 px; the image service returns any size, so ask for 300 px.
 */
function firstImage(onlineMedia) {
  const media = ((onlineMedia && onlineMedia.media) || []).find(
    (m) => m && (!m.type || /image/i.test(m.type)) && httpsUrl(m.thumbnail || m.content)
  );
  if (!media) return null;
  const thumbnail = httpsUrl(media.thumbnail || media.content).replace(/(\/deliveryService\/id\/[^?]+)\/\d+$/, '$1/300');
  const access = media.usage && clean(media.usage.access);
  return { thumbnailUrl: thumbnail, credit: `Smithsonian NMNH${access ? ` (${access})` : ''}` };
}

/* ------------------------------------------------------------------ */
/* Normalizer                                                          */
/* ------------------------------------------------------------------ */

/** One Smithsonian search row as a specimen card. Missing values are null. */
function normalizeSpecimen(row) {
  const content = (row && row.content) || {};
  const dnr = content.descriptiveNonRepeating || {};
  const ft = content.freetext || {};
  const image = firstImage(dnr.online_media);

  return {
    id: clean(row.id) || clean(dnr.record_ID),
    title: clean(row.title) || clean(dnr.title) || 'Untitled record',
    unitCode: clean(row.unitCode),
    date: pick(ft.date, /collect/i, { anyLabel: true }),
    collector: pick(ft.name, /collector/i), // other "name" labels are habitats, regions, expeditions
    place: cleanPlace(pick(ft.place, /place/i, { anyLabel: true })),
    department: pick(ft.dataSource),
    preparation: pick(ft.physicalDescription, /^prep(aration)?$/i), // not Sex/Stage/Weight/"Prep Count"
    identifier: firstIdentifier(ft.identifier),
    thumbnailUrl: image ? image.thumbnailUrl : null,
    imageCredit: image ? image.credit : null,
    recordUrl: httpsUrl(dnr.record_link) || httpsUrl(dnr.guid),
  };
}

/* ------------------------------------------------------------------ */
/* API call                                                            */
/* ------------------------------------------------------------------ */

/**
 * Specimens from the National Museum of Natural History for a scientific name:
 * search the science & technology category for the quoted name, keep rows
 * whose unitCode starts with NMNH, and return 8 of them.
 *
 * Specimen records with an image come first (otherwise the API's order is
 * kept): most records have no image, and the API often lists the imaged ones
 * later (for "Eschscholzia californica" they are rows 14-30), so taking the
 * first 8 as-is would show no thumbnails even when the museum has them.
 * Only records that also name a department are moved up: that skips teaching
 * objects (e.g. the NMNHEDUCATION "Monarch" image) that have no specimen data.
 * @returns {Promise<{ name: string, totalRecords: number, specimens: object[] }>}
 */
async function searchSpecimens(scientificName) {
  if (!config.SI_API_KEY) throw new SmithsonianConfigError();

  const name = String(scientificName).replace(/"/g, '').trim();
  const url = buildUrl(`${API}/category/science_technology/search`, {
    q: `"${name}"`,
    rows: ROWS_REQUESTED,
    api_key: config.SI_API_KEY,
  });
  const data = await getJson(url, { timeoutMs: 10000, cacheTtlMs: CACHE_TTL_MS });
  const response = (data && data.response) || {};

  const nmnh = (response.rows || []).filter((row) => row && /^NMNH/i.test(row.unitCode || '')).map(normalizeSpecimen);
  const featured = (s) => Boolean(s.thumbnailUrl && s.department);
  const specimens = [...nmnh.filter(featured), ...nmnh.filter((s) => !featured(s))].slice(0, MAX_SPECIMENS);

  return { name, totalRecords: toNumberOrNull(response.rowCount) || 0, specimens };
}

module.exports = { searchSpecimens, normalizeSpecimen, SmithsonianConfigError };
