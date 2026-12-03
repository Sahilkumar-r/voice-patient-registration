// Patient service layer: the single place that reads/writes patients.
// Both the REST API (api.js) and the voice agent tools (vapi.js) go through here.
import { randomUUID } from 'node:crypto';
import { validatePatient, parsePhone, parseDate, PATIENT_FIELDS } from './validation.js';

export class ValidationError extends Error {
  constructor(errors) {
    super('Validation failed');
    this.errors = errors;
  }
}

const now = () => new Date().toISOString();
const PUBLIC_COLS = ['patient_id', ...PATIENT_FIELDS, 'created_at', 'updated_at'].join(', ');

export function createPatientService(db) {
  const getStmt = db.prepare(`SELECT ${PUBLIC_COLS} FROM patients WHERE patient_id = ? AND deleted_at IS NULL`);
  const insertStmt = db.prepare(
    `INSERT INTO patients (patient_id, ${PATIENT_FIELDS.join(', ')}, created_at, updated_at)
     VALUES (:patient_id, ${PATIENT_FIELDS.map((f) => ':' + f).join(', ')}, :created_at, :updated_at)`,
  );

  function get(id) {
    return getStmt.get(id) ?? null;
  }

  function create(input) {
    const { value, errors } = validatePatient(input);
    if (Object.keys(errors).length) throw new ValidationError(errors);
    const ts = now();
    const row = { patient_id: randomUUID(), created_at: ts, updated_at: ts };
    for (const f of PATIENT_FIELDS) row[f] = value[f] ?? null;
    row.preferred_language ??= 'English';
    insertStmt.run(row);
    return get(row.patient_id);
  }

  /** Partial update. Returns the updated record, or null if not found / deleted. */
  function update(id, input) {
    const { value, errors } = validatePatient(input, { partial: true });
    if (Object.keys(errors).length) throw new ValidationError(errors);
    const cols = Object.keys(value); // whitelisted by validatePatient, safe to interpolate
    if (!cols.length) throw new ValidationError({ _body: 'must include at least one field to update.' });
    const res = db
      .prepare(`UPDATE patients SET ${cols.map((c) => `${c} = :${c}`).join(', ')}, updated_at = :updated_at
                WHERE patient_id = :patient_id AND deleted_at IS NULL`)
      .run({ ...value, updated_at: now(), patient_id: id });
    return res.changes ? get(id) : null;
  }

  /** Filters: last_name (case-insensitive), date_of_birth, phone_number. Invalid filter values throw. */
  function list({ last_name, date_of_birth, phone_number } = {}) {
    const where = ['deleted_at IS NULL'];
    const params = {};
    const errors = {};
    if (last_name) { where.push('last_name = :last_name COLLATE NOCASE'); params.last_name = String(last_name).trim(); }
    if (date_of_birth) {
      const r = parseDate(String(date_of_birth));
      if (r.error) errors.date_of_birth = r.error; else { where.push('date_of_birth = :dob'); params.dob = r.value; }
    }
    if (phone_number) {
      const r = parsePhone(phone_number);
      if (r.error) errors.phone_number = r.error; else { where.push('phone_number = :phone'); params.phone = r.value; }
    }
    if (Object.keys(errors).length) throw new ValidationError(errors);
    return db.prepare(`SELECT ${PUBLIC_COLS} FROM patients WHERE ${where.join(' AND ')} ORDER BY created_at DESC`).all(params);
  }

  /** Soft delete. Returns true if a live record was deleted. */
  function remove(id) {
    const ts = now();
    return db.prepare('UPDATE patients SET deleted_at = ?, updated_at = ? WHERE patient_id = ? AND deleted_at IS NULL').run(ts, ts, id).changes > 0;
  }

  // --- call transcripts (bonus) ---
  function recordCall(callId, fields) {
    const ts = now();
    db.prepare(
      `INSERT INTO calls (call_id, patient_id, ended_reason, summary, transcript, created_at, updated_at)
       VALUES (:call_id, :patient_id, :ended_reason, :summary, :transcript, :ts, :ts)
       ON CONFLICT(call_id) DO UPDATE SET
         patient_id = COALESCE(excluded.patient_id, calls.patient_id),
         ended_reason = COALESCE(excluded.ended_reason, calls.ended_reason),
         summary = COALESCE(excluded.summary, calls.summary),
         transcript = COALESCE(excluded.transcript, calls.transcript),
         updated_at = excluded.updated_at`,
    ).run({ call_id: callId, patient_id: null, ended_reason: null, summary: null, transcript: null, ...fields, ts });
  }

  function listCalls(patientId) {
    return db.prepare('SELECT * FROM calls WHERE patient_id = ? ORDER BY created_at DESC').all(patientId);
  }

  return { get, create, update, list, remove, recordCall, listCalls };
}
