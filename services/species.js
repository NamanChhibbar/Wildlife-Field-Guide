'use strict';

/**
 * Species details from both sources, combined into one record.
 *
 * The user opens a species from either iNaturalist or GBIF. We load that
 * record, find the same species in the other source by its scientific name
 * (assignment §2.5), and merge the two:
 *
 *   iNaturalist -> GBIF   GBIF name matching; accepted only when matchType is EXACT
 *   GBIF -> iNaturalist   iNaturalist taxa search; accepted only on an exact name match
 *
 * What comes from where:
 *   classification, photos, summary   iNaturalist (GBIF classification/photo as fallback)
 *   conservation status               GBIF's IUCN category first, then iNaturalist's status
 *   "Also known as" names             GBIF and iNaturalist, merged by language
 *   sightings, links                  both
 *
 * The other source is optional: if it has no match, or is down, the details
 * still load and `records.<source>.status` says why its data is missing.
 */

const inat = require('./inat');
const gbif = require('./gbif');
const { groupNamesByLanguage, flattenNameGroups } = require('./normalize');

/** Max photos sent to the detail view (main photo + thumbnails). */
const MAX_PHOTOS = 8;

/** Thrown when the requested record does not exist in its source. */
class SpeciesNotFoundError extends Error {
  constructor(source, id) {
    super(`${source} species ${id} not found`);
    this.name = 'SpeciesNotFoundError';
    this.status = 404;
  }
}

/** Status of one source's record in the combined result. */
const RECORD = { OK: 'ok', NOT_FOUND: 'not_found', ERROR: 'error' };

/** 404 from iNaturalist (missing taxon) or 400/404 from GBIF (unknown or out-of-range key). */
const isNotFound = (err) => err && (err.status === 404 || err.status === 400);

/** Run a promise for optional data: resolve to `fallback` instead of rejecting (and log why). */
async function optional(promise, label, fallback = null) {
  try {
    return await promise;
  } catch (err) {
    console.warn(`[species] ${label} failed: ${err.message}`);
    return fallback;
  }
}

/* ------------------------------------------------------------------ */
/* Loading                                                             */
/* ------------------------------------------------------------------ */

/**
 * Load the requested record plus its cross-referenced record in the other
 * source. With `extras` (the detail view), also the GBIF IUCN category,
 * occurrence count, and a fallback photo; the sightings and related-species
 * routes only need the two records' IDs, so they skip those. Every upstream
 * call is cached, so after the detail view these lookups are nearly free.
 * Throws SpeciesNotFoundError or the upstream error when the requested record
 * itself cannot be loaded.
 */
async function loadRecords(source, id, { extras = true } = {}) {
  return source === 'inat' ? loadFromInat(id, extras) : loadFromGbif(id, extras);
}

/** Resolve that does nothing when the extras are not wanted. */
const skipped = () => Promise.resolve(null);

async function loadFromInat(id, extras) {
  let taxon;
  try {
    taxon = await inat.getTaxon(id);
  } catch (err) {
    if (isNotFound(err)) throw new SpeciesNotFoundError('inat', id);
    throw err;
  }

  const result = { taxon, species: null, iucn: null, gbifCount: null, gbifPhoto: null };
  const records = { inat: { status: RECORD.OK, id: taxon.sourceId }, gbif: { status: RECORD.NOT_FOUND, id: null } };

  // Cross-reference: exact GBIF name match (kingdom as a hint against homonyms).
  const kingdom = (taxon.classification.find((c) => c.rank === 'kingdom') || {}).name || null;
  let match;
  try {
    match = await gbif.matchExactSpecies(taxon.scientificName, { kingdom });
  } catch (err) {
    console.warn(`[species] GBIF match failed for "${taxon.scientificName}": ${err.message}`);
    records.gbif.status = RECORD.ERROR;
  }

  if (match) {
    records.gbif.id = match.key;
    const [species, iucn, count] = await Promise.allSettled([
      gbif.getSpecies(match.key),
      extras ? gbif.getIucnStatus(match.key) : skipped(),
      extras ? gbif.getOccurrenceCount(match.key) : skipped(),
    ]);
    if (species.status === 'fulfilled') {
      result.species = species.value;
      records.gbif.status = RECORD.OK;
    } else {
      console.warn(`[species] GBIF species ${match.key} failed: ${species.reason.message}`);
      records.gbif.status = RECORD.ERROR;
    }
    result.iucn = iucn.status === 'fulfilled' ? iucn.value : null;
    result.gbifCount = count.status === 'fulfilled' ? count.value : null;

    // iNaturalist taxa nearly always have photos; if this one has none, borrow a GBIF one.
    if (extras && taxon.photos.length === 0) result.gbifPhoto = await optional(gbif.getSpeciesPhoto(match.key), 'GBIF photo');
  }

  return { ...result, records };
}

