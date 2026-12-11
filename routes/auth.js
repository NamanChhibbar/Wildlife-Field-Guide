'use strict';

/**
 * Account routes (assignment §2.7).
 *
 *   POST /api/auth/register   { username, password }  201 { username }, 409 if taken
 *   POST /api/auth/login      { username, password }  200 { username }, 401 if wrong
 *   POST /api/auth/logout                             200 { signedIn: false }
 *   GET  /api/auth/me                                 { signedIn, username, lifeListLimit }
 *
 * Usernames: 3–20 letters, digits, or underscores; unique ignoring letter case
 * ("Marco" and "marco" are one account) but shown as typed.
 * Passwords: at least 8 characters, hashed with bcrypt; plaintext passwords are
 * never stored or logged.
 */

const express = require('express');
const bcrypt = require('bcryptjs');
const db = require('../services/db');
const { startSession, endSession, optionalAuth, requireSessionSecret } = require('../middleware/auth');

const router = express.Router();

const BCRYPT_ROUNDS = 10;
const USERNAME_PATTERN = /^[A-Za-z0-9_]{3,20}$/;
const PASSWORD_MIN_LENGTH = 8;
const PASSWORD_MAX_BYTES = 72; // bcrypt ignores everything after 72 bytes
const LOGIN_FAILED = 'Incorrect username or password';

// Compared against when the username does not exist, so a wrong username takes
// as long as a wrong password and response times don't reveal which names exist.
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', BCRYPT_ROUNDS);

/* ------------------------------------------------------------------ */
/* Validation (the same rules are checked in the browser, js/auth.js)  */
/* ------------------------------------------------------------------ */

const asString = (value) => (typeof value === 'string' ? value : '');

function usernameError(username) {
  if (!username) return 'Please enter a username.';
  if (username.length < 3 || username.length > 20) return 'Username must be 3–20 characters.';
  if (!USERNAME_PATTERN.test(username)) return 'Use only letters, digits, and underscores.';
  return null;
}

function passwordError(password) {
  if (!password) return 'Please enter a password.';
  if (password.length < PASSWORD_MIN_LENGTH) return `Password must be at least ${PASSWORD_MIN_LENGTH} characters.`;
  if (Buffer.byteLength(password, 'utf8') > PASSWORD_MAX_BYTES) return 'Password is too long (72 bytes at most).';
  return null;
}

/** 400 with per-field messages the sign-in dialog shows under each input. */
function sendFieldErrors(res, fields) {
  return res.status(400).json({ error: 'Please correct the highlighted fields.', fields });
}

/* ------------------------------------------------------------------ */
/* Routes                                                              */
/* ------------------------------------------------------------------ */

router.post('/register', requireSessionSecret, async (req, res) => {
  const username = asString(req.body && req.body.username).trim();
  const password = asString(req.body && req.body.password);

  const fields = {};
  const uErr = usernameError(username);
  const pErr = passwordError(password);
  if (uErr) fields.username = uErr;
  if (pErr) fields.password = pErr;
  if (uErr || pErr) return sendFieldErrors(res, fields);

  const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);
  let user;
  try {
    user = await db.createUser({ username, passwordHash });
  } catch (err) {
    if (err instanceof db.UsernameTakenError) {
      return res.status(409).json({ error: 'Username already taken', fields: { username: 'Username already taken' } });
    }
    throw err;
  }

  startSession(res, user);
  res.status(201).json({ username: user.username });
});

router.post('/login', requireSessionSecret, async (req, res) => {
  const username = asString(req.body && req.body.username).trim();
  const password = asString(req.body && req.body.password);

  const fields = {};
  if (!username) fields.username = 'Please enter your username.';
  if (!password) fields.password = 'Please enter your password.';
  if (Object.keys(fields).length) return sendFieldErrors(res, fields);

  // A name that breaks the rules cannot be an account: skip the lookup, same answer.
  const user = USERNAME_PATTERN.test(username) ? await db.findUser(username) : null;
  const passwordOk = await bcrypt.compare(password.slice(0, 200), user ? user.passwordHash : DUMMY_HASH);
  if (!user || !passwordOk) return res.status(401).json({ error: LOGIN_FAILED });

  startSession(res, user);
  res.json({ username: user.username });
});

router.post('/logout', (req, res) => {
  endSession(res);
  res.json({ signedIn: false });
});

// lifeListLimit: how many species a member's Life List holds, so the UI can show it even before sign-in.
router.get('/me', optionalAuth, (req, res) => {
  res.json({
    signedIn: Boolean(req.user),
    username: req.user ? req.user.username : null,
    lifeListLimit: db.MAX_FAVORITES,
  });
});

module.exports = router;
