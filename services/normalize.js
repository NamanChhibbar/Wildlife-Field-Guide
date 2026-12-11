'use strict';

/**
 * Shared vocabulary and helpers used to convert iNaturalist and GBIF data into
 * one common format. Keeping these tables in one module guarantees both sources
 * produce identical group names, conservation-status labels, and licence text.
 */

/* ------------------------------------------------------------------ */
/* Groups ("Birds", "Insects", "Plants", …)                           */
/* ------------------------------------------------------------------ */

// iNaturalist's iconic_taxon_name -> display group.
const INAT_ICONIC_GROUPS = {
  Aves: 'Birds',
  Mammalia: 'Mammals',
  Reptilia: 'Reptiles',
  Amphibia: 'Amphibians',
  Actinopterygii: 'Fish',
  Insecta: 'Insects',
  Arachnida: 'Arachnids',
  Mollusca: 'Mollusks',
  Animalia: 'Other Animals',
  Plantae: 'Plants',
  Fungi: 'Fungi',
  Chromista: 'Chromista',
  Protozoa: 'Protozoa',
};

// GBIF has no "iconic taxon", so the same groups are derived from the
// classification: class first, then phylum, then kingdom.
const GBIF_CLASS_GROUPS = {
  Aves: 'Birds',
  Mammalia: 'Mammals',
  Reptilia: 'Reptiles',
  Squamata: 'Reptiles', // the GBIF backbone splits reptiles into these classes
  Testudines: 'Reptiles',
  Crocodylia: 'Reptiles',
  Sphenodontia: 'Reptiles',
  Amphibia: 'Amphibians',
  Actinopterygii: 'Fish',
  Sarcopterygii: 'Fish',
  Elasmobranchii: 'Fish',
  Holocephali: 'Fish',
  Chondrichthyes: 'Fish',
  Myxini: 'Fish',
  Petromyzonti: 'Fish',
  Insecta: 'Insects',
  Arachnida: 'Arachnids',
};
const GBIF_PHYLUM_GROUPS = { Mollusca: 'Mollusks' };
const GBIF_KINGDOM_GROUPS = {
  Animalia: 'Other Animals',
  Plantae: 'Plants',
  Fungi: 'Fungi',
  Chromista: 'Chromista',
  Protozoa: 'Protozoa',
  Bacteria: 'Bacteria',
  Archaea: 'Archaea',
  Viruses: 'Viruses',
};

function groupFromInatIconic(iconicTaxonName) {
  return INAT_ICONIC_GROUPS[iconicTaxonName] || null;
}

function groupFromGbifClassification({ kingdom, phylum, class: className } = {}) {
  return (
    GBIF_CLASS_GROUPS[className] ||
    GBIF_PHYLUM_GROUPS[phylum] ||
    GBIF_KINGDOM_GROUPS[kingdom] ||
    null
  );
}

/* ------------------------------------------------------------------ */
/* Conservation status                                                 */
/* ------------------------------------------------------------------ */

/**
 * Every status in the app is normalized to:
 *   { code, label, authority, authorityCode }
 *   code          IUCN category code (LC, NT, VU, EN, CR, EW, EX, DD) or null
 *   label         human-readable label ("Least Concern", or the authority's own wording)
 *   authority     who assessed it ("IUCN via GBIF", "NatureServe", …)
 *   authorityCode the authority's own code when it is not IUCN (e.g. "G4"), else null
 */
const IUCN_LABELS = {
  EX: 'Extinct',
  EW: 'Extinct in the Wild',
  CR: 'Critically Endangered',
  EN: 'Endangered',
  VU: 'Vulnerable',
  NT: 'Near Threatened',
  LC: 'Least Concern',
  DD: 'Data Deficient',
};

// GBIF enum names (threatStatuses[] and iucnRedListCategory.category) -> IUCN code.
const GBIF_CATEGORY_CODES = {
  EXTINCT: 'EX',
  EXTINCT_IN_THE_WILD: 'EW',
  CRITICALLY_ENDANGERED: 'CR',
  ENDANGERED: 'EN',
  VULNERABLE: 'VU',
  NEAR_THREATENED: 'NT',
  CONSERVATION_DEPENDENT: 'NT', // old "LR/cd" category, closest current equivalent
  LEAST_CONCERN: 'LC',
  DATA_DEFICIENT: 'DD',
  // NOT_EVALUATED and NOT_APPLICABLE are deliberately absent: they mean "no status".
};

