#!/usr/bin/env node
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { importCaidoMetadata } from './caido-network.mjs';
import { connectCaidoProject } from './caido-phase.mjs';
import { normalizeDomain } from './mapper-bootstrap.mjs';

function argumentsFor(argv) {
  let domain, apply = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--domain' && !domain) domain = argv[++i];
    else if (argv[i] === '--apply') apply = true;
    else throw new Error('Usage: node caido-network-cli.mjs --domain exact.example [--apply]');
  }
  if (!domain) throw new Error('An exact domain is required');
  return { domain: normalizeDomain(domain).hostname, apply };
}

async function main() {
  const { domain, apply } = argumentsFor(process.argv.slice(2));
  const operatorFile = process.env.QUEST_OPERATOR_CONFIG ??
    path.join(os.homedir(), '.local/share/quest-harness/operator.json');
  const config = JSON.parse(await fs.readFile(operatorFile, 'utf8'));
  const caido = config.caido;
  if (!caido) throw new Error('Private operator config needs caido settings');
  const password = config.surreal.password ??
    (await fs.readFile(config.surreal.passwordFile, 'utf8')).trim();
  const { client, projectKey, instanceKey } = await connectCaidoProject(caido);
  const result = await importCaidoMetadata({
    client, domain, projectKey, instanceKey,
    surreal: { ...config.surreal, password },
    evidenceRoot: config.browser.evidenceRoot,
    limit: caido.maxRequests ?? 200, apply,
  });
  console.log(JSON.stringify(result));
}

main().catch(() => {
  console.error('Caido metadata import unavailable; check local instance, open project, private authentication, and SurrealDB settings.');
  process.exitCode = 1;
});
