'use strict';

/**
 * Sessions: a signed JSON Web Token in an HttpOnly cookie.
 *
 * The token holds only the username, is signed with JWT_SECRET (HS256), and
 * expires after 7 days. Nothing is stored in server memory, so any Cloud Run
 * instance can verify any request.
 *
 * Cookie attributes:
 *   HttpOnly       page scripts cannot read it (limits the damage of XSS)
 *   SameSite=Lax   not sent on cross-site POST/DELETE requests (CSRF protection)
 *   Secure         HTTPS only, in production (Cloud Run)
 */

const jwt = require('jsonwebtoken');
const config = require('../config');

const COOKIE_NAME = 'fg_session';
const SESSION_DAYS = 7;
const SESSION_MAX_AGE_MS = SESSION_DAYS * 24 * 60 * 60 * 1000;
const JWT_ALGORITHM = 'HS256';

function cookieOptions() {
  return { httpOnly: true, sameSite: 'lax', secure: config.IS_PRODUCTION, path: '/' };
}

/** Sign a token for this user and set the session cookie. */
function startSession(res, { username, usernameLower }) {
  const token = jwt.sign({ name: username }, config.JWT_SECRET, {
    subject: usernameLower,
    expiresIn: `${SESSION_DAYS}d`,
    algorithm: JWT_ALGORITHM,
  });
  res.cookie(COOKIE_NAME, token, { ...cookieOptions(), maxAge: SESSION_MAX_AGE_MS });
}

/** Clear the session cookie (sign out). */
function endSession(res) {
  res.clearCookie(COOKIE_NAME, cookieOptions());
}

/**
 * The signed-in user from the session cookie, or null when there is no cookie
 * or it is invalid, tampered with, or expired.
 * @returns {{ username: string, usernameLower: string } | null}
 */
function readSession(req) {
  const token = req.cookies && req.cookies[COOKIE_NAME];
  if (!token || !config.hasJwtSecret()) return null;
  try {
    const payload = jwt.verify(token, config.JWT_SECRET, { algorithms: [JWT_ALGORITHM] });
    const { sub, name } = payload;
    if (typeof sub !== 'string' || typeof name !== 'string' || name.toLowerCase() !== sub) return null;
    return { username: name, usernameLower: sub };
  } catch {
    return null;
  }
}

/** Sets req.user (or null). Clears a cookie that is present but no longer valid. */
function optionalAuth(req, res, next) {
  req.user = readSession(req);
  if (!req.user && req.cookies && req.cookies[COOKIE_NAME]) endSession(res);
  next();
}

/** 401 unless signed in; sets req.user. */
function requireAuth(req, res, next) {
  req.user = readSession(req);
  if (!req.user) return res.status(401).json({ error: 'Please sign in to use your Life List.' });
  next();
}

/** 503 when the server has no (strong enough) JWT_SECRET: sessions cannot be signed safely. */
function requireSessionSecret(req, res, next) {
  if (!config.hasJwtSecret()) {
    return res.status(503).json({ error: 'Accounts are not available on this server right now.' });
  }
  next();
}

/**
 * Extra CSRF defence for requests that change data: when the browser sends an
 * Origin header, it must be this site. (SameSite=Lax already keeps the cookie
 * off cross-site POST/DELETE requests; this also rejects them outright.)
 */
function requireSameOrigin(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const origin = req.get('origin');
  if (!origin) return next(); // non-browser clients and some same-origin requests send none
  let originHost = null;
  try {
    originHost = new URL(origin).host;
  } catch {
    // malformed Origin: treated as cross-site
  }
  if (originHost && originHost === req.get('host')) return next();
  return res.status(403).json({ error: 'Cross-site requests are not allowed.' });
}

module.exports = {
  startSession,
  endSession,
  readSession,
  optionalAuth,
  requireAuth,
  requireSessionSecret,
  requireSameOrigin,
};