async function loadFromGbif(key, extras) {
  const [speciesResult, iucn, count] = await Promise.allSettled([
    gbif.getSpecies(key),
    extras ? gbif.getIucnStatus(key) : skipped(),
    extras ? gbif.getOccurrenceCount(key) : skipped(),
  ]);
  if (speciesResult.status === 'rejected') {
    if (isNotFound(speciesResult.reason)) throw new SpeciesNotFoundError('gbif', key);
    throw speciesResult.reason;
  }
  const species = speciesResult.value;

  const result = {
    taxon: null,
    species,
    iucn: iucn.status === 'fulfilled' ? iucn.value : null,
    gbifCount: count.status === 'fulfilled' ? count.value : null,
    gbifPhoto: null,
  };
  const records = { inat: { status: RECORD.NOT_FOUND, id: null }, gbif: { status: RECORD.OK, id: species.sourceId } };

  // Cross-reference: iNaturalist taxon with exactly the same scientific name.
  try {
    const match = await inat.findExactSpecies(species.scientificName);
    if (match) {
      records.inat.id = match.sourceId;
      result.taxon = await inat.getTaxon(match.sourceId);
      records.inat.status = RECORD.OK;
    }
  } catch (err) {
    console.warn(`[species] iNaturalist cross-reference failed for "${species.scientificName}": ${err.message}`);
    records.inat.status = RECORD.ERROR;
  }

  if (extras && (!result.taxon || result.taxon.photos.length === 0)) {
    result.gbifPhoto = await optional(gbif.getSpeciesPhoto(key), 'GBIF photo');
  }

  return { ...result, records };
}

/* ------------------------------------------------------------------ */
/* Merging                                                             */
/* ------------------------------------------------------------------ */

/**
 * Combined species details for the detail view.
 * @param {'inat'|'gbif'} source  the source the user opened the species from
 * @param {string} id             that source's ID
 */
async function getSpeciesDetail(source, id) {
  const { taxon, species, iucn, gbifCount, gbifPhoto, records } = await loadRecords(source, id);
  const primary = source === 'inat' ? taxon : species;
  const other = source === 'inat' ? species : taxon;

  const photos = [
    ...(taxon ? taxon.photos.map((p) => ({ ...p, source: 'inat' })) : []),
    ...(gbifPhoto ? [{ ...gbifPhoto, source: 'gbif' }] : []),
  ].slice(0, MAX_PHOTOS);

  const scientificName = primary.scientificName;
  const otherNames = groupNamesByLanguage(
    [...flattenNameGroups(species && species.otherLanguageNames), ...flattenNameGroups(taxon && taxon.otherNames)],
    { exclude: [scientificName] }
  );

  return {
    // Identity: always the record the user opened (this is what the Life List saves).
    id: primary.id,
    source,
    sourceId: primary.sourceId,

    commonName: primary.commonName || (other && other.commonName) || null,
    scientificName,
    scientificNameWithAuthorship: (species && species.scientificNameWithAuthorship) || scientificName,
    authorship: (species && species.authorship) || null,
    rank: primary.rank || (other && other.rank) || null,
    group: primary.group || (other && other.group) || null,
    extinct: Boolean(taxon && taxon.extinct),

    // GBIF's IUCN Red List category is the primary status; iNaturalist's is the fallback.
    status: iucn || (taxon && taxon.status) || (species && species.status) || null,

    classification: ((taxon && taxon.classification.length ? taxon.classification : species && species.classification) || [])
      .map(({ rank, name }) => ({ rank, name })),

    photos,
    // Card-format fields (used when the species is saved to the Life List).
    photoUrl: photos.length ? photos[0].url : null,
    photoCredit: photos.length ? photos[0].credit : null,

    summary: (taxon && taxon.summary) || null,
    summarySource: taxon && taxon.summary
      ? taxon.wikipediaUrl
        ? { name: 'Wikipedia', url: taxon.wikipediaUrl }
        : { name: 'iNaturalist', url: taxon.url }
      : null,
    otherNames,

    sightings: {
      inat: taxon ? taxon.sightings : null,
      gbif: records.gbif.id ? gbifCount : null,
    },
    links: {
      inat: taxon ? taxon.url : records.inat.id ? inat.taxonPageUrl(records.inat.id) : null,
      gbif: records.gbif.id ? gbif.speciesPageUrl(records.gbif.id) : null,
    },

    // Which records were found (status ok | not_found | error) and their IDs,
    // plus genus IDs for the Related Species tab.
    records: {
      inat: { ...records.inat, genusId: (taxon && taxon.genusId) || null },
      gbif: { ...records.gbif, genusId: (species && species.genusKey) || null },
    },
  };
}

