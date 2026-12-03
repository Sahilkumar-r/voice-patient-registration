// REST API: /patients CRUD. Every response uses the { data, error } envelope.
import { Router } from 'express';
import { ValidationError } from './patients.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const send = (res, status, data) => res.status(status).json({ data, error: null });
const sendError = (res, status, message, details) => res.status(status).json({ data: null, error: { message, ...(details && { details }) } });

export function apiRouter(patients) {
  const r = Router();

  r.param('id', (req, res, next, id) => (UUID_RE.test(id) ? next() : sendError(res, 400, 'patient_id must be a UUID.')));

  r.get('/patients', (req, res) => send(res, 200, patients.list(req.query)));

  r.get('/patients/:id', (req, res) => {
    const p = patients.get(req.params.id);
    return p ? send(res, 200, p) : sendError(res, 404, 'Patient not found.');
  });

  r.get('/patients/:id/calls', (req, res) => {
    if (!patients.get(req.params.id)) return sendError(res, 404, 'Patient not found.');
    return send(res, 200, patients.listCalls(req.params.id));
  });

  r.post('/patients', (req, res) => send(res, 201, patients.create(req.body)));

  r.put('/patients/:id', (req, res) => {
    const p = patients.update(req.params.id, req.body);
    return p ? send(res, 200, p) : sendError(res, 404, 'Patient not found.');
  });

  r.delete('/patients/:id', (req, res) =>
    patients.remove(req.params.id) ? send(res, 200, { patient_id: req.params.id, deleted: true }) : sendError(res, 404, 'Patient not found.'));

  return r;
}

// Error handler: maps known errors to 400/422, everything else to 500 (logged, not leaked).
export function errorHandler(err, req, res, _next) {
  if (err instanceof ValidationError) return sendError(res, 422, 'Validation failed.', err.errors);
  if (err.type === 'entity.parse.failed') return sendError(res, 400, 'Malformed JSON body.');
  console.error(JSON.stringify({ event: 'unhandled_error', path: req.path, error: err.message }));
  return sendError(res, 500, 'Internal server error.');
}