// iNaturalist's numeric `iucn` field (its IUCN-equivalent for any authority).
const INAT_IUCN_NUMERIC = { 5: 'DD', 10: 'LC', 20: 'NT', 30: 'VU', 40: 'EN', 50: 'CR', 60: 'EW', 70: 'EX' };

function makeStatus(code, authority, { label, authorityCode = null } = {}) {
  const finalLabel = label || IUCN_LABELS[code];
  if (!finalLabel) return null;
  return { code: code || null, label: finalLabel, authority, authorityCode };
}

/** Status from a GBIF IUCN category name such as "LEAST_CONCERN" (null for NE/NA/unknown). */
function statusFromGbifCategory(category, authority = 'IUCN via GBIF') {
  const code = GBIF_CATEGORY_CODES[String(category || '').toUpperCase()];
  return code ? makeStatus(code, authority) : null;
}

/**
 * Status for a GBIF search result. threatStatuses[] repeats one entry per
 * checklist (e.g. ["LEAST_CONCERN", "NOT_APPLICABLE", …]); use the most common
 * meaningful value.
 */
function statusFromGbifThreatStatuses(threatStatuses) {
  const meaningful = (threatStatuses || []).filter((s) => GBIF_CATEGORY_CODES[s]);
  const top = mostCommon(meaningful);
  return top ? statusFromGbifCategory(top, 'GBIF') : null;
}

/**
 * Status from an iNaturalist conservation_status object. iNaturalist may report
 * a NatureServe (or national) status such as "G4" instead of an IUCN one, so the
 * numeric `iucn` field is used to map it onto an IUCN code, and the original
 * authority and code are kept so the UI can say where the status came from.
 */
function statusFromInat(cs) {
  if (!cs) return null;
  const authority = cs.authority || 'iNaturalist';
  const rawStatus = String(cs.status || '').trim();

  if (/iucn/i.test(authority)) {
    const code = IUCN_LABELS[rawStatus.toUpperCase()] ? rawStatus.toUpperCase() : INAT_IUCN_NUMERIC[cs.iucn];
    return makeStatus(code, 'IUCN via iNaturalist');
  }

  const code = INAT_IUCN_NUMERIC[cs.iucn] || null;
  return makeStatus(code, authority, {
    label: code ? IUCN_LABELS[code] : toTitleCase(cs.status_name || rawStatus),
    authorityCode: rawStatus ? rawStatus.toUpperCase() : null,
  });
}

/* ------------------------------------------------------------------ */
/* Licences                                                            */
/* ------------------------------------------------------------------ */

/**
 * Short licence label from either an iNaturalist code ("cc-by-nc") or a
 * Creative Commons URL ("http://creativecommons.org/licenses/by-nc/4.0/legalcode").
 */
function licenseLabel(license) {
  if (!license) return null;
  const text = String(license).trim();

  const ccUrl = text.match(/creativecommons\.org\/(licenses|publicdomain)\/([a-z-]+)\/?([\d.]+)?/i);
  if (ccUrl) {
    const [, kind, name, version] = ccUrl;
    if (kind.toLowerCase() === 'publicdomain') return name.toLowerCase() === 'zero' ? 'CC0' : 'Public domain';
    return `CC ${name.toUpperCase()}${version ? ` ${version}` : ''}`;
  }

  const code = text.toLowerCase();
  if (code === 'cc0') return 'CC0';
  if (code.startsWith('cc-')) return `CC ${code.slice(3).toUpperCase()}`;
  return text.length <= 40 ? text : null; // ignore long free-text licence statements
}

/* ------------------------------------------------------------------ */
/* Common names and languages                                          */
/* ------------------------------------------------------------------ */

/**
 * Pick the most sensible English common name from GBIF's vernacularNames[],
 * which repeats names once per checklist (the monarch has ~40 English entries,
 * starting with "The Milkweed"). Names are counted case-insensitively; the
 * most frequent spelling of the winning name is returned.
 */
function pickEnglishName(vernacularNames) {
  const english = (vernacularNames || [])
    .filter((v) => v && v.vernacularName && /^(eng|en)$/i.test(v.language || ''))
    .map((v) => v.vernacularName.trim())
    .filter(Boolean);
  if (english.length === 0) return null;

  const winnerKey = mostCommon(english.map((n) => n.toLowerCase()));
  return mostCommon(english.filter((n) => n.toLowerCase() === winnerKey));
}

const languageNames = new Intl.DisplayNames(['en'], { type: 'language', fallback: 'none' });

/** "fra" -> "French" (ISO 639-1/639-3 codes; null when unknown). */
function languageName(code) {
  if (!code) return null;
  try {
    return languageNames.of(code) || null;
  } catch {
    return null;
  }
}

