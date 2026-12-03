// Integration tests: real Express app + in-memory SQLite, driven over HTTP.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { createApp } from '../src/server.js';

let server, base;
before(async () => {
  const { app } = createApp(openDb(':memory:'));
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const call = async (method, path, body) => {
  const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
};

const jane = {
  first_name: 'Jane', last_name: 'Davis', date_of_birth: '04/12/1985', sex: 'female', phone_number: '(212) 555-0147',
  address_line_1: '123 Main St', city: 'New York', state: 'ny', zip_code: '10001',
};

test('create -> get -> list filters -> update -> soft delete', async () => {
  const created = await call('POST', '/patients', jane);
  assert.equal(created.status, 201);
  assert.equal(created.body.error, null);
  const p = created.body.data;
  assert.match(p.patient_id, /^[0-9a-f-]{36}$/);
  assert.equal(p.date_of_birth, '1985-04-12');
  assert.equal(p.sex, 'Female');
  assert.equal(p.phone_number, '2125550147');
  assert.equal(p.state, 'NY');
  assert.equal(p.preferred_language, 'English');

  assert.equal((await call('GET', `/patients/${p.patient_id}`)).body.data.last_name, 'Davis');
  assert.equal((await call('GET', '/patients?last_name=davis')).body.data.length, 1);
  assert.equal((await call('GET', '/patients?phone_number=212-555-0147')).body.data.length, 1);
  assert.equal((await call('GET', '/patients?date_of_birth=1985-04-12')).body.data.length, 1);
  assert.equal((await call('GET', '/patients?last_name=nobody')).body.data.length, 0);

  const upd = await call('PUT', `/patients/${p.patient_id}`, { city: 'Brooklyn', email: 'jane@example.com' });
  assert.equal(upd.status, 200);
  assert.equal(upd.body.data.city, 'Brooklyn');
  assert.equal(upd.body.data.first_name, 'Jane'); // untouched by partial update
  assert.ok(upd.body.data.updated_at >= p.updated_at);

  assert.equal((await call('DELETE', `/patients/${p.patient_id}`)).status, 200);
  assert.equal((await call('GET', `/patients/${p.patient_id}`)).status, 404);
  assert.equal((await call('DELETE', `/patients/${p.patient_id}`)).status, 404);
});

test('validation errors return 422 with per-field details', async () => {
  const future = `01/01/${new Date().getFullYear() + 1}`;
  const r = await call('POST', '/patients', { ...jane, phone_number: '555', date_of_birth: future, state: 'XX', zip_code: '1234', first_name: 'J4ne', bogus: 1 });
  assert.equal(r.status, 422);
  assert.equal(r.body.data, null);
  const d = r.body.error.details;
  for (const f of ['phone_number', 'date_of_birth', 'state', 'zip_code', 'first_name', 'bogus']) assert.ok(d[f], `expected error for ${f}`);

  const missing = await call('POST', '/patients', { first_name: 'Jane' });
  assert.equal(missing.status, 422);
  assert.ok(missing.body.error.details.last_name);

  assert.equal((await call('POST', '/patients', { ...jane, date_of_birth: '02/30/1990' })).status, 422);
  assert.equal((await call('PUT', '/patients/00000000-0000-4000-8000-000000000000', { city: 'X' })).status, 404);
  assert.equal((await call('GET', '/patients/not-a-uuid')).status, 400);
  assert.equal((await call('GET', '/patients?phone_number=123')).status, 422);
});

test('malformed JSON returns 400', async () => {
  const res = await fetch(base + '/patients', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{bad' });
  assert.equal(res.status, 400);
});

test('vapi tools: validate, register, duplicate detection, update, call report', async () => {
  const tool = async (name, args, callId = 'call-1') =>
    JSON.parse((await call('POST', '/vapi/webhook', { message: { type: 'tool-calls', call: { id: callId }, toolCallList: [{ id: 't1', function: { name, arguments: args } }] } })).body.results[0].result);

  const bad = await tool('validate_fields', { date_of_birth: '12/12/2999', phone_number: '555' });
  assert.equal(bad.ok, false);
  assert.ok(bad.field_errors.date_of_birth && bad.field_errors.phone_number);

  const phone = '3105550111';
  assert.equal((await tool('check_existing_patient', { phone_number: phone })).found, false);
  const reg = await tool('register_patient', JSON.stringify({ ...jane, first_name: 'Ana', phone_number: phone })); // string args also accepted
  assert.equal(reg.ok, true);

  const dup = await tool('check_existing_patient', { phone_number: phone }, 'call-2');
  assert.equal(dup.found, true);
  assert.equal(dup.matches[0].first_name, 'Ana');

  const upd = await tool('update_patient', { patient_id: dup.matches[0].patient_id, last_name: 'Davis-Lopez' }, 'call-2');
  assert.equal(upd.ok, true);
  assert.equal((await call('GET', `/patients/${reg.patient_id}`)).body.data.last_name, 'Davis-Lopez');

  await call('POST', '/vapi/webhook', { message: { type: 'end-of-call-report', call: { id: 'call-1' }, endedReason: 'assistant-ended-call', artifact: { transcript: 'AI: Hi\nUser: Hello' }, analysis: { summary: 'Registered Ana.' } } });
  const calls = (await call('GET', `/patients/${reg.patient_id}/calls`)).body.data;
  assert.equal(calls.length, 2);
  assert.equal(calls.find((c) => c.call_id === 'call-1').transcript, 'AI: Hi\nUser: Hello');
});

test('register_patient reports system_error instead of throwing when the DB write fails', async () => {
  const db = openDb(':memory:');
  const { app } = createApp(db);
  const s = app.listen(0);
  await new Promise((r) => s.once('listening', r));
  db.close(); // simulate the database going away mid-call
  const res = await fetch(`http://127.0.0.1:${s.address().port}/vapi/webhook`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: { type: 'tool-calls', toolCallList: [{ id: 't', function: { name: 'register_patient', arguments: jane } }] } }),
  });
  s.close();
  assert.equal(JSON.parse((await res.json()).results[0].result).error, 'system_error');
});
