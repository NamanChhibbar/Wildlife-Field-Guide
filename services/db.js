'use strict';

/**
 * Cloud Firestore (Native mode) access for user accounts and member Life Lists.
 * Only the server talks to Firestore; the browser goes through /api/auth and
 * /api/favorites.
 *
 * Data model (assignment §2.8):
 *   users/{usernameLower}
 *     username       as the user typed it ("MarcoP")
 *     passwordHash   bcrypt hash (never the password)
 *     createdAt      Timestamp
 *   users/{usernameLower}/favorites/{favoriteId}      favoriteId = "inat-48662" / "gbif-5133088"
 *     source, sourceId, commonName, scientificName, rank, group, photoUrl, photoCredit, addedAt
 *
 * Credentials: on Cloud Run the library uses the service's account
 * automatically; locally it uses Application Default Credentials.
 */

const { Firestore, Timestamp } = require('@google-cloud/firestore');

/** Most species a member's Life List holds (the assignment allows capping at 500). Sent to the UI. */
const MAX_FAVORITES = 500;

const GRPC_ALREADY_EXISTS = 6; // gRPC status code returned by create() when the document exists

/* ------------------------------------------------------------------ */
/* Errors                                                              */
/* ------------------------------------------------------------------ */

class UsernameTakenError extends Error {
  constructor() {
    super('Username already taken');
    this.name = 'UsernameTakenError';
  }
}

class FavoritesFullError extends Error {
  constructor() {
    super(`Your Life List is full (${MAX_FAVORITES} species). Remove a species to add another.`);
    this.name = 'FavoritesFullError';
  }
}

/**
 * Firestore could not be reached or refused the request (missing credentials,
 * network, permissions). The central error handler answers 503 with
 * `publicMessage`; the original error is logged server-side.
 */
class DatabaseError extends Error {
  constructor(operation, cause) {
    super(`Firestore ${operation} failed: ${cause && cause.message}`, { cause });
    this.name = 'DatabaseError';
    this.status = 503;
    this.publicMessage = 'Accounts are unavailable right now. Please try again in a moment.';
  }
}

/** Run a Firestore operation; unexpected failures become DatabaseError (domain errors pass through). */
async function run(operation, fn) {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof UsernameTakenError || err instanceof FavoritesFullError || err instanceof DatabaseError) throw err;
    throw new DatabaseError(operation, err);
  }
}

/* ------------------------------------------------------------------ */
/* Client and references                                               */
/* ------------------------------------------------------------------ */

let firestore = null;

/** Lazily created client, so the server starts (and non-account features work) even without credentials. */
function db() {
  if (!firestore) firestore = new Firestore({ ignoreUndefinedProperties: true });
  return firestore;
}

const userRef = (usernameLower) => db().collection('users').doc(usernameLower);
const favoritesRef = (usernameLower) => userRef(usernameLower).collection('favorites');

/* ------------------------------------------------------------------ */
/* Users                                                               */
/* ------------------------------------------------------------------ */

/**
 * Create an account. create() fails if the document already exists, so two
 * people registering the same name at the same moment cannot overwrite each
 * other (set() would silently replace the first account).
 * @throws {UsernameTakenError}
 */
async function createUser({ username, passwordHash }) {
  const usernameLower = username.toLowerCase();
  return run('createUser', async () => {
    try {
      await userRef(usernameLower).create({ username, passwordHash, createdAt: Timestamp.now() });
    } catch (err) {
      if (err.code === GRPC_ALREADY_EXISTS) throw new UsernameTakenError();
      throw err;
    }
    return { username, usernameLower };
  });
}

/** The account for a username (any letter case), or null. */
async function findUser(username) {
  const usernameLower = String(username).toLowerCase();
  return run('findUser', async () => {
    const snap = await userRef(usernameLower).get();
    if (!snap.exists) return null;
    const data = snap.data();
    return { username: data.username, usernameLower, passwordHash: data.passwordHash };
  });
}

/* ------------------------------------------------------------------ */
/* Favorites (member Life List)                                        */
/* ------------------------------------------------------------------ */

/** Firestore document fields for a validated Life List item. */
function toFavoriteDoc(item, addedAt) {
  return {
    source: item.source,
    sourceId: item.sourceId,
    commonName: item.commonName ?? null,
    scientificName: item.scientificName ?? null,
    rank: item.rank ?? null,
    group: item.group ?? null,
    photoUrl: item.photoUrl ?? null,
    photoCredit: item.photoCredit ?? null,
    addedAt,
  };
}

