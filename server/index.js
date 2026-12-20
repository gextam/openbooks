// OpenBooks — server entry point.
// Usage: npm start   (PORT env var optional; MySQL settings in config.json)

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, loadConfig } from './db.js';
import { createService } from './service.js';
import { createServer } from './http.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const config = loadConfig();
let db;
try {
  db = await openDb(config);
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
const service = createService(db, { dataDir: config.dataDir });
const server = createServer({ service, publicDir: path.join(__dirname, '..', 'public') });

const port = Number(process.env.PORT || 4317);
const host = process.env.HOST || '127.0.0.1';
server.listen(port, host, () => {
  console.log(`OpenBooks is running at http://localhost:${port}`);
  console.log(`Database: mysql://${config.mysql.user}@${config.mysql.host}:${config.mysql.port}/${config.mysql.database}`);
});

function shutdown() {
  server.close(async () => {
    try { await db.end(); } catch { /* ignore */ }
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 5000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
