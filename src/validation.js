// Server-side validation + normalization for patient fields.
// Used by both the REST API and the voice agent's tools, so the agent can never
// save something the API would reject. Error messages are phrased so the LLM can
// read them and re-prompt the caller for that specific field.

export const SEX_VALUES = ['Male', 'Female', 'Other', 'Decline to Answer'];

export const US_STATES = new Set(
  ('AL AK AZ AR CA CO CT DE FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY ' +
    'DC PR VI GU AS MP').split(' '),
);

const ok = (value) => ({ value });
const fail = (error) => ({ error });

const NAME_RE = /^\p{L}[\p{L}'’\- .]*$/u; // letters, hyphens, apostrophes (+ spaces/periods for "Mary Ann", "Jr.")

const name = (max) => (s) =>
  s.length > max ? fail(`must be at most ${max} characters.`)
  : NAME_RE.test(s) ? ok(s) : fail('may only contain letters, hyphens and apostrophes.');

const text = (max) => (s) => (s.length > max ? fail(`must be at most ${max} characters.`) : ok(s));

export function parsePhone(s) {
  let digits = String(s).replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('1')) digits = digits.slice(1);
  // NANP: area code and exchange can't start with 0 or 1
  return /^[2-9]\d{2}[2-9]\d{6}$/.test(digits) ? ok(digits) : fail('must be a valid 10-digit U.S. phone number.');
}

export function parseDate(s) {
  let m, y, mo, d;
  if ((m = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/))) [mo, d, y] = [m[1], m[2], m[3]].map(Number);
  else if ((m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/))) [y, mo, d] = [m[1], m[2], m[3]].map(Number);
  else return fail('must be a date in MM/DD/YYYY format.');
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return fail('is not a real calendar date.');
  const iso = dt.toISOString().slice(0, 10);
  if (iso > new Date().toISOString().slice(0, 10)) return fail('cannot be in the future.');
  if (y < 1900) return fail('must be after 1900.');
  return ok(iso);
}

function parseSex(s) {
  const k = s.toLowerCase();
  const alias = { m: 'Male', f: 'Female', man: 'Male', woman: 'Female', 'prefer not to say': 'Decline to Answer', decline: 'Decline to Answer' };
  const v = SEX_VALUES.find((x) => x.toLowerCase() === k) ?? alias[k];
  return v ? ok(v) : fail(`must be one of: ${SEX_VALUES.join(', ')}.`);
}

function parseState(s) {
  const v = s.toUpperCase();
  return US_STATES.has(v) ? ok(v) : fail('must be a valid 2-letter U.S. state abbreviation.');
}

function parseZip(s) {
  const digits = s.replace(/[\s-]/g, '');
  if (/^\d{5}$/.test(digits)) return ok(digits);
  if (/^\d{9}$/.test(digits)) return ok(`${digits.slice(0, 5)}-${digits.slice(5)}`);
  return fail('must be a 5-digit ZIP code or ZIP+4.');
}

function parseEmail(s) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(s) && s.length <= 254 ? ok(s.toLowerCase()) : fail('must be a valid email address.');
}

function parseMemberId(s) {
  const v = s.replace(/[\s-]/g, '').toUpperCase();
  return /^[A-Z0-9]{1,30}$/.test(v) ? ok(v) : fail('must be letters and numbers only (max 30).');
}

const FIELDS = {
  first_name: { required: true, parse: name(50) },
  last_name: { required: true, parse: name(50) },
  date_of_birth: { required: true, parse: parseDate },
  sex: { required: true, parse: parseSex },
  phone_number: { required: true, parse: parsePhone },
  email: { parse: parseEmail },
  address_line_1: { required: true, parse: text(200) },
  address_line_2: { parse: text(100) },
  city: { required: true, parse: text(100) },
  state: { required: true, parse: parseState },
  zip_code: { required: true, parse: parseZip },
  insurance_provider: { parse: text(100) },
  insurance_member_id: { parse: parseMemberId },
  preferred_language: { parse: text(50), default: 'English' },
  emergency_contact_name: { parse: name(100) },
  emergency_contact_phone: { parse: parsePhone },
};

export const PATIENT_FIELDS = Object.keys(FIELDS);
export const REQUIRED_FIELDS = PATIENT_FIELDS.filter((f) => FIELDS[f].required);

/**
 * Validate and normalize patient input.
 * partial=false (create): every required field must be present.
 * partial=true (update / mid-call check): only validates the fields given.
 * Returns { value, errors } — errors is {} when valid.
 */
export function validatePatient(input, { partial = false } = {}) {
  const value = {};
  const errors = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { value, errors: { _body: 'must be a JSON object.' } };

  for (const key of Object.keys(input)) if (!(key in FIELDS)) errors[key] = 'is not a recognized field.';

  for (const [field, spec] of Object.entries(FIELDS)) {
    if (!(field in input)) {
      if (spec.required && !partial) errors[field] = 'is required.';
      continue;
    }
    let raw = input[field];
    if (typeof raw === 'string') raw = raw.trim();
    if (raw === null || raw === undefined || raw === '') {
      if (spec.required) errors[field] = 'is required.';
      else value[field] = spec.default ?? null;
      continue;
    }
    if (typeof raw !== 'string' && typeof raw !== 'number') {
      errors[field] = 'must be a string.';
      continue;
    }
    const r = spec.parse(String(raw));
    if (r.error) errors[field] = r.error;
    else value[field] = r.value;
  }
  return { value, errors };
}
