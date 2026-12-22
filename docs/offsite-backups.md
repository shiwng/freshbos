# Off-site backups

**Settings → Backups → Off-site backups** (owner only) copies your books and your uploaded
files to storage you control, outside your Cloudflare account, every day or every week. If your
Cloudflare account is ever unavailable, you still have your data.

It works with **Google Drive** or any S3-compatible storage: Cloudflare R2 in **another** account,
Backblaze B2, AWS S3, Wasabi, or a NAS running MinIO. Everything is encrypted with your backup
passphrase before it leaves Freshbos, so the storage provider can't read it.

## What gets copied

Each backup is a folder in the bucket:

```
<folder>/backups/freshbos-2026-12-20T02-00-00-000Z/database.sql.enc
<folder>/backups/freshbos-2026-12-20T02-00-00-000Z/manifest.json.enc
<folder>/files/receipts/....pdf.enc
```

- `database.sql.enc`: the same `database.sql` as **Download backup** and `pnpm run backup`
  (every record, password hashes, bank credentials and Settings secrets), encrypted.
- `manifest.json.enc`: when it was made, the row count of each table, and which files in `files/`
  this backup needs.
- `files/`: every file kept in your R2 bucket (receipts, attachments, logos, project files,
  signed agreements).
  A file is copied once and copied again only if it changes, so later backups are quick. Files
  deleted in Freshbos stay in `files/` while an older kept backup still needs them, and are pruned
  automatically once the last backup that referenced them ages out.

Freshbos keeps the number of backup folders you choose (14 by default) and deletes older ones.

