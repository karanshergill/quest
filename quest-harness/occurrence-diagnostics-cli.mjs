import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeDomain, resolveDomainScope } from './mapper-bootstrap.mjs';
import { readOccurrenceBlockers } from './occurrence-diagnostics.mjs';

async function main() {
  if (process.argv[2] !== '--domain' || !process.argv[3] ||
      process.argv[4] !== '--out' || !process.argv[5] || process.argv.length !== 6) {
    throw new Error('Usage: node occurrence-diagnostics-cli.mjs --domain exact.example --out /private/occurrences.json');
  }
  const operatorPath = process.env.QUEST_OPERATOR_CONFIG ??
    path.join(homedir(), '.local', 'share', 'quest-harness', 'operator.json');
  const operator = JSON.parse(await readFile(operatorPath, 'utf8'));
  const config = { ...operator.surreal };
  config.password = config.password ??
    (config.passwordFile ? (await readFile(config.passwordFile, 'utf8')).trim() :
      process.env.QUEST_SURREAL_PASSWORD);
  const domain = normalizeDomain(process.argv[3]);
  const plan = await resolveDomainScope({ ...config, allowedOrigins: [domain.origin] }, domain.hostname);
  if (plan.bootstrapNeeded) throw new Error('No complete autonomous scope exists for this domain');
  const result = await readOccurrenceBlockers({ ...config,
    applicationId: plan.applicationId, scopeId: plan.scopeId });
  const destination = path.resolve(process.argv[5]);
  await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
  await writeFile(destination, JSON.stringify({ domain: domain.hostname, ...result }, null, 2) + '\n',
    { mode: 0o600 });
  process.stdout.write(JSON.stringify({ destination, number: result.number,
    scannedComplete: result.scannedComplete, byReason: result.byReason }) + '\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write('Quest occurrence diagnostics: ' + error.message + '\n');
    process.exitCode = 1;
  });
}
