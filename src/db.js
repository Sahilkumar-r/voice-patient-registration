// SQLite persistence (Node's built-in node:sqlite — no native addon to compile).
// The schema enforces the data model with CHECK constraints as a second line of
// defense behind validation.js. Dates are ISO strings; timestamps are UTC ISO-8601.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const PHONE_GLOB = `'[2-9][0-9][0-9][2-9][0-9][0-9][0-9][0-9][0-9][0-9]'`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS patients (
  patient_id              TEXT PRIMARY KEY CHECK (length(patient_id) = 36),
  first_name              TEXT NOT NULL CHECK (length(first_name) BETWEEN 1 AND 50),
  last_name               TEXT NOT NULL CHECK (length(last_name) BETWEEN 1 AND 50),
  date_of_birth           TEXT NOT NULL CHECK (date(date_of_birth) IS date_of_birth),
  sex                     TEXT NOT NULL CHECK (sex IN ('Male','Female','Other','Decline to Answer')),
  phone_number            TEXT NOT NULL CHECK (phone_number GLOB ${PHONE_GLOB}),
  email                   TEXT CHECK (email IS NULL OR email LIKE '%_@_%._%'),
  address_line_1          TEXT NOT NULL CHECK (length(address_line_1) BETWEEN 1 AND 200),
  address_line_2          TEXT CHECK (address_line_2 IS NULL OR length(address_line_2) <= 100),
  city                    TEXT NOT NULL CHECK (length(city) BETWEEN 1 AND 100),
  state                   TEXT NOT NULL CHECK (length(state) = 2 AND state = upper(state)),
  zip_code                TEXT NOT NULL CHECK (zip_code GLOB '[0-9][0-9][0-9][0-9][0-9]' OR zip_code GLOB '[0-9][0-9][0-9][0-9][0-9]-[0-9][0-9][0-9][0-9]'),
  insurance_provider      TEXT,
  insurance_member_id     TEXT,
  preferred_language      TEXT NOT NULL DEFAULT 'English',
  emergency_contact_name  TEXT,
  emergency_contact_phone TEXT CHECK (emergency_contact_phone IS NULL OR emergency_contact_phone GLOB ${PHONE_GLOB}),
  created_at              TEXT NOT NULL,
  updated_at              TEXT NOT NULL,
  deleted_at              TEXT
);
CREATE INDEX IF NOT EXISTS idx_patients_phone     ON patients(phone_number) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_patients_last_name ON patients(last_name COLLATE NOCASE) WHERE deleted_at IS NULL;

-- One row per phone call: transcript/summary linked to the patient it created or updated.
CREATE TABLE IF NOT EXISTS calls (
  call_id      TEXT PRIMARY KEY,
  patient_id   TEXT REFERENCES patients(patient_id),
  ended_reason TEXT,
  summary      TEXT,
  transcript   TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_calls_patient ON calls(patient_id);
`;

export function openDb(path = process.env.DB_PATH || './data/patients.db') {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  return db;
}
