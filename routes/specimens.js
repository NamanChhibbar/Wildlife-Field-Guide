'use strict';

/**
 * GET /api/specimens?name=<scientific name>
 *
 * Up to 8 specimen records from the Smithsonian National Museum of Natural
 * History for a scientific name. The Smithsonian API key is added on the
 * server (services/smithsonian.js) and never sent to the browser.
 */

const express = require('express');
const { searchSpecimens, SmithsonianConfigError } = require('../services/smithsonian');
const { UpstreamError } = require('../services/http');

const router = express.Router();

const MAX_NAME_LENGTH = 120;
// Scientific names: letters (any script), spaces, and . - ' × (hybrids, e.g. "Quercus × bebbiana").
const NAME_PATTERN = /^[\p{L}\p{M}][\p{L}\p{M} .'×-]*$/u;

router.get('/', async (req, res) => {
  const raw = req.query.name;
  const name = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
  if (!name) return res.status(400).json({ error: 'name (a scientific name) is required.' });
  if (name.length > MAX_NAME_LENGTH) {
    return res.status(400).json({ error: `name must be ${MAX_NAME_LENGTH} characters or fewer.` });
  }
  if (!NAME_PATTERN.test(name)) {
    return res.status(400).json({ error: 'name may only contain letters, spaces, and . - \' ×' });
  }

  try {
    res.json(await searchSpecimens(name));
  } catch (err) {
    if (err instanceof SmithsonianConfigError) {
      console.error('[specimens] SI_API_KEY is not set; museum specimens are unavailable.');
      return res.status(503).json({ error: 'Museum specimens are not available on this server right now.' });
    }
    if (err instanceof UpstreamError) {
      console.warn(`[specimens] Smithsonian request failed: ${err.message}`);
      return res.status(502).json({ error: 'The Smithsonian collections are unavailable right now. Please try again in a moment.' });
    }
    throw err;
  }
});

module.exports = router;
