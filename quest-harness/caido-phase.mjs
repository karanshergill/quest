import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { obj, str } from '@earendil-works/pi-schema';

import { importCaidoMetadata } from './caido-network.mjs';

function result(value) { return { output: [{ type: 'text', text: JSON.stringify(value) }] }; }

export async function connectCaidoProject(config) {
  if (!config?.url || !config?.patFile) throw new Error('caido_not_configured');
  const url = new URL(config.url);
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new Error('caido_not_local');
  }
  const pat = (await fs.readFile(config.patFile, 'utf8')).trim();
  if (!pat) throw new Error('caido_pat_missing');
  const [{ Client }, { gql }] = await Promise.all([
    import('@caido/sdk-client'), import('@urql/core'),
  ]);
  const cacheFile = config.cacheFile ?? path.join(os.homedir(), '.local/share/quest-harness/caido-token.json');
  await fs.mkdir(path.dirname(cacheFile), { recursive: true, mode: 0o700 });
  process.umask(0o077);
  const client = new Client({ url: url.href, auth: { pat, cache: { file: cacheFile } } });
  await client.connect();
  const current = await client.graphql.query(gql`
    query QuestCurrentProject { currentProject { project { id } } }
  `);
  const projectKey = current.currentProject?.project?.id;
  if (typeof projectKey !== 'string' || !projectKey ||
      (config.projectKey && String(config.projectKey) !== projectKey)) {
    throw new Error('caido_project_unverified');
  }
  try { await fs.chmod(cacheFile, 0o600); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  return { client, projectKey, instanceKey: String(config.instanceKey ?? url.origin) };
}

/** A task-owned child gets this one tool; the root gets only delegation. */
export function createCaidoEvidenceExtension({ domain, caido, surreal, evidenceRoot,
  connect = connectCaidoProject, importer = importCaidoMetadata }) {
  if (!/^[a-z0-9.-]{1,253}$/.test(domain ?? '')) throw new Error('Caido child domain is required');
  const tool = defineTool({
    name: 'collect_proxy_evidence',
    description: 'Read bounded Caido history for this exact domain and write redacted, unclassified transport evidence. No browser attribution or accepted claims.',
    parameters: obj({ domain: str({ minLength: 1 }) }), replay: 'safe',
    execute: async (args) => {
      if (args.domain !== domain) throw new Error('Domain is outside this proxy evidence job');
      let connection;
      try { connection = await connect(caido); }
      catch { return result({ status: 'unavailable', reason: 'local_caido_project_or_auth_unavailable', domain }); }
      try {
        const summary = await importer({ ...connection, domain, surreal, evidenceRoot,
          limit: caido.maxRequests ?? 200, apply: true });
        return result({ status: 'recorded', ...summary, source: 'caido_metadata',
          identity: 'unknown', browserCorrelation: 'not established', acceptedClaims: 0 });
      } catch {
        return result({ status: 'failed', reason: 'proxy_metadata_import_failed', domain,
          identity: 'unknown', acceptedClaims: 0 });
      }
    },
  });
  return defineExtension({ name: 'quest-caido-metadata', tools: [tool] });
}