The backup runs in the background (the Durable Object's alarm). The first one copies every file
and may take a few runs for a large business; Settings → Backups shows its progress, the last
good backup and the last failure.

**When a backup fails**, the owner gets an email (and a notification) once, and Freshbos tries
again after 1, 3, 6, 12 and then every 24 hours. If the last good backup is older than the
schedule plus a margin (a day for daily backups, two for weekly), the owner sees a warning when
they next sign in, and the backup is tried again then.

## Your backup passphrase

You choose the passphrase (12 characters or more) when you set it up. Freshbos derives the
encryption key from it (PBKDF2-SHA256, AES-256-GCM). It's stored in Freshbos encrypted with
`SETTINGS_ENCRYPTION_KEY`, so backups can run unattended, but **only the passphrase can decrypt
the copies**: not your Cloudflare account, not `SETTINGS_ENCRYPTION_KEY`.

Write it down somewhere outside Freshbos (a password manager). Without it, nobody can restore
the off-site copies. A new passphrase applies to new copies (and every file is copied again with
it); older copies still need the old one.

## Set it up

### Google Drive

Freshbos uses the non-sensitive `drive.file` scope, so it can only see the backup folder and
encrypted backup files it creates — never the rest of your Google Drive. Each Freshbos install uses
its own Google Cloud OAuth 2.0 client.

1. In [Google Cloud Console](https://console.cloud.google.com/), create or select a project and
   enable the **Google Drive API** (**APIs & Services → Library → Google Drive API → Enable**).
2. Configure the **OAuth consent screen** (**Google Auth Platform → Audience / Branding**):
   - Choose **External** (or **Internal** if you use Google Workspace).
   - Add the non-sensitive scope `https://www.googleapis.com/auth/drive.file`.
   - If the app stays in **Testing** mode, add your Google account under **Test users** (note:
     Google expires Testing-mode refresh tokens after 7 days; publish the app or use an Internal
     Workspace app to keep refresh tokens long-lived).
3. Create credentials (**APIs & Services → Credentials → Create Credentials → OAuth client ID**):
   - Application type: **Web application**
   - Authorized redirect URI:
     ```
     <APP_URL>/api/backups/offsite/google/callback
     ```
     For example, `https://books.example.com/api/backups/offsite/google/callback` (one redirect URI
     works for every business on a multi-business install).
   - Copy the **Client ID** and **Client Secret**.
4. Set the secrets on your Cloudflare Worker (along with `APP_URL` and `SETTINGS_ENCRYPTION_KEY`):
   ```sh
   pnpm exec cf workers secrets update GOOGLE_CLIENT_ID --type secret_text
   pnpm exec cf workers secrets update GOOGLE_CLIENT_SECRET --type secret_text
   ```
   For local development (`pnpm run dev`), add `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` to
   `.dev.vars`.
5. In Freshbos, open **Settings → Backups → Off-site backups**, select **Google Drive**, choose a
   folder name (default `Freshbos Backups`), and click **Connect Google Drive** (it asks for your
   Freshbos password). After signing in with Google, choose a backup passphrase, schedule and
   copies to keep, and click **Save off-site backups**.

If your Google token ever expires or is revoked (`invalid_grant`), Freshbos marks the backup
failed, emails the owner once, and shows a **Reconnect Google Drive** banner in Settings → Backups.

### S3-compatible bucket

Make a **private** bucket, and an access key that can only use that bucket. Then in Settings →
Backups → Off-site backups, choose **S3-compatible bucket**, fill in the endpoint, region, bucket,
a folder (optional) and the key, press **Test connection**, choose the passphrase, how often and
how many copies to keep, and **Save** (it asks for your password).

The key needs to put, get, list and delete objects in the bucket (and multipart uploads, for big
files). Getting manifests lets Freshbos prune copied files that no kept backup needs any more (if
read access isn't granted, backups still run and pruning is skipped).

The endpoint must be a public address (not a private network or `localhost`, except an
`http://localhost` endpoint in development), and redirects aren't followed. **Test connection**
uses the saved secret access key only for the saved endpoint, bucket and access key: to test
another one, type the secret again.

Off-site backup settings are never in a backup file, and restoring a backup never changes them.

### Cloudflare R2 (another account)

Use a different Cloudflare account from the one Freshbos runs on, so one account problem can't
take both.

1. In the other account: **Storage & databases → R2 → Create bucket** (for example
   `freshbos-backup`).
2. **R2 → Manage API tokens → Create API token**: permission **Object Read & Write**, applied to
   that bucket only. Copy the **Access Key ID** and **Secret Access Key**.
3. In Freshbos:
   - Endpoint: `https://<account id>.r2.cloudflarestorage.com` (shown on the token page as the
     S3 endpoint, without the bucket)
   - Region: `auto`
   - Bucket: `freshbos-backup`

### Backblaze B2

1. **Buckets → Create a Bucket**: files **Private**.
2. **Application Keys → Add a New Application Key**: allow access to that bucket only, type
   **Read and Write**. Copy the **keyID** and the **applicationKey** (shown once).
3. In Freshbos:
   - Endpoint: the bucket's **Endpoint** with `https://` in front, for example
     `https://s3.us-west-004.backblazeb2.com`
   - Region: the middle of the endpoint, for example `us-west-004`
   - Access key ID: the keyID; secret access key: the applicationKey

### AWS S3

1. **S3 → Create bucket** in a region near you, with **Block all public access** on.
2. **IAM → Users → Create user** (no console access), with this policy (put your bucket name in):

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [
       {
         "Effect": "Allow",
         "Action": ["s3:ListBucket"],
         "Resource": "arn:aws:s3:::freshbos-backup"
       },
       {
         "Effect": "Allow",
         "Action": ["s3:PutObject", "s3:GetObject", "s3:DeleteObject", "s3:AbortMultipartUpload"],
         "Resource": "arn:aws:s3:::freshbos-backup/*"
       }
     ]
   }
   ```

3. The user → **Security credentials → Create access key**. Copy both parts.
4. In Freshbos:
   - Endpoint: `https://s3.<region>.amazonaws.com`, for example `https://s3.us-east-1.amazonaws.com`
   - Region: the bucket's region, for example `us-east-1`

### Good to know

- Add a lifecycle rule on the bucket that aborts incomplete multipart uploads after a day (B2 and
  R2 do it for you). An upload cut off by a deploy otherwise leaves parts behind.
- If your provider supports it, turn on versioning or object lock for the bucket: then even
  someone with the key can't delete your backups for good.
- `http://` endpoints are refused, except `http://localhost` in local development (MinIO).

## Restore from an off-site copy

### Restore from Settings (recommended)

If your Freshbos install is running and has an off-site destination saved:

1. Open **Settings → Backups → Off-site backups** (owner only).
2. Under **Copies in Google Drive** or **Copies in this bucket**, find the backup you want (newest first) and click **Restore**.
3. Confirm with your Freshbos password (plus two-factor code if enabled) and the **backup passphrase** for that copy.

Freshbos decrypts `database.sql.enc` inside the Durable Object, saves a restore point first, replaces this business's database in one transaction (keeping your off-site backup settings unchanged), and copies the backup's uploaded files back into your R2 bucket in batches in the background. You can watch file-restore progress in **Settings → Backups → Off-site backups**.

### Restore on a new deployment (first-run setup)

If your Cloudflare account was lost and you deployed a fresh Freshbos instance:

1. Open the new deployment's first-run setup wizard and click **Restore from an off-site backup**.
2. Enter your S3-compatible bucket details (and `SETUP_TOKEN` or the one-time setup code from the Worker log), then click **Find backups**.
3. Pick the copy to restore, enter its **backup passphrase**, and click **Restore backup**.

Once the database is restored, sign in with your restored owner account while uploaded files finish copying back into R2 in the background.

### Restore from the command line

You can also decrypt and restore a copy manually using the CLI. You need the passphrase, a copy of the Freshbos repository with `pnpm install` done, and a
running Freshbos to restore into (the same one, or a new deployment: see
[deploy-cloudflare.md](deploy-cloudflare.md)).

1. **Download the folder** from your storage:
   - From **Google Drive**: open the `Freshbos Backups` folder in Google Drive (or use
     [rclone](https://rclone.org/)), download the `backups/freshbos-<time>/` folder you want and
     the `files/` folder, and unzip them into `./offsite` so `./offsite/backups/...` and
     `./offsite/files/...` sit side by side.
   - From an **S3-compatible bucket**, for example with the
     [AWS CLI](https://aws.amazon.com/cli/) or [rclone](https://rclone.org/):

     ```sh
     aws s3 sync s3://freshbos-backup/freshbos ./offsite --endpoint-url https://<account id>.r2.cloudflarestorage.com
     ```

   You only need one `backups/freshbos-<time>/` folder (the newest is usually right) and `files/`.

2. **Decrypt it.** Every `.enc` file under the folder is decrypted into `./restored`, keeping the
   folders:

   ```sh
   BACKUP_PASSPHRASE='your passphrase' pnpm run decrypt-backup --in ./offsite --out ./restored
   ```

   Leave out `BACKUP_PASSPHRASE` to be asked for it. A wrong passphrase, or a damaged or cut-off
   file, is reported and nothing half-decrypted is kept.

   Each file also records where it belongs (its backup folder, or its file's key), and a file
   found in another file's place, such as one backup's database copied into another's folder, is
   refused. Keep the folder layout so this can be checked. Files written by earlier versions don't
   record it: they still decrypt and restore, with a warning, and a restored file is then
   checked against the SHA-256 its record has, where there is one.

3. **Restore the database**, from the command line:

   ```sh
   ADMIN_SEED_TOKEN=... pnpm run restore --url https://books.example.com --file restored/backups/freshbos-<time>/database.sql --yes
   ```

   or in **Settings → Backups → Restore from backup** with that `database.sql`.

4. **Upload the files** to the new deployment's R2 bucket, with the same keys (run from the
   repository, logged in with `pnpm exec cf auth login`):

   ```sh
   (cd restored/files && find . -type f | sed 's|^\./||') | while read -r key; do
     pnpm exec cf r2 objects put "$key" --bucket-name freshbos-receipts --file "restored/files/$key"
   done
   ```

   For a business other than the first, put each file under `b/<business id>/` in the bucket
   (`"b/biz_.../$key"`).

A new deployment also needs the same `SETTINGS_ENCRYPTION_KEY` to read the secrets saved in
Settings (SMTP password, API keys); without it, enter them again. The off-site backup settings
themselves aren't in the backup: set them up again on the new deployment.
