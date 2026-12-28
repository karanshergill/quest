import { Buffer } from 'node:buffer';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const directory = path.dirname(fileURLToPath(import.meta.url));
const operatorPath = process.env.QUEST_OPERATOR_CONFIG ??
  path.join(homedir(), '.local', 'share', 'quest-harness', 'operator.json');
const operator = JSON.parse(await readFile(operatorPath, 'utf8'));
const db = operator.surreal ?? {};
const password = db.password ??
  (db.passwordFile ? (await readFile(db.passwordFile, 'utf8')).trim() :
    process.env.QUEST_SURREAL_PASSWORD);
if (!db.namespace || !db.database || !db.username || !password) {
  throw new Error('Operator SurrealDB settings are incomplete');
}
const endpoint = new URL('sql', (db.url ?? 'http://127.0.0.1:8000').replace(/\/?$/, '/'));
const schema = await readFile(path.join(directory, 'review-decisions.surql'), 'utf8');
const response = await fetch(endpoint, { method: 'POST', headers: {
  Authorization: 'Basic ' + Buffer.from(db.username + ':' + password).toString('base64'),
  'Surreal-NS': db.namespace, 'Surreal-DB': db.database,
  Accept: 'application/json', 'Content-Type': 'text/plain',
}, body: schema });
if (!response.ok) throw new Error('SurrealDB returned HTTP ' + response.status);
const results = await response.json();
if (!Array.isArray(results) || results.some((entry) => entry.status !== 'OK')) {
  throw new Error('Review decision migration was rejected: ' +
    results.filter((entry) => entry.status !== 'OK')
      .map((entry) => entry.detail ?? entry.status).join('; '));
}
process.stdout.write(JSON.stringify({ reviewDecisionSchema: 'installed',
  statements: results.length }) + '\n');
