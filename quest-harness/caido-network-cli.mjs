#!/usr/bin/env node
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { importCaidoMetadata } from './caido-network.mjs';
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
  if (!caido?.url || !caido?.patFile) {
    throw new Error('Private operator config needs caido.url and caido.patFile');
  }
  const instance = new URL(caido.url);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(instance.hostname) || instance.protocol !== 'http:') {
    throw new Error('Caido SDK must connect to a local HTTP instance');
  }
  const password = config.surreal.password ??
    (await fs.readFile(config.surreal.passwordFile, 'utf8')).trim();
  const pat = (await fs.readFile(caido.patFile, 'utf8')).trim();
  if (!pat) throw new Error('Caido PAT file is empty');
  const [{ Client }, { gql }] = await Promise.all([
    import('@caido/sdk-client'), import('@urql/core'),
  ]);
  const cacheFile = caido.cacheFile ?? path.join(os.homedir(), '.local/share/quest-harness/caido-token.json');
  await fs.mkdir(path.dirname(cacheFile), { recursive: true, mode: 0o700 });
  process.umask(0o077);
  const client = new Client({ url: instance.href, auth: { pat, cache: { file: cacheFile } } });
  await client.connect();
  // Verify the currently open project instead of trusting a typed project ID.
  const current = await client.graphql.query(gql`
    query QuestCurrentProject { currentProject { project { id } } }
  `);
  const projectKey = current.currentProject?.project?.id;
  if (typeof projectKey !== 'string' || !projectKey ||
      (caido.projectKey && String(caido.projectKey) !== projectKey)) {
    throw new Error('Caido current project is missing or does not match private operator binding');
  }
  const result = await importCaidoMetadata({
    client, domain, projectKey,
    instanceKey: String(caido.instanceKey ?? instance.origin),
    surreal: { ...config.surreal, password },
    evidenceRoot: config.browser.evidenceRoot,
    limit: caido.maxRequests ?? 200, apply,
  });
  try { await fs.chmod(cacheFile, 0o600); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  console.log(JSON.stringify(result));
}

main().catch(() => {
  console.error('Caido metadata import unavailable; check local instance, open project, private authentication, and SurrealDB settings.');
  process.exitCode = 1;
});
