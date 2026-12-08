# Atlas backups in Mumbai

Atlas remains the application's database. The existing Mumbai host creates
at most one compressed archive per UTC day, with a 1 GiB limit, in a
private S3 Standard bucket. S3 uses its managed AES-256 encryption and
expires each object after seven days. Lifecycle processing can occur after the expiration boundary.
The archive preserves profiles, chats, messages, receipts, blocks, and
reports. Login sessions and Redis guest rooms are excluded. Users sign in
again after a restore.

## Prepare the host

1. Validate and deploy `atlas-backup.yml` in `ap-south-1` with the existing
   EC2 IAM role name as `HostRoleName`. Record the `BackupBucketName`
   output in the private operator handoff. The host can create daily
   objects. The operator uses separate read credentials to recover them.
2. Create a dedicated Atlas database user with the `read` role on
   the database named in the host’s live Atlas URI. Keep the existing exact EC2 IP allowlist entry. On the
   encrypted host volume, place a root-only MongoDB Tools configuration
   file at `/etc/messaging-app/backup/atlas-tools.json`. It must contain
   the read-only connection URI under the `uri` key. Use a private
   operator channel for that value. Keep the settings file at
   `/etc/messaging-app/backup/settings.env` mode 0600 with
   `BACKUP_BUCKET` set to the stack output.
3. Create `/var/lib/messaging-backup` mode 0700 for the encrypted-volume
   scratch file and lock. Create `/etc/messaging-app/backup/control`
   mode 0755 inside the root-managed backup directory. The three API
   containers mount the control directory read-only. Keep its contents
   limited to the transient pause marker.
4. Install the reviewed host scripts and Compose overlay from
   `infra/deploy` into the host's pinned checkout. Use the existing
   signed release pipeline to deploy the matching API image. Confirm
   that all three API containers expose their internal backup status
   on container loopback and can see the same marker. The public Nginx
   routing does not expose that endpoint.
5. Cache the MongoDB image pinned by `atlas-backup.py` on the host and
   install the three systemd units in `/etc/systemd/system`. Reload
   systemd and enable `atlas-backup-recover.service`. Leave the timer
   disabled for the first manual backup and restore verification.

## Run and verify

Start the trial in an approved maintenance window. Keep manual Atlas
writes and schema changes outside that window.

```sh
sudo systemctl start atlas-backup.service
sudo journalctl -u atlas-backup.service -n 30 --no-pager
```

The job waits for the three replicas to finish earlier writes, then
exports the database. New durable writes receive a temporary unavailable
response while reads, login-session refreshes and guest rooms continue
to work. The dump itself has a 45-second deadline. The host reopens writes
after the dump container has stopped, before uploading. The S3 upload must
return the exact SHA-256 checksum and is conditional on the daily key
being absent. A same-day duplicate is an error. Check the existing object
using the operator account before retrying.

A failed run appears in the service journal. The stop hook removes the
pause only after confirming that the dump container is gone. If Docker
was unavailable, restore it and run
`sudo systemctl start atlas-backup-recover.service`. Inspect the result
before running a backup or deploying another release. The boot unit
performs the same reconciliation.

Using the operator's S3 recovery permission, verify the uploaded checksum
and restore the archive inside AWS to an empty, isolated MongoDB target.
Verify the collection counts and indexes, sample a few stable message
IDs, and confirm that any included report references and direct-chat
blocks are intact. The target must contain no login-session collection
from the archive. Keep the target offline from the live application and
remove it following verification.

After the trial succeeds, enable the daily timer with
`sudo systemctl enable --now atlas-backup.timer`. It runs at 04:00 India
time. Check the timer and last backup result during normal operator
reviews. For production recovery, verify the replacement datastore before
switching the live runtime secret. A rollback of the application images
and a datastore restore are separate operations.

To retire the backup, disable the timer and stop jobs before removing
the host grant. The S3 bucket and its protection policy are retained on
stack deletion. After the final archive expires, the bucket owner can
remove the empty retained bucket.
