import assert from 'node:assert/strict';
import { test } from 'node:test';
import { artifactMetadataIssue, endpointBlockerCode } from '../case-endpoint-closure.mjs';

const valid = { id: 'artifact:fixture', source: 'app_explorer',
  availability: 'available', sha256: 'a'.repeat(64),
  reference: '/private/evidence/fixture.png' };

test('artifact metadata diagnostics use finite codes without exposing private fields', () => {
  assert.equal(artifactMetadataIssue(valid), null);
  const cases = [
    [{ id: 'bad id' }, 'artifact_id_invalid'],
    [{ source: 'other_source' }, 'artifact_source_mismatch'],
    [{ availability: 'unknown' }, 'artifact_unavailable'],
    [{ sha256: null }, 'artifact_digest_metadata_invalid'],
    [{ reference: 'relative/path.png' }, 'artifact_reference_not_absolute'],
  ];
  for (const [patch, expected] of cases) {
    const issue = artifactMetadataIssue({ ...valid, ...patch });
    assert.equal(issue, expected);
    assert.equal(endpointBlockerCode({ endpointCode: issue }), expected);
  }
  assert.equal(endpointBlockerCode(new Error('/secret/path: a private value')),
    'verification_unknown');
});
