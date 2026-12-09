# Web tests

- `unit/` covers React components.
- `setup.ts` installs jest-dom matchers and cleans up React Testing Library after each test.

Run `npm run test --workspace @messaging-app/web` for the component suite or
`npm run test:coverage --workspace @messaging-app/web` for coverage.
The [browser tests](../../api/tests/e2e/) exercise sign-in, persistent chats,
and guest rooms through the built client.
