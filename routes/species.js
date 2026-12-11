'use strict';

/**
 * Species routes.
 *
 *   GET /api/species/:source/:id   combined details from iNaturalist and GBIF
 *
 * :source is inat or gbif; :id is that source's numeric ID (iNaturalist taxon
 * ID or GBIF species key). The sightings and related-species routes will be
 * added to this router.
 */

const express = require('express');
const { getSpeciesDetail, SpeciesNotFoundError } = require('../services/species');
const { UpstreamError } = require('../services/http');

const router = express.Router();

const SOURCE_LABELS = { inat: 'iNaturalist', gbif: 'GBIF' };
const ID_PATTERN = /^[1-9]\d{0,9}$/; // positive whole number, no leading zeros

/**
 * Validate :source and :id. Responds with 400 and returns null when invalid.
 * @returns {{ source: string, id: string } | null}
 */
function validateParams(req, res) {
  const { source, id } = req.params;
  if (!SOURCE_LABELS[source]) {
    res.status(400).json({ error: 'source must be inat or gbif.' });
    return null;
  }
  if (!ID_PATTERN.test(id)) {
    res.status(400).json({ error: 'id must be a positive whole number.' });
    return null;
  }
  return { source, id };
}

/** Map service errors to responses: 404 for a missing species, 502 when the source is down. */
function sendServiceError(err, res, source) {
  if (err instanceof SpeciesNotFoundError) {
    return res.status(404).json({ error: `No ${SOURCE_LABELS[source]} species with this ID was found.` });
  }
  if (err instanceof UpstreamError) {
    console.warn(`[species] ${SOURCE_LABELS[source]} unavailable: ${err.message}`);
    return res.status(502).json({ error: `${SOURCE_LABELS[source]} is unavailable right now. Please try again in a moment.` });
  }
  throw err; // anything else is a bug: let the central error handler log it and answer 500
}

router.get('/:source/:id', async (req, res) => {
  const params = validateParams(req, res);
  if (!params) return;
  try {
    res.json(await getSpeciesDetail(params.source, params.id));
  } catch (err) {
    sendServiceError(err, res, params.source);
  }
});

module.exports = router;
