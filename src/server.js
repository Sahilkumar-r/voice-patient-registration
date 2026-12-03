import express from 'express';
import { fileURLToPath } from 'node:url';
import { openDb } from './db.js';
import { createPatientService } from './patients.js';
import { apiRouter, errorHandler } from './api.js';
import { vapiRouter } from './vapi.js';

export function createApp(db = openDb()) {
  const patients = createPatientService(db);
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use(express.static(fileURLToPath(new URL('../public', import.meta.url))));
  app.get('/health', (req, res) => res.json({ data: { status: 'ok' }, error: null }));
  app.use(apiRouter(patients));
  app.use(vapiRouter(patients));
  app.use(errorHandler);
  return { app, patients };
}

// Demo seed so the API/dashboard aren't empty on first deploy (fictional data).
function seed(patients) {
  if (process.env.SEED === 'false' || patients.list().length) return;
  patients.create({
    first_name: 'Jane', last_name: 'Doe', date_of_birth: '04/12/1985', sex: 'Female', phone_number: '2125550147',
    email: 'jane.doe@example.com', address_line_1: '123 Main Street', address_line_2: 'Apt 4B', city: 'New York',
    state: 'NY', zip_code: '10001', insurance_provider: 'Aetna', insurance_member_id: 'W123456789',
  });
  patients.create({
    first_name: 'John', last_name: "O'Neil", date_of_birth: '11/30/1972', sex: 'Male', phone_number: '3125550199',
    address_line_1: '456 Oak Avenue', city: 'Chicago', state: 'IL', zip_code: '60601-1234',
    emergency_contact_name: "Mary O'Neil", emergency_contact_phone: '3125550123',
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { app, patients } = createApp();
  seed(patients);
  const port = process.env.PORT || 3000;
  app.listen(port, () => console.log(JSON.stringify({ event: 'server_started', port })));
}
