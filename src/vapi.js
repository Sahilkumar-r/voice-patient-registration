// Telephony/LLM adapter: Vapi calls this webhook when the agent invokes a tool
// and when a call ends. It only translates Vapi's payloads into service-layer
// calls — no business rules live here.
import { Router } from 'express';
import { ValidationError } from './patients.js';
import { parsePhone, validatePatient } from './validation.js';

const log = (event, data) => console.log(JSON.stringify({ ts: new Date().toISOString(), event, ...data }));

export function vapiRouter(patients, secret = process.env.VAPI_SECRET) {
  const r = Router();

  // Each tool returns a small JSON object the LLM reads to decide what to say next.
  const tools = {
    check_existing_patient({ phone_number }) {
      const p = parsePhone(phone_number ?? '');
      if (p.error) return { ok: false, field_errors: { phone_number: p.error } };
      // Only expose what's needed to greet + verify identity; never read records back unverified.
      const matches = patients.list({ phone_number: p.value }).map(({ patient_id, first_name, last_name, date_of_birth }) => ({ patient_id, first_name, last_name, date_of_birth }));
      return { ok: true, found: matches.length > 0, matches };
    },

    validate_fields(fields) {
      const { value, errors } = validatePatient(fields, { partial: true });
      return Object.keys(errors).length ? { ok: false, field_errors: errors } : { ok: true, normalized: value };
    },

    register_patient(fields, callId) {
      const p = patients.create(fields);
      if (callId) patients.recordCall(callId, { patient_id: p.patient_id });
      log('patient_registered', { call_id: callId, patient: p });
      return { ok: true, patient_id: p.patient_id, first_name: p.first_name };
    },

    update_patient({ patient_id, ...fields }, callId) {
      const p = patient_id && patients.get(patient_id) ? patients.update(patient_id, fields) : null;
      if (!p) return { ok: false, error: 'patient_not_found' };
      if (callId) patients.recordCall(callId, { patient_id });
      log('patient_updated', { call_id: callId, patient: p });
      return { ok: true, patient_id, first_name: p.first_name };
    },
  };

  function runTool(name, args, callId) {
    if (!tools[name]) return { ok: false, error: `unknown tool ${name}` };
    try {
      return tools[name](args ?? {}, callId);
    } catch (err) {
      if (err instanceof ValidationError) return { ok: false, field_errors: err.errors };
      // DB down / write failed: tell the agent explicitly so the caller hears an apology, not silence.
      log('tool_error', { call_id: callId, tool: name, error: err.message });
      return { ok: false, error: 'system_error', message: 'The record could not be saved due to a system problem.' };
    }
  }

  r.post('/vapi/webhook', (req, res) => {
    if (secret && req.get('x-vapi-secret') !== secret) return res.status(401).json({ error: 'unauthorized' });
    const msg = req.body?.message ?? {};
    const callId = msg.call?.id;

    if (msg.type === 'tool-calls') {
      const results = (msg.toolCallList ?? []).map((tc) => {
        let args = tc.function?.arguments ?? {};
        if (typeof args === 'string') try { args = JSON.parse(args); } catch { args = {}; }
        const result = runTool(tc.function?.name, args, callId);
        log('tool_call', { call_id: callId, tool: tc.function?.name, args, result });
        return { toolCallId: tc.id, result: JSON.stringify(result) };
      });
      return res.json({ results });
    }

    if (msg.type === 'end-of-call-report') {
      // Fires even when the caller hangs up mid-registration, so partial calls are still logged.
      const report = {
        ended_reason: msg.endedReason ?? null,
        summary: msg.analysis?.summary ?? msg.summary ?? null,
        transcript: msg.artifact?.transcript ?? msg.transcript ?? null,
      };
      log('call_ended', { call_id: callId, ...report });
      if (callId) {
        try { patients.recordCall(callId, report); } catch (err) { log('call_log_error', { call_id: callId, error: err.message }); }
      }
    }
    return res.json({});
  });

  return r;
}
