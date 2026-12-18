# Datastore recovery

MongoDB stores account, session, chat, receipt, and moderation data. The
local single-member replica set enables transactions and needs an
independent backup. A full Redis restart removes ephemeral rooms, room
histories, presence, and rate-limit counters.

## Verify a MongoDB backup

Schedule a maintenance window and drain the API replicas before taking an
application-consistent dump. Use the same project name and Compose files
as the deployment. The commands below show the base local project.

```sh
umask 077
docker compose exec -T mongo mongodump --db=messaging_app --archive --gzip \
  > messaging-app.archive.gz
test -s messaging-app.archive.gz
```

Store the archive in approved encrypted backup storage with access
restricted to operators. It contains account, chat, and moderation data.

Restore to an empty verification database in a separate, disposable
Compose project. From the repository root, set `COMPOSE_PROJECT_NAME`
to a fresh project name. Start its replica set and wait until it can
accept writes before restoring.

```sh
docker compose run --rm mongo-init
for attempt in $(seq 1 20); do
  if docker compose exec -T mongo mongosh --quiet --norc \
    --eval 'quit(db.hello().isWritablePrimary ? 0 : 1)'; then
    break
  fi
  sleep 1
done
if docker compose exec -T mongo mongosh --quiet --norc \
  --eval 'quit(db.hello().isWritablePrimary ? 0 : 1)'; then
  docker compose exec -T mongo mongorestore --archive --gzip --stopOnError \
    --nsInclude='messaging_app.*' --nsFrom='messaging_app.*' --nsTo='restored.*' \
    < messaging-app.archive.gz &&
  docker compose exec -T mongo mongosh --quiet --norc restored \
    --eval 'db.getCollectionNames().sort().forEach(name => print(name, db[name].countDocuments({})))'
else
  printf '%s\n' 'MongoDB did not become writable. Check the replica set before restoring.' >&2
fi
```

Compare the restored collection counts, indexes, and selected message IDs
with the backup record. Check that direct-chat blocks were kept and that
a sampled report still points to its original message. For a real
failover, verify replacement storage before repointing the application
and resuming writes. Keep the archive and verified old storage until the
incident is closed.

## Recover the hosted Atlas deployment

The AWS stack uses MongoDB Atlas. The local `mongo` service and volume are
absent from its Compose configuration. Use the Atlas project and the
approved backup or export for a recovery. Restore into replacement storage
and verify it before switching the AWS runtime secret. Recheck the Atlas
network access entry and the host's outbound Atlas addresses if the cluster
hostname or node addresses change. Confirm readiness on all three API
replicas after the switch. [AWS Atlas networking](../infra/aws/demo-host.md#verify-atlas-egress)

The [Mumbai backup runbook](../infra/aws/atlas-backup.md) covers daily S3 archives,
operator verification and the maintenance window.

## Recover Redis

Check internal readiness and the Redis status in Grafana. Bring Redis
back in the existing project with `docker compose up -d redis`, then
check that all API replicas are ready and sockets reconnect. Account
clients resume persistent chat from MongoDB. Old guest rooms close and
participants can create or join a new room. Restart an API replica if it
fails to reconnect after Redis is healthy.

## Rehearse failures locally

Use the repository's Node and npm versions together with local Docker
and Compose. The runner starts a fresh project with three API replicas
and synthetic accounts. It creates and removes its own resources.

```sh
npm ci --ignore-scripts
npm run build
node infra/recovery/rehearse.mjs
```

The runner kills one API container, restarts Redis, and pauses then
resumes MongoDB. It compares every acknowledged message ID with both the
receiving clients' observations and MongoDB's stored sequence. It also
checks that Redis restart removes the fixture guest room.

On December 7, 2026, a local WSL2 rehearsal at application revision
`9477d05` matched all five message IDs. Recovery took 4.56 seconds from
the API kill to client catch-up, 1.55 seconds from Redis start to a
successful message and replay, and 0.77 seconds from MongoDB unpause to
successful delivery. These are single-run local observations.

## Verify message revisions during recovery

Before restoring a backup, compare its timestamp with the affected period.
A restore can reintroduce text changed or deleted after that snapshot.
Review that consequence before a cutover. In an isolated restore, check a
known edit and deletion, their original IDs and sequence positions, and
receipt and report references. Older records without revision fields start
at zero. Never delete the placeholder to repair a sequence gap.

Run `npm run build` followed by `node infra/recovery/rehearse.mjs` on
a disposable Linux Docker host. The rehearsal compares observed IDs with
MongoDB, checks guest room closure on Redis restart and fails if any measured
recovery interval reaches 30 seconds. Foundation CI also runs the separate
[collector outage check](monitoring.md#private-request-logs-on-local-linux-docker).

## Browser recovery checks

1. Interrupt a guest join acknowledgement on a test socket. Expect retries
   after 1, 2 and 4 seconds unless the server asks for a longer delay. A
   manual retry remains available. Disconnect before the room deadline and
   confirm the local transcript and draft disappear on expiry or tab resume.
2. Drop a message update without dropping the connection. A visible chat
   checks for a higher mutation count on focus and every ten seconds. The
   count comes from presence responses or a one-message history read during
   a block. Refresh displayed pages from newest to oldest, then resume new
   sequences. An unchanged count avoids a full history scan. This check
   depends on service availability and browser timer scheduling.
3. Simulate a failed read or delivery acknowledgement. Expect at most four
   retries for transient errors, targeting the latest cursor. A new target
   supersedes the previous retry. A temporary session refresh failure uses
   exponential reconnect delays up to 30 seconds with server retry delays
   taking precedence. Confirmed loss of the session requires sign-in.
