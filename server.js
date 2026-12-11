'use strict';

/**
 * Wildlife Field Guide — Express entry point.
 *
 * The browser only ever talks to this server: it serves the static frontend
 * from public/ and exposes /api/... routes that proxy iNaturalist, GBIF, and
 * the Smithsonian, and read/write Firestore.
 */

const path = require('path');
const express = require('express');
const config = require('./config');

const PUBLIC_DIR = path.join(__dirname, 'public');

const app = express();
app.disable('x-powered-by');

/* ------------------------------------------------------------------ */
/* Middleware                                                          */
/* ------------------------------------------------------------------ */

// JSON request bodies (auth forms, favorites). Small limit: we never need more.
app.use(express.json({ limit: '50kb' }));

// Static frontend (HTML, CSS, JS, images). `index: false` so "/" is handled
// by the explicit route below.
app.use(express.static(PUBLIC_DIR, { index: false }));

/* ------------------------------------------------------------------ */
/* Routes                                                              */
/* ------------------------------------------------------------------ */

// Main page. The frontend is a single page that switches views client-side.
app.get('/', (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

// API routers (more are mounted here as they are implemented: /api/auth, /api/favorites)
app.use('/api/search', require('./routes/search'));
app.use('/api/species', require('./routes/species'));
app.use('/api/specimens', require('./routes/specimens'));

/* ------------------------------------------------------------------ */
/* 404 handlers                                                        */
/* ------------------------------------------------------------------ */

// Unknown API route: JSON, so frontend fetch() code can always parse the body.
app.use('/api', (req, res) => {
  res.status(404).json({ error: `No API route for ${req.method} ${req.originalUrl}` });
});

// Any other unknown path: a friendly HTML page with a link back to the app.
app.use((req, res) => {
  res.status(404).sendFile(path.join(PUBLIC_DIR, '404.html'));
});

/* ------------------------------------------------------------------ */
/* Central error handler                                               */
/* ------------------------------------------------------------------ */

// Express 5 forwards errors thrown in async route handlers here automatically.
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);

  // body-parser errors (malformed JSON, body too large) carry a 4xx status.
  const status = Number(err.status || err.statusCode) || 500;

  if (status >= 500) {
    // Log the error server-side only; never leak stack traces to the client.
    console.error(`[error] ${req.method} ${req.originalUrl}:`, err);
  }

  let message;
  if (status >= 500) message = 'Something went wrong on the server. Please try again.';
  else if (err.type === 'entity.parse.failed') message = 'Request body is not valid JSON.';
  else if (err.type === 'entity.too.large') message = 'Request body is too large.';
  else message = err.expose && err.message ? err.message : 'Bad request';

  res.status(status).json({ error: message });
});

/* ------------------------------------------------------------------ */
/* Start                                                               */
/* ------------------------------------------------------------------ */

const server = app.listen(config.PORT, () => {
  console.log(`Wildlife Field Guide listening on port ${config.PORT} (${config.NODE_ENV})`);
});

// Cloud Run sends SIGTERM before stopping an instance: finish in-flight requests first.
process.on('SIGTERM', () => {
  console.log('SIGTERM received, shutting down');
  server.close(() => process.exit(0));
});

module.exports = app;