/* ------------------------------------------------------------------ */
/* Sightings and related species                                       */
/* ------------------------------------------------------------------ */

/** Thrown when every source that has this species failed (routes answer 502). */
class AllSourcesFailedError extends Error {
  constructor(what) {
    super(`${what} could not be loaded from any source`);
    this.name = 'AllSourcesFailedError';
  }
}

/**
 * Sighting points for the map: up to 100 recent iNaturalist observations and
 * up to 100 GBIF occurrences, each source reported separately:
 *   { scientificName, inat: { status, total, points }, gbif: { status, total, points } }
 * status is ok, not_found (no matching species in that source), or error.
 */
async function getSightings(source, id) {
  const { taxon, species, records } = await loadRecords(source, id, { extras: false });

  const fetchers = {
    inat: () => inat.getObservations(records.inat.id, { limit: 100 }),
    gbif: () => gbif.getOccurrences(records.gbif.id, { limit: 100 }),
  };

  const result = { scientificName: (source === 'inat' ? taxon : species).scientificName };
  await Promise.all(
    Object.keys(fetchers).map(async (s) => {
      const record = records[s];
      if (record.status !== RECORD.OK || !record.id) {
        result[s] = { status: record.status, total: null, points: [] };
        return;
      }
      try {
        const { total, points } = await fetchers[s]();
        result[s] = { status: RECORD.OK, total, points };
      } catch (err) {
        console.warn(`[species] ${s} sightings failed for ${record.id}: ${err.message}`);
        result[s] = { status: RECORD.ERROR, total: null, points: [] };
      }
    })
  );

  if (result.inat.status !== RECORD.OK && result.gbif.status !== RECORD.OK) {
    throw new AllSourcesFailedError('Sightings');
  }
  return result;
}

/**
 * Up to 12 other species in the same genus, as cards in the common format.
 * iNaturalist is used first (photos, ordered by number of observations); GBIF's
 * genus children are the fallback when there is no iNaturalist genus or it fails.
 * @returns {{ genus: string|null, source: 'inat'|'gbif'|null, results: object[] }}
 */
async function getRelatedSpecies(source, id, { limit = 12 } = {}) {
  const { taxon, species, records } = await loadRecords(source, id, { extras: false });
  const genusName = (record) => ((record && record.classification.find((c) => c.rank === 'genus')) || {}).name || null;

  let inatFailed = false;
  if (taxon && taxon.genusId) {
    try {
      const results = await inat.getGenusSpecies(taxon.genusId, { excludeId: records.inat.id, limit });
      // Only species in its genus on iNaturalist: GBIF's backbone may list more.
      if (results.length > 0 || !(species && species.genusKey)) return { genus: genusName(taxon), source: 'inat', results };
    } catch (err) {
      console.warn(`[species] iNaturalist related species failed for genus ${taxon.genusId}: ${err.message}`);
      inatFailed = true;
    }
  }

  if (species && species.genusKey) {
    try {
      const genus = genusName(species);
      // GBIF's backbone sometimes files a species under a genus it has not been renamed into
      // (e.g. "Lutra reevei" under Enhydra); keep only names that start with the genus.
      const results = (await gbif.getGenusSpecies(species.genusKey, { excludeKey: records.gbif.id, limit: limit + 4 }))
        .filter((r) => !genus || (r.scientificName || '').startsWith(`${genus} `))
        .slice(0, limit);
      return { genus, source: 'gbif', results };
    } catch (err) {
      console.warn(`[species] GBIF related species failed for genus ${species.genusKey}: ${err.message}`);
      throw new AllSourcesFailedError('Related species');
    }
  }

  if (inatFailed) throw new AllSourcesFailedError('Related species');
  return { genus: genusName(taxon) || genusName(species), source: null, results: [] };
}

module.exports = { getSpeciesDetail, getSightings, getRelatedSpecies, SpeciesNotFoundError, AllSourcesFailedError };
