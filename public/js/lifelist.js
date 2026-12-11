/**
 * Life List: one module with the same functions for both tiers (assignment §2.3).
 *
 *   guest    browser localStorage, at most 10 species, this browser only
 *   member   Cloud Firestore through the server's /api/favorites, no limit
 *
 * Reads (getAll, has, count, isFull, …) are synchronous and come from an
 * in-memory copy of the list; writes (add, remove) are async because the member
 * tier goes over the network. The rest of the frontend never needs to know
 * which tier is active: it calls these functions and re-renders in onChange().
 *
 * The sign-in code switches tiers with useMemberList() / useGuestList().
 */

import { getFavorites, addFavorite, removeFavorite } from './api.js';

export const GUEST_LIMIT = 10;
const STORAGE_KEY = 'wildlifeFieldGuide.lifeList';

/** Error with a machine-readable code: LIMIT, INVALID, STORAGE, AUTH, NETWORK, SERVER. */
export class LifeListError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'LifeListError';
    this.code = code;
  }
}

const state = {
  tier: 'guest', // 'guest' | 'member'
  items: [], // newest first
  generation: 0, // bumped on every tier switch, so late responses for the old tier are dropped
  pending: new Set(), // ids with an add/remove in flight
};
const listeners = new Set();

/* ------------------------------------------------------------------ */
/* Items                                                               */
/* ------------------------------------------------------------------ */

const ITEM_ID = /^(inat|gbif)-([1-9]\d{0,9})$/;

/**
 * The fields saved for a species: enough to draw its Life List card and link
 * to its detail view. Accepts a detail-view record or a search-result card.
 */
export function toLifeListItem(species) {
  return {
    id: species.id || `${species.source}-${species.sourceId}`,
    source: species.source,
    sourceId: String(species.sourceId),
    commonName: species.commonName ?? null,
    scientificName: species.scientificName ?? null,
    rank: species.rank ?? null,
    group: species.group ?? null,
    photoUrl: species.photoUrl ?? null,
    photoCredit: species.photoCredit ?? null,
    addedAt: new Date().toISOString(),
  };
}

/**
 * Validate an item read from localStorage or the server. Returns a clean copy
 * or null. localStorage can be edited by hand, so nothing is trusted: the ID
 * must match its source, text is trimmed and length-limited, and only https
 * photo URLs are kept.
 */
function sanitizeItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' ? raw.id : `${raw.source}-${raw.sourceId}`;
  const match = ITEM_ID.exec(id);
  if (!match || raw.source !== match[1] || String(raw.sourceId) !== match[2]) return null;

  const text = (value, max) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null);
  const photoUrl = typeof raw.photoUrl === 'string' && /^https:\/\//i.test(raw.photoUrl) ? raw.photoUrl.slice(0, 2000) : null;
  const addedAt = typeof raw.addedAt === 'string' && !Number.isNaN(Date.parse(raw.addedAt)) ? raw.addedAt : new Date(0).toISOString();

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
    addedAt,
  };
}

/** Clean, de-duplicated, newest first. */
function cleanList(rawItems) {
  const seen = new Set();
  const items = [];
  for (const raw of Array.isArray(rawItems) ? rawItems : []) {
    const item = sanitizeItem(raw);
    if (item && !seen.has(item.id)) {
      seen.add(item.id);
      items.push(item);
    }
  }
  return items.sort((a, b) => Date.parse(b.addedAt) - Date.parse(a.addedAt));
}

/* ------------------------------------------------------------------ */
/* Guest storage (localStorage)                                        */
/* ------------------------------------------------------------------ */

/** The guest list in localStorage; [] if missing, unreadable, or corrupt. */
function readGuestItems() {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    return raw ? cleanList(JSON.parse(raw)).slice(0, GUEST_LIMIT) : [];
  } catch {
    return [];
  }
}

function writeGuestItems(items) {
  try {
    if (items.length > 0) window.localStorage.setItem(STORAGE_KEY, JSON.stringify(items));
    else window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Storage disabled (some private modes) or full.
    throw new LifeListError('Your browser did not allow saving the Life List. Check that site storage is enabled.', 'STORAGE');
  }
}

/** Another tab changed the guest list: pick up its version. */
function onStorage(event) {
  if (state.tier !== 'guest' || (event.key !== STORAGE_KEY && event.key !== null)) return;
  state.items = readGuestItems();
  emit();
}

/* ------------------------------------------------------------------ */
/* Member storage (/api/favorites)                                     */
/* ------------------------------------------------------------------ */

/** Turn an ApiError from /api/favorites into a LifeListError with a friendly message. */
function toLifeListError(err) {
  if (err instanceof LifeListError) return err;
  if (err.status === 401) return new LifeListError('Your session has expired. Please sign in again.', 'AUTH');
  if (err.status === 0) return new LifeListError(err.message, 'NETWORK');
  return new LifeListError(err.message || 'Could not update your Life List. Please try again.', 'SERVER');
}

