#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { connectCaidoProject } from './caido-phase.mjs';
import { collectCaidoMetadata } from './caido-network.mjs';
import { normalizeDomain } from './mapper-bootstrap.mjs';

const CONNECT_REASONS = new Set([
  'caido_not_configured',
  'caido_not_local',
  'caido_pat_missing',
  'caido_project_unverified',
]);

function connectionReason(error) {
  if (CONNECT_REASONS.has(error?.message)) return error.message;
  if (error?.code === 'ERR_MODULE_NOT_FOUND' || error?.code === 'MODULE_NOT_FOUND') {
    return 'caido_sdk_unavailable';
  }
  return 'caido_connection_unavailable';
}

/** Read only Caido's current project and bounded request-list metadata. */
export async function diagnoseCaido({ domain, caido, connect = connectCaidoProject,
  collect = collectCaidoMetadata }) {
  const target = normalizeDomain(domain);
  const base = { domain: target.hostname, browserCorrelation: 'not_established',
    rawTrafficRead: false, imported: false };
  if (!caido?.url || !caido?.patFile) {
    return { ...base, status: 'unavailable', reasonCode: 'caido_not_configured' };
  }
  const limit = caido.maxRequests ?? 200;
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
    return { ...base, status: 'unavailable', reasonCode: 'caido_limit_invalid' };
  }
  let connection;
  try {
    connection = await connect(caido);
  } catch (error) {
    return { ...base, status: 'unavailable', reasonCode: connectionReason(error) };
  }
  if (!connection?.client || typeof connection.projectKey !== 'string' ||
      !connection.projectKey || typeof connection.instanceKey !== 'string' ||
      !connection.instanceKey) {
    return { ...base, status: 'unavailable', reasonCode: 'caido_project_unverified' };
  }
  let batch;
  try {
    batch = await collect(connection.client, { domain: target.hostname,
      projectKey: connection.projectKey, instanceKey: connection.instanceKey, limit });
  } catch {
    return { ...base, status: 'unavailable', reasonCode: 'caido_request_list_unavailable',
      projectVerified: true };
  }
  const scanned = batch?.scanned;
  const eligible = batch?.rows?.length;
  if (!Number.isInteger(scanned) || scanned < 0 || scanned > limit ||
      !Number.isInteger(eligible) || eligible < 0 || eligible > scanned ||
      typeof batch?.truncated !== 'boolean') {
    return { ...base, status: 'unavailable', reasonCode: 'caido_request_list_invalid',
      projectVerified: true };
  }
  return { ...base, status: eligible ? 'eligible' : 'empty',
    reasonCode: eligible ? 'metadata_available' :
      (scanned ? 'no_eligible_scoped_history' : 'no_scoped_history'),
    projectVerified: true, scanned, eligible, skipped: batch.skipped ?? {},
    truncated: batch.truncated };
}

async function main(argv = process.argv.slice(2)) {
  if (argv.length !== 2 || argv[0] !== '--domain') {
    throw new Error('Usage: node caido-diagnose.mjs --domain exact.example');
  }
  const domain = normalizeDomain(argv[1]).hostname;
  const operatorPath = process.env.QUEST_OPERATOR_CONFIG ??
    path.join(homedir(), '.local/share/quest-harness/operator.json');
  let operator;
  try { operator = JSON.parse(await readFile(operatorPath, 'utf8')); }
  catch { throw new Error('Private operator config is unavailable'); }
  process.stdout.write(JSON.stringify(await diagnoseCaido({ domain, caido: operator.caido })) + '\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write('Caido diagnostics: ' + (
      error.message === 'Private operator config is unavailable' ? error.message :
        'Provide one exact domain'
    ) + '\n');
    process.exitCode = 1;
  });
}
