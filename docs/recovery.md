# Datastore recovery

MongoDB stores the durable account, session, chat, and receipt data. The
single-member replica set enables transactions and needs an independent
backup. Redis is configured for ephemeral data. A full Redis restart
removes rooms, room histories, presence, and rate-limit counters.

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
restricted to operators. It contains account and chat data.

Restore to an empty verification database in a disposable Compose
project. Set `COMPOSE_PROJECT_NAME` and `MESSAGING_PORT` for that separate
project before starting its MongoDB replica set.

```sh
docker compose up -d mongo-init
docker compose exec -T mongo mongorestore --archive --gzip --stopOnError \
  --nsInclude='messaging_app.*' --nsFrom='messaging_app.*' --nsTo='restored.*' \
  < messaging-app.archive.gz
docker compose exec -T mongo mongosh --quiet --norc restored \
  --eval 'db.getCollectionNames().sort().forEach(name => print(name, db[name].countDocuments({})))'
```

Compare the restored collection counts, indexes, and selected message IDs
with the backup record. For a real failover, restore to replacement storage
first and verify it before repointing the app and resuming writes. Keep the
archive and verified old storage until the incident is closed.

## Recover the hosted Atlas deployment

The AWS stack uses MongoDB Atlas. The local `mongo` service and volume are
absent from its Compose configuration. Use the Atlas project and the
approved backup or export for a recovery. Restore into replacement storage
and verify it before switching the AWS runtime secret. Recheck the Atlas
network access entry and the host's outbound Atlas addresses if the cluster
hostname or node addresses change. Confirm readiness on all three API
replicas after the switch. [AWS Atlas networking](../infra/aws/demo-host.md#verify-atlas-egress)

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
