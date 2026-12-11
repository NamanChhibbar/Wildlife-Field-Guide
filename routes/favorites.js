'use strict';

/**
 * Member Life List routes. All require a signed-in session (401 otherwise).
 *
 *   GET    /api/favorites          { items, limit }           newest first; limit = most species allowed
 *   POST   /api/favorites          one item -> 201 { item }   (200 if already saved, 409 if the list is full)
 *   DELETE /api/favorites/:id      204                        id = "inat-48662" / "gbif-5133088"
 *   POST   /api/favorites/merge    { items: [...] } -> { added, skipped, items, limit }
 *
 * Items are re-validated here exactly like js/lifelist.js does in the browser:
 * the request body is never trusted.
 */

const express = require('express');
const db = require('../services/db');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();
router.use(requireAuth);

const ITEM_ID = /^(inat|gbif)-([1-9]\d{0,9})$/;
const MAX_MERGE_ITEMS = 50; // a guest list holds 10; leave room, but bound the request

/** Trimmed, length-limited string, or null. */
function text(value, max) {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null;
}

/**
 * A clean Life List item from untrusted input, or null if it is not valid.
 * The id must match source + sourceId; only https photo URLs are kept.
 */
function parseItem(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id : `${raw.source}-${raw.sourceId}`;
  const match = ITEM_ID.exec(id);
  if (!match || raw.source !== match[1] || String(raw.sourceId) !== match[2]) return null;

  const photoUrl = typeof raw.photoUrl === 'string' && /^https:\/\//i.test(raw.photoUrl) ? raw.photoUrl.slice(0, 2000) : null;
  return {
    id,
    source: match[1],
    sourceId: match[2],
    commonName: text(raw.commonName, 200),
    scientificName: text(raw.scientificName, 200),
    rank: text(raw.rank, 40),
    group: text(raw.group, 60),
    photoUrl,
    photoCredit: photoUrl ? text(raw.photoCredit, 500) : null,
    addedAt: typeof raw.addedAt === 'string' ? raw.addedAt.slice(0, 40) : null, // used only by merge
  };
}

router.get('/', async (req, res) => {
  res.json({ items: await db.listFavorites(req.user.usernameLower), limit: db.MAX_FAVORITES });
});

router.post('/', async (req, res) => {
  const item = parseItem(req.body);
  if (!item) return res.status(400).json({ error: 'That species could not be saved (invalid data).' });
  try {
    const { item: saved, created } = await db.addFavorite(req.user.usernameLower, item);
    res.status(created ? 201 : 200).json({ item: saved });
  } catch (err) {
    if (err instanceof db.FavoritesFullError) return res.status(409).json({ error: err.message });
    throw err;
  }
});

router.post('/merge', async (req, res) => {
  const rawItems = req.body && req.body.items;
  if (!Array.isArray(rawItems)) return res.status(400).json({ error: 'items must be an array.' });
  if (rawItems.length > MAX_MERGE_ITEMS) {
    return res.status(400).json({ error: `At most ${MAX_MERGE_ITEMS} species can be merged at once.` });
  }

  // Invalid entries (e.g. a hand-edited localStorage) are skipped rather than failing the sign-in.
  const seen = new Set();
  const items = rawItems.map(parseItem).filter((item) => item && !seen.has(item.id) && seen.add(item.id));
  res.json({ ...(await db.mergeFavorites(req.user.usernameLower, items)), limit: db.MAX_FAVORITES });
});

router.delete('/:id', async (req, res) => {
  if (!ITEM_ID.test(req.params.id)) return res.status(400).json({ error: 'Invalid Life List id.' });
  await db.removeFavorite(req.user.usernameLower, req.params.id);
  res.status(204).end();
});

module.exports = router;
