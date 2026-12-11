'use strict';

/**
 * Central place where the app reads its environment variables.
 * Secrets (SI_API_KEY, JWT_SECRET) live only in the environment: locally in
 * .env (git-ignored), and on Cloud Run as service environment variables.
 * Nothing in public/ ever imports this file.
 *
 * Firestore needs no variables: on Cloud Run it uses the service's account,
 * and locally it uses Application Default Credentials
 * (`gcloud auth application-default login`).
 */

/** A shorter JWT secret is easy to brute-force (the assignment asks for 32+ characters). */
const JWT_SECRET_MIN_LENGTH = 32;

const config = {
  PORT: Number(process.env.PORT) || 8080,
  NODE_ENV: process.env.NODE_ENV || 'development',
  IS_PRODUCTION: process.env.NODE_ENV === 'production',

  SI_API_KEY: process.env.SI_API_KEY || '',
  JWT_SECRET: process.env.JWT_SECRET || '',

  // Optional contact URL/email appended to the outgoing User-Agent header,
  // which GBIF and iNaturalist ask API clients to provide.
  UA_CONTACT: process.env.UA_CONTACT || '',

  /** True when sessions can be signed safely. */
  hasJwtSecret() {
    return config.JWT_SECRET.length >= JWT_SECRET_MIN_LENGTH;
  },

  /**
   * Configuration problems worth reporting at startup (names only, never values).
   * @returns {string[]}
   */
  problems() {
    const problems = [];
    if (!config.SI_API_KEY) problems.push('SI_API_KEY is not set: the Museum Specimens tab will be unavailable.');
    if (!config.JWT_SECRET) problems.push('JWT_SECRET is not set: sign-in and accounts will be unavailable.');
    else if (!config.hasJwtSecret()) {
      problems.push(`JWT_SECRET is shorter than ${JWT_SECRET_MIN_LENGTH} characters: sign-in and accounts will be unavailable.`);
    }
    return problems;
  },
};

module.exports = config;
