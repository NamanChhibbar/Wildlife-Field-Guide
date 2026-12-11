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
 * Load the requested record plus its cross-referenced record and the extra
 * GBIF data (IUCN category, occurrence count). Throws SpeciesNotFoundError or
 * the upstream error when the requested record itself cannot be loaded.
 */
async function loadRecords(source, id) {
  return source === 'inat' ? loadFromInat(id) : loadFromGbif(id);
}

async function loadFromInat(id) {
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
      gbif.getIucnStatus(match.key),
      gbif.getOccurrenceCount(match.key),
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
    if (taxon.photos.length === 0) result.gbifPhoto = await optional(gbif.getSpeciesPhoto(match.key), 'GBIF photo');
  }

  return { ...result, records };
}

async function loadFromGbif(key) {
  const [speciesResult, iucn, count] = await Promise.allSettled([
    gbif.getSpecies(key),
    gbif.getIucnStatus(key),
    gbif.getOccurrenceCount(key),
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

  if (!result.taxon || result.taxon.photos.length === 0) {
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

module.exports = { getSpeciesDetail, SpeciesNotFoundError };