/** A favorite document as the item the frontend uses (addedAt as an ISO string). */
function fromFavoriteDoc(doc) {
  const d = doc.data();
  return {
    id: doc.id,
    source: d.source,
    sourceId: d.sourceId,
    commonName: d.commonName ?? null,
    scientificName: d.scientificName ?? null,
    rank: d.rank ?? null,
    group: d.group ?? null,
    photoUrl: d.photoUrl ?? null,
    photoCredit: d.photoCredit ?? null,
    addedAt: d.addedAt && d.addedAt.toDate ? d.addedAt.toDate().toISOString() : null,
  };
}

/** The member's Life List, newest first. */
async function listFavorites(usernameLower) {
  return run('listFavorites', async () => {
    const snap = await favoritesRef(usernameLower).orderBy('addedAt', 'desc').limit(MAX_FAVORITES).get();
    return snap.docs.map(fromFavoriteDoc);
  });
}

async function countFavorites(usernameLower) {
  const snap = await favoritesRef(usernameLower).count().get();
  return snap.data().count;
}

/**
 * Save one species. Saving one that is already saved returns the stored item
 * (so retries and double clicks are harmless).
 * @returns {Promise<{ item: object, created: boolean }>}
 * @throws {FavoritesFullError}
 */
async function addFavorite(usernameLower, item) {
  return run('addFavorite', async () => {
    const ref = favoritesRef(usernameLower).doc(item.id);
    if ((await countFavorites(usernameLower)) >= MAX_FAVORITES) {
      const existing = await ref.get();
      if (existing.exists) return { item: fromFavoriteDoc(existing), created: false };
      throw new FavoritesFullError();
    }

    const addedAt = Timestamp.now();
    try {
      await ref.create(toFavoriteDoc(item, addedAt));
    } catch (err) {
      if (err.code !== GRPC_ALREADY_EXISTS) throw err;
      return { item: fromFavoriteDoc(await ref.get()), created: false };
    }
    return { item: { ...item, addedAt: addedAt.toDate().toISOString() }, created: true };
  });
}

/** Remove one species. Removing one that is not saved is not an error (DELETE is idempotent). */
async function removeFavorite(usernameLower, favoriteId) {
  return run('removeFavorite', () => favoritesRef(usernameLower).doc(favoriteId).delete());
}

/**
 * Copy a guest Life List into the account (after sign-in or registration).
 * Species already in the account are skipped; each new one keeps the time it
 * was saved in the browser, so the list order is preserved. One batched write.
 * @returns {Promise<{ added: number, skipped: number, items: object[] }>}
 *   added    species newly saved to the account
 *   skipped  species that did not fit under MAX_FAVORITES
 *   items    the member's full Life List afterwards
 */
async function mergeFavorites(usernameLower, items) {
  return run('mergeFavorites', async () => {
    if (items.length === 0) return { added: 0, skipped: 0, items: await listFavorites(usernameLower) };

    const refs = items.map((item) => favoritesRef(usernameLower).doc(item.id));
    const [snaps, count] = await Promise.all([db().getAll(...refs), countFavorites(usernameLower)]);
    const fresh = items.filter((_, i) => !snaps[i].exists);
    const toAdd = fresh.slice(0, Math.max(0, MAX_FAVORITES - count));

    if (toAdd.length > 0) {
      const now = Date.now();
      const batch = db().batch();
      for (const item of toAdd) {
        const saved = Date.parse(item.addedAt);
        const addedAt = Number.isFinite(saved) && saved <= now ? Timestamp.fromMillis(saved) : Timestamp.fromMillis(now);
        batch.set(favoritesRef(usernameLower).doc(item.id), toFavoriteDoc(item, addedAt));
      }
      await batch.commit();
    }

    return { added: toAdd.length, skipped: fresh.length - toAdd.length, items: await listFavorites(usernameLower) };
  });
}

module.exports = {
  MAX_FAVORITES,
  createUser,
  findUser,
  listFavorites,
  addFavorite,
  removeFavorite,
  mergeFavorites,
  UsernameTakenError,
  FavoritesFullError,
  DatabaseError,
};
