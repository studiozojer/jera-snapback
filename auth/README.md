# Jera account authorization

Jera uses existing ATproto accounts. The native app accepts a handle or DID and opens its system authentication browser. The official `@atproto/oauth-client-node` SDK resolves the account, performs PAR/PKCE/DPoP and verifies the returned subject. Ordinary sign-in requests only `atproto`. The optional Bluesky posting flow adds `repo:app.bsky.feed.post?action=create` and binds the consent to the verified DID and current Jera session. `/records/bluesky` creates a text post via that account’s OAuth session and journals each intent before the PDS write.

The server issues a Snapback session whose principal is the verified DID. There is no email mapping, new user table, password signup or guest login. Snapback remains the authoritative private application store.

The service also mounts the authenticated `/records/lexicons` and `/records/publish` endpoints described in [RECORDS.md](https://github.com/studiozojer/jera/blob/5157982/RECORDS.md). It validates versioned application payloads and commits them with the existing server-only credential; Snapback rechecks the bound author's current audience permissions. Deploy the service together with its `contracts/` and `scripts/client.mjs` dependencies and the corresponding schema/Caddy route changes. The browser/CLI never receives that credential.

## Kairōs registration

Only the Kairōs profile accepts `/oauth/start?purpose=create` with the usual state, challenge and allowlisted callback. Omit the handle. The SDK sends `prompt=create` and the identity scope to `https://kairos.solar`. The provider owns registration, invitations and credentials. The callback and one-time exchange use the same checks as sign-in.

A Kairōs exchange may also return a display handle verified by the identity resolver. Use the session principal for ownership even when the handle changes or is unavailable.

## Account discovery

The sign-in field offers suggestions after two characters and a 250 ms pause. `/oauth/accounts` combines Bluesky's public `app.bsky.actor.searchActorsTypeahead` index with a small cached directory of public accounts on `JERA_PDS_ORIGIN` (default `https://pds.jera.ink`). Search text is sent to Bluesky; this does not send drafts or authenticate an account. There is no separate network indexer or persistent account table.

Local discovery uses public `listRepos`, `describeRepo`, and optional Bluesky profile records. It follows up to five pages of 100 repositories with bounded concurrency and a 12-second deadline. Successful local scans are cached for five minutes; partial scans and failures retry after 30 seconds. Bluesky results have a bounded 30-second cache. Local matches appear first, with duplicates removed by DID. Suggestions are rate limited and capped at eight; outages and incomplete results retain manual entry.

These sources are not a complete ATproto directory. Full handles and DIDs from other PDSes remain valid sign-in inputs even when absent from search. Selecting a suggestion only fills the handle; the official OAuth client still resolves and verifies identity before any session is issued.

The service also hosts the bounded [Public index worker](https://github.com/studiozojer/jera/blob/5157982/PUBLIC-INDEX.md), using the existing `service:atproto-auth` token to write derived records into Snapback. This is independent of account search: it registers no new identity, requests no additional OAuth scope and performs no PDS writes. The account registry and indexed content live in Snapback rather than the OAuth SQLite database. Keep this service single-process; its ingestion loop and the SDK refresh lock are local.

Suggestions also return public avatar URLs: local profile blobs use the configured PDS's `getBlob` endpoint, while Bluesky images are restricted to its HTTPS avatar CDN. A duplicate Bluesky result can supply a missing local avatar without replacing the local handle. The client shows an initial if no image is available or loading fails. This adds no account permissions or PDS writes.

## Handoff and session custody

The app prepares a random verifier and state in its secret store. The browser receives only the verifier's SHA-256 challenge. The server binds authorization to a short-lived flow and a browser cookie, then returns a one-time code through Exact's declared callback. Exchanging that code requires the original device verifier. The flow is consumed before minting; a lost exchange response requires starting sign-in again. Callback targets are explicitly allowlisted. Tokens never appear in callback URLs.

OAuth state and sessions are stored in a private SQLite database; signing keys and the Snapback service token stay in `/var/lib/jera-snapback/auth`. The service is a single process with an explicit local SDK refresh lock. Do not scale it to multiple processes without a shared lock. Public metadata is `/oauth/client-metadata.json`, public signing keys `/oauth/jwks.json`; Caddy routes these and `/auth/refresh` to the loopback auth service.

Session restore and renewal check the Snapback bearer and refresh the underlying OAuth authority. Definite OAuth revocation revokes that DID's Snapback sessions; transient network failure preserves local drafts. Already-issued backend sessions are not continuously checked against the PDS on every mutation: remote revocation is observed on restore/renewal. Normal sign-out revokes the device's Snapback session and retires its local replica. It does not revoke other devices' shared OAuth authority. Offline sign-out clears local access but cannot confirm remote revocation.

App secrets, replica partitions and drafts are scoped by endpoint and DID. The new `atproto-v1` key namespace does not load old password credentials. Old local files and backend records are retained; no email-to-DID ownership guess or automatic deletion occurs.

## Remembered Jera devices

Jera's interactive client requests device enrollment during the verified, single-use OAuth exchange. The allowlisted callback selects the policy. iOS receives a one-day data token and a separate device credential held in the app Keychain. Web receives a 30-day data token and stores the device credential in its origin-scoped secret store. A successful device check or renewal slides the inactivity deadline by 90 days on iOS or 30 days on web. Data tokens renew with 12 hours or seven days remaining respectively. The provider can end authorization earlier. Requests without the enrollment option retain the original one-day exchange, including older app builds and operators. Existing tokens require one verified sign-in to enroll. The server-held OAuth session retention for the Jera profile is 90 days since its last SDK write.

The service looks up the digest of the device credential in private auth SQLite. Each enrollment owns a separate Snapback session held only on the gateway, so account-wide revocation remains observable even after the data token expires. This internal session starts at twice the device inactivity period and rotates before it could limit that period. The gateway verifies the device's family, verified DID and current provider authorization before returning or replacing a data token. Concurrent renewal calls share a result within the existing single-process service. A client retry can recover a completed renewal after the HTTP response was lost. The device credential works only on the gateway's device endpoints. The data bearer cannot renew itself through the public gateway. Online device logout fences the grant and closes both Snapback sessions. Offline logout removes both local credentials and cannot confirm revocation on the server. Handle device credentials and the auth database as sensitive.

## Operations and evidence

Node 22.13+ is required; production uses its isolated Node 24.11.0 runtime. Install dependencies with `npm ci --ignore-scripts`. `../ops/install-auth.sh` backs up the existing deployment, adopts the schema, preserves records, retires legacy sessions and starts the unprivileged service. The dependency tree belongs to that service account and retains restrictive permissions. Source archives made on macOS must exclude AppleDouble metadata (`COPYFILE_DISABLE=1 tar --no-xattrs ...`).

`node --test test/*.test.mjs` checks forged callbacks, browser/device mismatch, replay, expiration, origin restrictions and revocation handling. Its OAuth client is explicitly simulated. `../tests/backend.test.mjs` uses a real isolated Snapback store and trusted fixture DID principals. Exact browser scenarios simulate the provider and use that real backend. None of these substitute for approving a real account on the phone.

Production discovery/PAR has reached the real Bluesky authorization UI using Jera's published metadata. Full phone authorization, callback completion, verified ownership and relaunch still require the account holder's interactive sign-in. No PDS content is written by these checks.

Regular Kairōs on iPhone can opt in with `rememberDevice` during the verified exchange for `solar.kairos.exact:/oauth`. It uses the iOS device policy with a one-day bearer and 90 days of inactivity. Keep its OAuth session store available for the same window. Existing clients and Kairōs web callbacks receive a standard session. The device endpoint never grants posting or chart permissions.