/* ------------------------------------------------------------------ */
/* Change notifications                                                */
/* ------------------------------------------------------------------ */

function snapshot() {
  return { tier: state.tier, count: state.items.length, limit: limit() };
}

function emit() {
  const info = snapshot();
  for (const listener of listeners) {
    try {
      listener(info);
    } catch (err) {
      console.error('Life List listener failed:', err);
    }
  }
}

/**
 * Call `listener({ tier, count, limit })` whenever the list or tier changes.
 * @returns {() => void} unsubscribe
 */
export function onChange(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/* ------------------------------------------------------------------ */
/* Public API (same for both tiers)                                    */
/* ------------------------------------------------------------------ */

/** Load the guest list at startup. */
export function initLifeList() {
  state.items = readGuestItems();
  window.addEventListener('storage', onStorage);
  emit();
}

/** 'guest' or 'member'. */
export function getTier() {
  return state.tier;
}

/** All saved species, newest first (a copy). */
export function getAll() {
  return state.items.map((item) => ({ ...item }));
}

export function has(id) {
  return state.items.some((item) => item.id === id);
}

export function count() {
  return state.items.length;
}

/** Maximum number of species, or null for no limit (members). */
export function limit() {
  return state.tier === 'guest' ? GUEST_LIMIT : null;
}

/** True when a guest has used all 10 places. Members are never full. */
export function isFull() {
  return state.tier === 'guest' && state.items.length >= GUEST_LIMIT;
}

/** True while an add or remove for this id is in flight. */
export function isPending(id) {
  return state.pending.has(id);
}

/**
 * Save a species (a detail record or search card). Adding a species that is
 * already saved does nothing.
 * @throws {LifeListError} LIMIT when a guest's list is full; INVALID, STORAGE, AUTH, NETWORK, SERVER otherwise
 */
export async function add(species) {
  const item = sanitizeItem(toLifeListItem(species));
  if (!item) throw new LifeListError('This species cannot be saved.', 'INVALID');
  if (has(item.id) || state.pending.has(item.id)) return;

  if (state.tier === 'guest') {
    const current = readGuestItems(); // re-read: another tab may have changed it
    if (!current.some((i) => i.id === item.id)) {
      if (current.length >= GUEST_LIMIT) {
        state.items = current;
        emit();
        throw new LifeListError(`Your guest Life List is full (${GUEST_LIMIT} species). Sign in to save more.`, 'LIMIT');
      }
      writeGuestItems([item, ...current]);
      state.items = [item, ...current];
    } else {
      state.items = current;
    }
    emit();
    return;
  }

  const generation = state.generation;
  state.pending.add(item.id);
  try {
    const response = await addFavorite(item);
    if (generation !== state.generation) return; // signed out meanwhile
    const saved = sanitizeItem(response && response.item) || item;
    state.items = [saved, ...state.items.filter((i) => i.id !== saved.id)];
  } catch (err) {
    throw toLifeListError(err);
  } finally {
    state.pending.delete(item.id);
  }
  emit();
}

/**
 * Remove a species by id ("inat-48662"). Removing one that is not saved does nothing.
 * @throws {LifeListError}
 */
export async function remove(id) {
  if (state.pending.has(id)) return;

  if (state.tier === 'guest') {
    const remaining = readGuestItems().filter((i) => i.id !== id);
    writeGuestItems(remaining);
    state.items = remaining;
    emit();
    return;
  }

  if (!has(id)) return;
  const generation = state.generation;
  state.pending.add(id);
  try {
    await removeFavorite(id);
    if (generation !== state.generation) return;
    state.items = state.items.filter((i) => i.id !== id);
  } catch (err) {
    // Already gone on the server (e.g. removed on another device): drop it here too.
    if (err.status === 404) state.items = state.items.filter((i) => i.id !== id);
    else throw toLifeListError(err);
  } finally {
    state.pending.delete(id);
  }
  emit();
}

/* ------------------------------------------------------------------ */
/* Tier switching (used by the sign-in code)                           */
/* ------------------------------------------------------------------ */

/** Switch to the signed-in member's list, loaded from the server. */
export async function useMemberList() {
  const generation = ++state.generation;
  state.tier = 'member';
  state.items = [];
  state.pending.clear();
  emit();
  try {
    const response = await getFavorites();
    if (generation !== state.generation) return;
    state.items = cleanList(response && response.items);
  } catch (err) {
    throw toLifeListError(err);
  }
  emit();
}

/** Switch back to this browser's guest list (after signing out). */
export function useGuestList() {
  state.generation += 1;
  state.tier = 'guest';
  state.items = readGuestItems();
  state.pending.clear();
  emit();
}
