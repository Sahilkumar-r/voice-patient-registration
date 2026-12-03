// Provisions (or updates) the Vapi assistant and a free US phone number.
// Usage: VAPI_API_KEY=... PUBLIC_URL=https://your-app.up.railway.app [VAPI_SECRET=...] node scripts/setup-vapi.js
// Re-runnable: updates the assistant named below if it exists, reuses an existing number.
import { readFileSync } from 'node:fs';

const { VAPI_API_KEY = process.env.VAPI_PRIVATE_API_KEY, PUBLIC_URL, VAPI_SECRET, AREA_CODE = '415', ASSISTANT_NAME = 'Riley - Patient Intake' } = process.env;
if (!VAPI_API_KEY || !PUBLIC_URL) throw new Error('Set VAPI_API_KEY (or VAPI_PRIVATE_API_KEY) and PUBLIC_URL');

const api = async (method, path, body) => {
  const res = await fetch(`https://api.vapi.ai${path}`, {
    method,
    headers: { Authorization: `Bearer ${VAPI_API_KEY}`, 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}: ${JSON.stringify(json)}`);
  return json;
};

const server = { url: `${PUBLIC_URL.replace(/\/$/, '')}/vapi/webhook`, ...(VAPI_SECRET && { headers: { 'x-vapi-secret': VAPI_SECRET } }) };
const prompt = readFileSync(new URL('../prompt/system-prompt.md', import.meta.url), 'utf8').replace(/<!--[\s\S]*?-->\n?/g, '').trim();

const str = (description) => ({ type: 'string', description });
const PATIENT_PROPS = {
  first_name: str('First name, as spelled by the caller'),
  last_name: str('Last name, as spelled by the caller'),
  date_of_birth: str('Date of birth, MM/DD/YYYY'),
  sex: { type: 'string', enum: ['Male', 'Female', 'Other', 'Decline to Answer'] },
  phone_number: str('10-digit U.S. phone number, digits only'),
  email: str('Email address (optional)'),
  address_line_1: str('Street address'),
  address_line_2: str('Apartment / suite / unit (optional)'),
  city: str('City'),
  state: str('2-letter U.S. state abbreviation'),
  zip_code: str('5-digit ZIP or ZIP+4'),
  insurance_provider: str('Insurance company name (optional)'),
  insurance_member_id: str('Insurance member / subscriber ID (optional)'),
  preferred_language: str('Preferred language (optional, default English)'),
  emergency_contact_name: str('Emergency contact full name (optional)'),
  emergency_contact_phone: str('Emergency contact 10-digit phone (optional)'),
};
const REQUIRED = ['first_name', 'last_name', 'date_of_birth', 'sex', 'phone_number', 'address_line_1', 'city', 'state', 'zip_code'];

const fn = (name, description, properties, required = []) => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties, required } },
  server,
});

const assistant = {
  name: ASSISTANT_NAME,
  firstMessage: "Hi, thanks for calling Sunrise Family Medicine! This is Riley. I can get you registered as a new patient. It only takes a few minutes. Could I start with your first and last name?",
  model: {
    provider: 'openai',
    model: 'gpt-4o',
    temperature: 0.3, // low: consistent extraction, still natural phrasing
    messages: [{ role: 'system', content: prompt }],
    tools: [
      fn('check_existing_patient', 'Look up whether a patient already exists with this phone number. Call as soon as you have a valid phone number.', { phone_number: PATIENT_PROPS.phone_number }, ['phone_number']),
      fn('validate_fields', 'Check some collected values without saving. Returns field_errors for anything invalid. Pass only the fields you want checked.', PATIENT_PROPS),
      fn('register_patient', 'Save a NEW patient. Only call after the caller has confirmed every detail is correct.', PATIENT_PROPS, REQUIRED),
      fn('update_patient', "Update an EXISTING patient after identity is verified and the caller confirmed the changes. Pass patient_id and only the changed fields.", { patient_id: str('patient_id from check_existing_patient'), ...PATIENT_PROPS }, ['patient_id']),
      { type: 'endCall' },
    ],
  },
  voice: { provider: 'vapi', voiceId: 'Elliot' },
  transcriber: { provider: 'deepgram', model: 'nova-3', language: 'en' },
  server, // receives end-of-call-report (transcript + summary)
  serverMessages: ['end-of-call-report'],
  silenceTimeoutSeconds: 30,
  maxDurationSeconds: 900,
  endCallMessage: 'Thanks for calling Sunrise Family Medicine. Goodbye!',
};

const existing = (await api('GET', '/assistant?limit=100')).find((a) => a.name === ASSISTANT_NAME);
const saved = existing ? await api('PATCH', `/assistant/${existing.id}`, assistant) : await api('POST', '/assistant', assistant);
console.log(`Assistant ${existing ? 'updated' : 'created'}: ${saved.id}`);

const numbers = await api('GET', '/phone-number');
let number = numbers.find((n) => n.assistantId === saved.id);
if (!number) {
  number = await api('POST', '/phone-number', { provider: 'vapi', numberDesiredAreaCode: AREA_CODE, assistantId: saved.id, name: 'Patient Intake' });
  console.log('Phone number created (activation can take a few minutes).');
}
console.log(`Phone number: ${number.number ?? '(pending — check the Vapi dashboard)'}`);
