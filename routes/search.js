'use strict';

/**
 * GET /api/search — search iNaturalist and/or GBIF, normalize both into the
 * common format, merge, and paginate on the server.
 *
 * Query parameters:
 *   query     search text (required)
 *   page      page number, default 1
 *   source    inat | gbif | both, default both
 *   hasPhoto  true | false, default true (drop results without a photo)
 *
 * Pagination rules (assignment §2.5):
 *   - one source: 20 results per page from that source
 *   - both:       10 results from each source per page; total pages is the
 *                 larger of the two sources' page counts, so once one source
 *                 runs out, later pages show only the other one
 *   - hasPhoto filtering happens after fetching, so a page can be short
 *
 * If one source fails, the other source's results are still returned and the
 * `sources` field reports which one failed (Promise.allSettled).
 */

const express = require('express');
const inat = require('../services/inat');
const gbif = require('../services/gbif');

const router = express.Router();

const PAGE_SIZE_SINGLE_SOURCE = 20;
const PAGE_SIZE_PER_SOURCE_WHEN_BOTH = 10;
const MAX_QUERY_LENGTH = 100;
const VALID_SOURCES = ['both', 'inat', 'gbif'];

/* ------------------------------------------------------------------ */
/* Input validation                                                    */
/* ------------------------------------------------------------------ */

/** Express parses repeated params (?q=a&q=b) into arrays; we only accept single strings. */
const single = (value) => (Array.isArray(value) ? undefined : value);

/**
 * Validate and apply defaults to the query string.
 * @returns {{ params: object } | { error: string }}
 */
function parseSearchParams(rawQuery) {
  const query = String(single(rawQuery.query) ?? '').trim();
  if (!query) return { error: 'Please enter a species name to search.' };
  if (query.length > MAX_QUERY_LENGTH) {
    return { error: `Search text must be ${MAX_QUERY_LENGTH} characters or fewer.` };
  }

  const rawPage = single(rawQuery.page);
  let page = 1;
  if (rawPage !== undefined && rawPage !== '') {
    if (!/^\d{1,6}$/.test(String(rawPage)) || Number(rawPage) < 1) {
      return { error: 'page must be a positive whole number.' };
    }
    page = Number(rawPage);
  }

  const source = String(single(rawQuery.source) ?? 'both').toLowerCase() || 'both';
  if (!VALID_SOURCES.includes(source)) {
    return { error: 'source must be one of: inat, gbif, both.' };
  }

  const rawHasPhoto = String(single(rawQuery.hasPhoto) ?? 'true').toLowerCase();
  if (!['true', 'false', '1', '0', ''].includes(rawHasPhoto)) {
    return { error: 'hasPhoto must be true or false.' };
  }
  const hasPhoto = rawHasPhoto !== 'false' && rawHasPhoto !== '0';

  return { params: { query, page, source, hasPhoto } };
}

/* ------------------------------------------------------------------ */
/* Per-source page fetchers                                            */
/* ------------------------------------------------------------------ */

/** Number of pages a source has, capped at what its API lets us page through. */
const pageCount = (total, perPage, maxPages) => Math.min(Math.ceil(total / perPage), maxPages);

/** One page from iNaturalist: { total, totalPages, results }. */
async function fetchInatPage(query, page, perPage) {
  const maxPages = Math.floor(inat.MAX_RESULT_WINDOW / perPage);

  if (page > maxPages) {
    // Beyond iNaturalist's 10,000-result window the API returns 403. We still
    // need its total for "Page X of Y", so ask for page 1 (usually cached).
    const { total } = await inat.searchTaxa(query, { page: 1, perPage });
    return { total, totalPages: pageCount(total, perPage, maxPages), results: [] };
  }

  const { total, results } = await inat.searchTaxa(query, { page, perPage });
  return { total, totalPages: pageCount(total, perPage, maxPages), results };
}

/** One page from GBIF, with photos looked up for the species on this page. */
async function fetchGbifPage(query, page, perPage) {
  const maxPages = Math.floor(gbif.MAX_OFFSET / perPage) + 1;

  if (page > maxPages) {
    const { total } = await gbif.searchSpecies(query, { offset: 0, limit: perPage });
    return { total, totalPages: pageCount(total, perPage, maxPages), results: [] };
  }

  const { total, results } = await gbif.searchSpecies(query, { offset: (page - 1) * perPage, limit: perPage });
  return {
    total,
    totalPages: pageCount(total, perPage, maxPages),
    // GBIF search results carry no images; find one per species on this page only.
    results: await gbif.attachPhotos(results),
  };
}

const FETCHERS = { inat: fetchInatPage, gbif: fetchGbifPage };

/* ------------------------------------------------------------------ */
/* Route                                                               */
/* ------------------------------------------------------------------ */

router.get('/', async (req, res) => {
  const parsed = parseSearchParams(req.query);
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  const { query, page, source, hasPhoto } = parsed.params;

  const selected = source === 'both' ? ['inat', 'gbif'] : [source];
  const perPage = source === 'both' ? PAGE_SIZE_PER_SOURCE_WHEN_BOTH : PAGE_SIZE_SINGLE_SOURCE;

  // Query the selected sources in parallel; one failing must not sink the other.
  const outcomes = await Promise.allSettled(selected.map((name) => FETCHERS[name](query, page, perPage)));

  const sources = { inat: 'skipped', gbif: 'skipped' };
  const perSource = {};
  const results = [];
  let totalPages = 0;
  let totalResults = 0;

  selected.forEach((name, i) => {
    const outcome = outcomes[i];
    if (outcome.status === 'rejected') {
      sources[name] = 'error';
      console.warn(`[search] ${name} failed for "${query}" page ${page}: ${outcome.reason && outcome.reason.message}`);
      return;
    }

    sources[name] = 'ok';
    const { total, totalPages: sourcePages, results: sourceResults } = outcome.value;
    const kept = hasPhoto ? sourceResults.filter((r) => r.photoUrl) : sourceResults;

    results.push(...kept); // iNaturalist results first, then GBIF
    totalResults += total;
    totalPages = Math.max(totalPages, sourcePages);
    perSource[name] = { totalResults: total, totalPages: sourcePages, returned: kept.length };
  });

  if (selected.every((name) => sources[name] === 'error')) {
    return res.status(502).json({
      error: 'Species search is temporarily unavailable. Please try again in a moment.',
      sources,
    });
  }

  res.json({
    query,
    source,
    hasPhoto,
    results,
    pagination: {
      currentPage: page,
      totalPages,
      totalResults,
      hasNext: page < totalPages,
      hasPrevious: page > 1,
      pageSize: perPage, // per source
      perSource,
    },
    sources,
  });
});

module.exports = router;
