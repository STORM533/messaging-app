# API tests

- `unit/` covers isolated modules.
- `integration/` covers HTTP and Socket.IO backed by disposable datastores.
- `helpers/` opens test datastores and loopback Socket.IO servers.
- `e2e/` runs the built React client against a local API and Google fixture issuer.
- `setup.ts` restores Vitest mocks after each test.

Run API tests with `npm run test --workspace @messaging-app/api`. Set
`TEST_AUTH_MONGODB_URI`, `TEST_CHAT_MONGODB_URI`, and `TEST_OIDC_REDIS_URL` to
enable all integration cases. Use disposable services and a MongoDB replica
set. The tests create and drop fixture databases.

Run `npm run test:coverage --workspace @messaging-app/api` for the API
coverage report. Follow the [browser test setup](../../../README.md#develop-and-verify)
to run `npm run test:e2e`.

The revisions suite exercises the 50-member boundary, removal, concurrent
edits, expiration, deletion and cursor stability. It lets one real Redis
presence lease expire without a disconnect handler, which takes 30 seconds.
The chat socket suite checks author identity, validation, block behavior,
live updates, reports and receipts. The room suite covers all four host
controls, the 200-message history cap and shared expiry.

The chat integration test checks blocked presence, reads and delivery
from both clients, empty resume and history receipts, filtering of direct
activity without suppressing shared groups, and receipt restoration after
unblocking. It compares the history mutation count with the presence
response after edits and deletion.
