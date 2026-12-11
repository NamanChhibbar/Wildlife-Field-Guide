'use strict';

/**
 * Central place where the app reads its environment variables.
 * Secrets (SI_API_KEY, JWT_SECRET) live only in the environment: locally in
 * .env (git-ignored), and on Cloud Run as service environment variables.
 * Nothing in public/ ever imports this file.
 */
const config = {
  PORT: Number(process.env.PORT) || 8080,
  NODE_ENV: process.env.NODE_ENV || 'development',
  IS_PRODUCTION: process.env.NODE_ENV === 'production',

  SI_API_KEY: process.env.SI_API_KEY || '',
  JWT_SECRET: process.env.JWT_SECRET || '',

  // Optional contact URL/email appended to the outgoing User-Agent header,
  // which GBIF and iNaturalist ask API clients to provide.
  UA_CONTACT: process.env.UA_CONTACT || '',
};

module.exports = config;
