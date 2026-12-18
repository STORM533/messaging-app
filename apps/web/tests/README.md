# Web tests

- `unit/` covers React components.
- `setup.ts` installs jest-dom matchers and cleans up React Testing Library after each test.

Run `npm run test --workspace @messaging-app/web` for the component suite or
`npm run test:coverage --workspace @messaging-app/web` for coverage.
The [browser tests](../../api/tests/e2e/) exercise sign-in, persistent chats,
and guest rooms through the built client.

The browser chat test uses two isolated contexts. It checks editing,
cancellation, the recipient’s edited marker, author-only actions, and
reconciliation of a deleted older message after disconnect. The merge unit
test covers late history responses racing a newer live revision.