// Codes that are not a real other language for "Also known as": English (the
// main common name), scientific names (iNaturalist's "sci"), and ISO's
// "undetermined", "no linguistic content", and "multiple languages".
const SKIPPED_NAME_LANGUAGES = new Set(['', 'en', 'eng', 'sci', 'und', 'zxx', 'mul']);

/** "zh-CN" -> "zh", "ENG" -> "eng". */
function baseLanguageCode(code) {
  return String(code || '').trim().toLowerCase().split(/[-_]/)[0];
}

/**
 * Group common names by language for the "Also known as" list.
 *   [{ code, name }, …]  ->  [{ language: 'French', code: 'fra', names: ['Monarque', …] }, …]
 *
 * Groups are keyed by the language's display name, so GBIF's ISO 639-3 codes
 * ("fra") and iNaturalist's locales ("fr", "fr-CA") end up in one "French"
 * group. Names are de-duplicated case-insensitively and listed most frequent
 * first; `exclude` drops names such as the scientific name. Groups are sorted
 * by language name.
 */
function groupNamesByLanguage(entries, { exclude = [] } = {}) {
  const excluded = new Set(exclude.filter(Boolean).map((n) => String(n).toLowerCase()));
  const groups = new Map(); // language name -> { language, code, names: Map(lowercased -> { name, count, order }) }
  let order = 0;

  for (const entry of entries || []) {
    const code = baseLanguageCode(entry && entry.code);
    const name = String((entry && entry.name) || '').replace(/\s+/g, ' ').trim();
    if (SKIPPED_NAME_LANGUAGES.has(code) || !name || excluded.has(name.toLowerCase())) continue;

    const language = languageName(code) || code;
    if (!groups.has(language)) groups.set(language, { language, code, names: new Map() });
    const names = groups.get(language).names;
    const key = name.toLowerCase();
    if (names.has(key)) names.get(key).count += 1;
    else names.set(key, { name, count: 1, order: order++ });
  }

  return [...groups.values()]
    .map(({ language, code, names }) => ({
      language,
      code,
      names: [...names.values()].sort((a, b) => b.count - a.count || a.order - b.order).map((n) => n.name),
    }))
    .sort((a, b) => a.language.localeCompare(b.language, 'en'));
}

/** Flatten grouped names back into [{ code, name }] (to merge two sources' groups). */
function flattenNameGroups(groups) {
  return (groups || []).flatMap((g) => g.names.map((name) => ({ code: g.code, name })));
}

/* ------------------------------------------------------------------ */
/* Text helpers                                                        */
/* ------------------------------------------------------------------ */

const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—' };

/** Decode HTML entities (&amp;, &#39;, &#x2014;, …) into plain characters. */
function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity) => {
    if (entity[0] === '#') {
      const codePoint = entity[1].toLowerCase() === 'x' ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
      return Number.isFinite(codePoint) && codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : match;
    }
    return NAMED_ENTITIES[entity.toLowerCase()] ?? match;
  });
}

/** Convert an HTML snippet (e.g. iNaturalist's wikipedia_summary) into plain text. */
function stripHtml(html) {
  if (!html) return null;
  const text = decodeEntities(
    String(html)
      .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/p>/gi, '\n\n')
      .replace(/<[^>]*>/g, '')
  )
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return text || null;
}

function toTitleCase(text) {
  if (!text) return null;
  return String(text).replace(/\b\w/g, (c) => c.toUpperCase());
}

/** Most frequent value in an array (first one wins ties); null for an empty array. */
function mostCommon(values) {
  const counts = new Map();
  let best = null;
  let bestCount = 0;
  for (const value of values) {
    const count = (counts.get(value) || 0) + 1;
    counts.set(value, count);
    if (count > bestCount) {
      best = value;
      bestCount = count;
    }
  }
  return best;
}

/** Number, or null when the value is missing / not a finite number. */
function toNumberOrNull(value) {
  const n = Number(value);
  return value === null || value === undefined || value === '' || !Number.isFinite(n) ? null : n;
}

module.exports = {
  groupFromInatIconic,
  groupFromGbifClassification,
  IUCN_LABELS,
  statusFromGbifCategory,
  statusFromGbifThreatStatuses,
  statusFromInat,
  licenseLabel,
  pickEnglishName,
  languageName,
  groupNamesByLanguage,
  flattenNameGroups,
  stripHtml,
  decodeEntities,
  toTitleCase,
  mostCommon,
  toNumberOrNull,
};
