# Single-host rollout

Run `rollout.py` on the Linux host that owns the Compose project. It requires Python 3.9+, Docker access, and a Compose version that supports `!reset`. Keep `infra/deploy/` at its tracked location relative to `compose.yaml`. The host needs registry read access to the release images or both digest references already cached in Docker.

## First release

1. Set `COMPOSE_PROJECT_NAME` to the persistent stack's project name (default `messaging-app`). This selects the existing networks and MongoDB volume. Set `ROLLOUT_STATE_DIR` to the durable directory shared by every operator and deployment workflow for this project (default `/var/lib/messaging-rollout/<project>`). Give the rollout account exclusive write access and back up this directory. Choose these settings once per host and project.
2. Supply the runtime variables described in [configuration](../../docs/configuration.md) using the host environment or a private Compose env file outside the checkout. Set `ROLLOUT_ENV_FILE` to its absolute path if using a file. Socket verification requires the app's configured origin and signing key. Keep the same runtime configuration available when rolling back.
3. Prepare MongoDB, its replica set, and Redis once for a new stack. If these services already run under this project, continue to the next step. From the repository root, with `API_IMAGE` and `NGINX_IMAGE` set to full release digests, run the following command. Add `--env-file "$ROLLOUT_ENV_FILE"` before `-f` when using an explicit env file.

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

Nginx and Prometheus resolve all three API slots by the shared `app` DNS name on their respective networks. The API drain grace period and the loopback-only Nginx port come from the base Compose file. The host's public TLS ingress forwards to that port.

A failed update automatically reapplies the last verified image pair and rechecks the services. If restoration also fails, correct the host or datastore issue and run the command again. The durable journal marks in-progress work before the first replacement. On the next invocation, the command reconciles interrupted updates to the verified release before processing the requested operation.

Select the immediate verified predecessor with the following command.

```sh
infra/deploy/rollout.py rollback
```

A successful rollback records the release it replaced as the new predecessor. Redeploying the current pair preserves the predecessor. Release commands only manage the API slots and Nginx. MongoDB, Redis, their volumes, and the runtime secrets follow their own operating procedures.
