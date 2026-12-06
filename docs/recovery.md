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

## Recover Redis

Check internal readiness and the Redis status in Grafana. Bring Redis
back in the existing project with `docker compose up -d redis`, then
check that all API replicas are ready and sockets reconnect. Account
clients resume persistent chat from MongoDB. Old guest rooms close and
participants can create or join a new room. Restart an API replica if it
fails to reconnect after Redis is healthy.
