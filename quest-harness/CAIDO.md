# Optional Caido transport evidence

The user-facing mapping input remains exact domains. This adapter reads the
currently open Caido project through the official `@caido/sdk-client` request
list API. It does not replay requests or modify Caido. A local Caido instance,
an open project, and a private PAT are operational prerequisites; the mapper
does not assume Caido is running or that its traffic came from the mapper tab.

Add the following private operator settings on the VPS (never commit them):

```json
{
  "caido": {
    "url": "http://127.0.0.1:8080",
    "patFile": "/private/path/caido-pat",
    "maxRequests": 200
  }
}
```

When configured, the Pi coordinator can spawn a bounded proxy collection child after the
domain scope is materialized. A missing project, service, SDK, or authentication
returns an unavailable status for that optional phase. A mapper run remains
possible without proxy captures. The child never creates UI claims.

Install the official SDK in the VPS harness environment. First run the redacted, read-only availability check; it never imports metadata or reads raw traffic. It reports whether the operator setting is missing, the local project cannot be verified, the request list is unavailable, the scoped history is empty, or eligible metadata exists. It does not print PATs, project IDs, URLs, headers, or request bytes. The SDK may maintain a private local auth cache.

Then use a dry run:

```sh
npm install --no-save @caido/sdk-client@0.6.0 @urql/core
node caido-diagnose.mjs --domain work.mercor.com
node caido-network-cli.mjs --domain work.mercor.com
node caido-network-cli.mjs --domain work.mercor.com --apply
```

The CLI verifies the currently open project ID through a read-only GraphQL
query. An optional private `projectKey` can pin that ID; a mismatch fails closed.
The Caido query uses exact `req.host.eq`, disables raw request/response bytes,
and caps pagination at 500 rows. Each row is checked again for exact HTTPS host
and port 443. The private evidence artifact contains only method, status,
timestamp, opaque Caido request/response IDs, path shape, query **names**,
and source/alteration labels. No headers, cookies, bodies, query values, or
path segment values are copied. SHA-256 digests and `captured_in` connect the
artifact to an unclassified network occurrence in a separate unknown
environment/identity context. No endpoint, operation, permission, outcome,
browser job, or active claim is inferred. A reviewer who needs the original
request must inspect the identified request in the authorized Caido project.

The importer will not create a new application/scope. It reuses the exact
domain's existing autonomous Quest scope. Dry-run counts and explicit skipped
and truncated counts help detect missing capture coverage. In particular,
Caido's project history can contain other accounts or replay traffic; no
browser correlation is asserted. The handoff's `audit.networkEvidence` verifies
metadata file digests and exact origin, samples at most 50 redacted leads, and
reports `no_scoped_metadata` when none exist. It keeps these leads separate
from browser observations and claims. A future browser/proxy join needs a recorded
correlation marker or independently checked timing and context, not a shared
domain alone.

Official API reference:

- https://developer.caido.io/client-sdk/guides/extract_requests.html
- https://developer.caido.io/client-sdk/guides/base_setup.html
- https://docs.caido.io/app/reference/httpql
