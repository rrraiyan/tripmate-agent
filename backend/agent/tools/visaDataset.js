/**
 * Deterministic visa-category lookup.
 *
 * WHY THIS EXISTS: relying purely on live web search + LLM reasoning for the
 * core "what type of visa is needed" question is exactly what caused a real
 * hallucination in testing (the agent stated Thailand offers Bangladeshi
 * passport holders visa-on-arrival, which is wrong — a bad SEO blog said
 * that, and the LLM repeated it). This module gives the agent a deterministic
 * ground-truth answer for the CATEGORY (visa-free / visa on arrival / e-visa
 * / eta / visa required), sourced from a maintained open dataset, so that
 * fact is never left to search-result luck or LLM confidence.
 *
 * Data source: https://github.com/imorte/passport-index-data (MIT licensed,
 * actively maintained successor to ilyankou/passport-index-dataset — the
 * bundled snapshot here was pulled 2026-07-11; the dataset's own
 * "last updated" date is exposed via DATASET_LAST_UPDATED below so replies
 * can honestly state how fresh the ground truth is).
 *
 * Live web search (search.js / visa.js) is still used ON TOP of this for
 * supplementary practical detail a static dataset can't capture — fees,
 * specific required documents, arrival-card requirements (e.g. Thailand's
 * TDAC), processing times — which genuinely do change often and aren't
 * part of this dataset.
 */

const path = require("path");

const visaData = require(path.join(__dirname, "..", "data", "passport-index.json"));
const codeToName = require(path.join(__dirname, "..", "data", "country-codes.json"));

// Pulled from this dataset's own README ("Last updated: 17 February 2026").
// Update this string if the bundled passport-index.json is refreshed from
// https://github.com/imorte/passport-index-data.
const DATASET_LAST_UPDATED = "2026-02-17";

const nameToCode = {};
for (const [code, name] of Object.entries(codeToName)) {
  nameToCode[name.toLowerCase()] = code;
}

// Common colloquial/alternate names that don't match this dataset's exact
// spelling. Not exhaustive, but covers the names people (and Gemini) actually
// tend to use in conversation.
const ALIASES = {
  usa: "United States",
  "u.s.a.": "United States",
  us: "United States",
  "u.s.": "United States",
  america: "United States",
  uk: "United Kingdom",
  britain: "United Kingdom",
  "great britain": "United Kingdom",
  england: "United Kingdom",
  uae: "United Arab Emirates",
  "emirates": "United Arab Emirates",
  czechia: "Czech Republic",
  burma: "Myanmar",
  eswatini: "Swaziland",
  "holy see": "Vatican",
  "vatican city": "Vatican",
  "republic of congo": "Congo",
  "congo-brazzaville": "Congo",
  "democratic republic of congo": "DR Congo",
  "democratic republic of the congo": "DR Congo",
  drc: "DR Congo",
  "cabo verde": "Cape Verde",
  "east timor": "Timor-Leste",
  macedonia: "North Macedonia",
  "cote d'ivoire": "Ivory Coast",
  "côte d'ivoire": "Ivory Coast",
  koreasouth: "South Korea",
  "republic of korea": "South Korea",
  "korea, south": "South Korea",
  "korea, republic of": "South Korea",
  "north korea": "North Korea",
  "democratic people's republic of korea": "North Korea",
  micronesia: "Micronesia",
  "federated states of micronesia": "Micronesia",
};

// Returns the dataset's exact country name for a user-provided name, or null
// if it can't be resolved to one of the 199 countries this dataset covers.
function resolveCountryName(input) {
  if (!input) return null;
  const key = input.trim().toLowerCase();
  if (nameToCode[key]) return codeToName[nameToCode[key]];
  if (ALIASES[key]) return ALIASES[key];
  // Loose match: strip "the ", punctuation
  const stripped = key.replace(/^the\s+/, "").replace(/[.,]/g, "");
  if (nameToCode[stripped]) return codeToName[nameToCode[stripped]];
  if (ALIASES[stripped]) return ALIASES[stripped];
  return null;
}

/**
 * @returns {{
 *   found: boolean,
 *   passportResolved?: string,
 *   destinationResolved?: string,
 *   status?: string,       // "visa free" | "visa on arrival" | "eta" | "e-visa" | "visa required" | "no admission"
 *   days?: number,
 *   datasetLastUpdated?: string,
 * }}
 */
function lookupVisaCategory(passportCountry, destinationCountry) {
  const passportName = resolveCountryName(passportCountry);
  const destName = resolveCountryName(destinationCountry);
  if (!passportName || !destName) {
    return { found: false, passportResolved: passportName, destinationResolved: destName };
  }
  const passportCode = nameToCode[passportName.toLowerCase()];
  const destCode = nameToCode[destName.toLowerCase()];
  const entry = visaData[passportCode] && visaData[passportCode][destCode];
  if (!entry) {
    return { found: false, passportResolved: passportName, destinationResolved: destName };
  }
  return {
    found: true,
    passportResolved: passportName,
    destinationResolved: destName,
    status: entry.status,
    days: entry.days,
    datasetLastUpdated: DATASET_LAST_UPDATED,
  };
}

// Resolves a user-provided country name/alias to its ISO 3166-1 alpha-2
// code (e.g. "Bangladesh" / "bangladesh" -> "BD"). Reuses the exact same
// name/alias resolution as lookupVisaCategory above so "USA", "the UK",
// etc. resolve consistently everywhere in the codebase — added for the
// RapidAPI visa integration (visaRapidApi.js), which needs alpha-2 codes
// rather than full names.
function resolveCountryCode(input) {
  const name = resolveCountryName(input);
  if (!name) return null;
  return nameToCode[name.toLowerCase()] || null;
}

module.exports = { lookupVisaCategory, resolveCountryCode, DATASET_LAST_UPDATED };
