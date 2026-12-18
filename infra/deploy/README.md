# Single-host rollout

Run `rollout.py` on the Linux host that owns the Compose project. It requires Python 3.9+, Docker access, and a Compose version that supports `!reset`. Keep `infra/deploy/` at its tracked location relative to `compose.yaml`. The host needs registry read access to the release images or both digest references already cached in Docker.

## First release

1. Set `COMPOSE_PROJECT_NAME` to the persistent stack's project name (default `messaging-app`). This selects the existing networks and any locally managed MongoDB volume. Set `ROLLOUT_STATE_DIR` to the durable directory shared by every operator and deployment workflow for this project (default `/var/lib/messaging-rollout/<project>`). Give the rollout account exclusive write access and back up this directory. Choose these settings once per host and project.
2. Supply the runtime variables described in [configuration](../../docs/configuration.md) using the host environment or a private Compose env file outside the checkout. Set `ROLLOUT_ENV_FILE` to its absolute path if using a file. Socket verification requires the app's configured origin and signing key. Keep the same runtime configuration available when rolling back.
3. For the AWS deployment, follow the [host bootstrap and Atlas access procedure](../aws/demo-host.md). Both AWS SSM documents set `ROLLOUT_ATLAS=true` to select the remote database and private Redis. For a locally managed MongoDB, prepare its replica set and Redis once for a new stack. If these services already run under this project, continue to the next step. From the repository root, with `API_IMAGE` and `NGINX_IMAGE` set to full release digests, run the following command. Add `--env-file "$ROLLOUT_ENV_FILE"` before `-f` when using an explicit env file.

   ```sh
   docker compose -p "${COMPOSE_PROJECT_NAME:-messaging-app}" \
     -f compose.yaml -f infra/deploy/compose.production.yaml up -d mongo-init redis
   ```

4. Provide the exact API and Nginx repository digests from the release build. The first successful release establishes the rollback baseline.

   ```sh
   infra/deploy/rollout.py deploy "$API_IMAGE" "$NGINX_IMAGE"
   ```

A fresh bootstrap requires empty stateless slots. If stateless services already exist and the release journal is missing, recover the project's verified journal from backup. Migrating a separately managed stack requires a planned cutover. A first bootstrap that fails has no verified release to restore. Correct the reported problem and rerun the deploy command.

## Updates and rollback

Use the same deploy command with the new pair of digest references. The host first validates the Compose model and makes the release images available locally. Each API replica has its own Compose service. Updating one service waits for its own `/readyz` response and a WebSocket round trip through Nginx before the next service is touched. The probe sends a Socket.IO CONNECT over an Engine.IO WebSocket and requires a namespace acknowledgement containing a session ID. The final step replaces Nginx if its image or configuration changed and repeats the WebSocket check. Replacing the single Nginx container briefly interrupts edge connections. `ROLLOUT_CHECK_SECONDS` sets the retry window per probe (default 60).

Nginx and Prometheus resolve all three API slots by the shared `app` DNS name on their respective networks. The API drain grace period and the loopback-only HTTP port come from the base Compose file.

A failed update automatically reapplies the last verified image pair and rechecks the services. If restoration also fails, correct the host or datastore issue and run the command again. The durable journal marks in-progress work before the first replacement. On the next invocation, the command reconciles interrupted updates to the verified release before processing the requested operation.

Select the immediate verified predecessor with the following command.

```sh
infra/deploy/rollout.py rollback
```

A successful rollback records the release it replaced as the new predecessor. Redeploying the current pair preserves the predecessor. Release commands only manage the API slots and Nginx. MongoDB, Redis, their volumes, and the runtime secrets follow their own operating procedures.

## AWS release sequence

GitHub verifies the exact protected `main` revision before it builds and
signs both images and publishes their digests in ECR. The deploy workflow
invokes the fixed SSM command for the deployment host. Check the direct
readiness and Nginx WebSocket results before recording the new release as
verified. A newly provisioned host has no previous release until a second
verified image pair is installed.

## Public HTTPS

Obtain a trusted certificate for the exact public name or IP address. Store
`fullchain.pem` and `privkey.pem` in a directory beneath the root-only
`/etc/messaging-app` directory. Give the Nginx container user (UID 101)
read access to both files and traversal access to the certificate directory.
Use the same directory for deployment and rollback, and keep it readable
for certificate renewal.

Export `ROLLOUT_TLS_DIRECTORY=/etc/messaging-app/tls/live` before running
`rollout.py`. It enables the TLS listener in the Nginx container on host
port 443. Use `ROLLOUT_TLS_ADDRESS=127.0.0.1` and `ROLLOUT_TLS_PORT` for a
local rehearsal. Set `APP_ORIGIN` to the public HTTPS origin. If account
sign-in is enabled, enter that origin's `/auth/callback` on the Google
OAuth client and set `GOOGLE_CALLBACK_URL` to the same URL.

From outside the host, check the certificate and HTTP route with
`curl -fsS "$APP_ORIGIN/health"`. Use a browser at the same origin to
create a guest room and exchange a message over WSS. Readiness and real
Socket.IO connectivity through Nginx are also checked during every
release.

## Revision compatibility

Deploy the API slots before the browser image. Old records need no backfill.
An older API can read the replacement body after rollback, but does not
support revision events or the new unread filter. Reload clients after
rollback. Do not reverse deletions or restore a database solely to roll back
an image. Check the journal, cached release pair and latest backup before
updating. Keep the local Compose logging overlay off the production host.

## Session and privacy verification

Run the integration and browser suites on the release SHA with disposable
accounts before rollout. Check both API and frontend digests. Older open
tabs need a page reload to pick up client-side protections. Verify guest
messaging and expiry separately from authenticated flows. Use only designated
accounts for any production login test. Record the limitation if none are
available. The history and presence fields are additive. Rollback needs no
database conversion and restores the previous client and privacy behavior.
