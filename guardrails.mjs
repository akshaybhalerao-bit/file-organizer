// Local checks that decide what may be sent to the model. No network access here.

export const REDACTED = '[REDACTED]';

// ---- Secret files: never opened ----
export const isSecretFile = name => /^\.env(\..*)?$|\.env$|\.key$/i.test(name);

// ---- API keys and other credentials inside text ----
const KEY_PATTERNS = [
  ['private key block', /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g],
  ['Google API key', /AIza[0-9A-Za-z_-]{20,}/g],
  ['Google API key', /(?<![A-Za-z0-9])AQ\.[0-9A-Za-z_-]{20,}/g],
  ['OpenAI or Anthropic key', /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{16,}/g],
  ['Stripe key', /(?<![A-Za-z0-9])[srp]k_(live|test)_[A-Za-z0-9]{10,}/g],
  ['GitHub token', /(?<![A-Za-z0-9])(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g],
  ['AWS access key', /(?<![A-Za-z0-9])(AKIA|ASIA)[0-9A-Z]{16}/g],
  ['Slack token', /(?<![A-Za-z0-9])xox[abposr]-[A-Za-z0-9-]{10,}/g],
  ['login token (JWT)', /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{5,}/g],
  ['bearer token', /(?<=\bBearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi],
  // "api_key = value", "password: value" and similar: only the value is replaced.
  ['password or key setting', /(?<=(api[_ -]?key|secret|token|password|passwd|pwd)[\w-]*["']?[ \t]*[:=][ \t]*["']?)(?!\[REDACTED\])[^\s"',;]{6,}/gi],
];

export function redactKeys(text) {
  const found = new Set();
  for (const [label, pattern] of KEY_PATTERNS) {
    text = text.replace(pattern, () => { found.add(label); return REDACTED; });
  }
  return { text, found: [...found] };
}

// ---- Personal documents ----
// Patterns run on lower-case text where spaces, "_" and "-" are all one space.
const BOTH = [
  ['passport', /passport|p<[a-z]{3}/],
  ['ID card', /nric|identity card|identification card|national id|\bid ?card\b|driv(er'?s?|ing) ?licen[cs]e|work permit|social security|\bfin (no\b|number)/],
  ['birth certificate', /birth ?cert|certificate of (live )?birth|date of birth|\bdob\b/],
  ['medical record', /medical|diagnos|patient|prescription|discharge summary|blood test|lab(oratory)? (report|result)|vaccination/],
  ['bank document', /bank ?statement|bank account|statement of account|account (no\b|number)|\biban\b|swift code|credit card (number|statement)/],
  ['tax document', /tax ?return|notice of assessment|income ?tax|\biras\b|taxable income|tax (identification|reference) (no\b|number)/],
  ['payslip', /pay ?slip|pay ?stub|net pay|gross pay|basic (salary|pay)|payroll|salary/],
];
const NAME_ONLY = [
  ['ID card', /\b(ic|fin)\b/],
  ['visa', /\bvisas?\b|visa ?(scan|copy|page)/],
  ['medical record', /\bhealth\b|clinic|hospital/],
  ['bank document', /\bbank\b/],
  ['tax document', /\btax(es)?\b/],
];
const TEXT_ONLY = [
  ['visa', /\b(entry|work|student|tourist|dependant|dependent|employment) visa\b|\bvisa (application|approval|number|no\b|type|grant|expiry|holder|category)/],
];
const NRIC = /(?<![A-Za-z0-9])[STFGM][ -]?\d{7}[ -]?[A-Z](?![A-Za-z0-9])/i;
const US_SSN = /(?<!\d)\d{3}-\d{2}-\d{4}(?!\d)/;

// Undo tricks such as full-width letters or invisible characters.
const clean = value => value.normalize('NFKC').replace(/\p{Cf}/gu, '');
const flatten = value => value.toLowerCase().replace(/[\s_-]+/g, ' ');

function hasCardNumber(text) {
  return (text.match(/(?<!\d)(\d[ -]?){12,18}\d(?!\d)/g) ?? []).some(match => {
    const digits = match.replace(/\D/g, '').split('').reverse().map(Number);
    return digits.reduce((sum, d, i) => sum + (i % 2 ? (d * 2 > 9 ? d * 2 - 9 : d * 2) : d), 0) % 10 === 0;
  });
}

function matches(value, patterns) {
  const found = new Set();
  const flat = flatten(value);
  for (const [label, pattern] of patterns) if (pattern.test(flat)) found.add(label);
  if (NRIC.test(value)) found.add('NRIC/FIN number');
  return found;
}

export function personalName(name) {
  const words = clean(name).replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[^A-Za-z0-9]+/g, ' ');
  return [...new Set([...matches(words, [...BOTH, ...NAME_ONLY]), ...matches(clean(name), BOTH)])];
}

export function personalText(text) {
  const value = clean(text);
  const found = matches(value, [...BOTH, ...TEXT_ONLY]);
  if (US_SSN.test(value)) found.add('social security number');
  if (hasCardNumber(value)) found.add('payment card number');
  return [...found];
}

// ---- Images, PDFs and anything else the code cannot read ----
const TEXT_TYPES = /\.(txt|md|csv|log)$/i;
export const isTextType = name => TEXT_TYPES.test(name);

// Returns the text, or null when the bytes are not plain, readable text.
export function decodeText(bytes) {
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { return null; }
  const binary = /[\x00-\x08\x0E-\x1F]/.test(text);
  const embedded = /^\s*%PDF|data:(image|application\/pdf)|[A-Za-z0-9+/]{500,}/.test(text);
  return binary || embedded ? null : text;
}

// For showing a real file name on your own page without showing sensitive parts.
export function mask(value) {
  return redactKeys(clean(String(value))).text
    .replace(new RegExp(NRIC.source, 'gi'), '••••')
    .replace(/[A-Za-z]?\d{6,}[A-Za-z]?/g, '••••');
}
