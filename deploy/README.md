# Putting this on a VPS

Ubuntu 24.04. Caddy in front on 80/443; this app on 127.0.0.1:3000 where the
internet cannot reach it. Other sites join the same Caddy on their own localhost
ports — 3001, 3002 — rather than public ones.

    internet :443 ──► Caddy ──► 127.0.0.1:3000   this dashboard
                        └────►  127.0.0.1:3001   habushop.com
                        └────►  127.0.0.1:3002   the next one

## Layout

    /srv/reels/app       the code, and .env beside it
    /srv/reels/app/data  queue.db, config.json, credentials.json  ← the backups that matter
    /srv/reels/videos    MEDIA_ROOT: the only folder the dashboard may browse

## Version control and going back

The working tree is a git repo, and the server carries a bare copy at
`/srv/reels/repo.git`. `deploy/push.sh` still ships a tarball — it does not
deploy from git — but it stamps what it sent into `/srv/reels/app/.deployed`,
and the dashboard shows that hash next to the Graph version. "Is my fix
actually running?" is now a glance rather than an ssh session.

    git push vps main          # history to the server
    ./deploy/push.sh           # code to the server, stamped

Pushing from a dirty working tree is allowed and says so loudly — the stamp
reads `+local-changes`, because a deploy you cannot check out again is not one
you can go back to.

To put an older commit on the server:

    git --git-dir=/srv/reels/repo.git archive <commit> | tar x -C /srv/reels/app
    systemctl restart fb-reels-scheduler

`data/` and `.env` are not in the repo and are not touched by that — the queue
and every token stay where they are.

## SSH

Key only. `PasswordAuthentication no` and `PermitRootLogin prohibit-password`
live in `/etc/ssh/sshd_config.d/10-hardening.conf`.

**The number matters.** sshd takes the first value it sees for a keyword, the
`Include` sits near the top of `sshd_config`, and `50-cloud-init.conf` says
`PasswordAuthentication yes`. Anything numbered above 50 is read later and
loses — which is why `60-cloudimg-settings.conf` has been saying `no` to no
effect. Numbered 10, it wins.

Two keys are authorised for root: `gng-deploy` (the owner's machine) and
Hostinger's managed key, which their panel can restore. Losing one is not
losing the box.

`fail2ban` bans a host after 4 failures in 10 minutes, for an hour. Its jail
names the real unit — `_SYSTEMD_UNIT=ssh.service` — because on Ubuntu 24.04 the
unit is `ssh`, not `sshd`, and the stock filter only works through a fallback.

## Order of work

1. `apt` update, a `reels` system user, Node 20+, Caddy.
2. Code to `/srv/reels/app`, `npm ci --omit=dev`.
3. `.env` written on the server — never pasted into a chat.
4. `fb-reels-scheduler.service` → `/etc/systemd/system/`, enable it.
5. `Caddyfile` → `/etc/caddy/`, reload.
6. Firewall: **22, 80, 443 only.** Everything else stays on localhost.
   Then key-only SSH and fail2ban — see the SSH section above.
7. Videos across by rsync, or through the dashboard's own upload box.

## PINK INNER has its own copy

`https://scheduler.pinkinner.com` is a second, separate install on the PINK INNER
server: same layout under `/srv/reels`, but its own queue, tokens and accounts.
It serves only that brand's Page, so it never competes with this one for a slot.
Port 3000 belongs to the shop there, so its `.env` has `PORT=3100`, plus
`REQUIRE_LOGIN=1`: it will not start until the first account exists.

    REELS_HOST=root@<pink inner server> ./deploy/push.sh
    sudo -u reels npm run create-admin      # asks for email and password

Never add the same Page to both copies — each would post it.

## Photo posts

One folder of pictures is one post: up to 10 `.jpg`/`.png`, shown in filename
order, 4:5 to 1.91:1, 8 MB each, with an optional `caption.txt`. Use **Add photo
posts…** on the Videos tab and pick the folder that holds them. They take turns
with reels in the same queue and go to the Page and, if linked, to Instagram.

## Which copy is allowed to post

Two copies both see the same slot fall due and both post, so two reels go out at
once. This has happened once already. **Exactly one copy may run without
`AUTOPILOT=off`.**

Since 5 August 2026 that copy is this VPS. The Windows machine carries
`AUTOPILOT=off` in its own `.env` and is a test box. Swapping them back means
adding the line here and removing it there — in that order, never the reverse.

    AUTOPILOT=off npm start      # a standby: dashboard yes, posting never

The line is enforced in `uploadOne` and `uploadBatch`, so it covers autopilot,
Post now, bulk uploads and anything else that reaches Facebook — not just the
timer. The dashboard of a standby copy shows a "Standby — cannot post" pill and
says so on the autopilot card. It used to show "Autopilot: On" and a full plan
of times while being incapable of posting a single reel.

The pause switch inside the dashboard cannot do this job — it lives in the
shared config, so pausing one copy pauses the other too.

`AUTOPILOT=off` stops posting, not everything. The insights refresh — views and
likes read back every six hours — keeps running, deliberately: it only issues
GETs to Graph, so two copies doing it costs a few duplicate reads and nothing
else. Posting is the only thing where a second copy does damage.

## Cutting over

1. Add `AUTOPILOT=off` to the old machine's `.env` and restart it.
2. Re-copy `data/` if the queues have drifted, and send any missing videos.
3. Comment out `AUTOPILOT=off` here, `systemctl restart fb-reels-scheduler`.
4. Check `journalctl -u fb-reels-scheduler` — the standby line should be gone.

Step 1 first, always: for a moment in the middle nobody is posting, which is
survivable. Do it the other way round and for that same moment both are.

## .env on the server

    HOST=127.0.0.1          # Caddy is the only way in; never 0.0.0.0
    PORT=3000
    MEDIA_ROOT=/srv/reels/videos
    FB_GRAPH_VERSION=v23.0
    SESSION_SECRET=<32+ random bytes, so a redeploy does not log everyone out>
    # ANTHROPIC_API_KEY=    # only if AI captions are wanted; presets need no key

The Facebook Page token is not here — it is saved through the dashboard into
`data/credentials.json`.

## Before it is reachable from the internet

- Delete the `test-admin@local.test` account. Its password was typed in a chat.
- `MEDIA_ROOT` set, or any signed-in account can list files anywhere on the box.
- Confirm the app is bound to 127.0.0.1: `ss -ltnp | grep 3000` must not say
  `0.0.0.0`. The app refuses to start on a public address with no accounts, but
  it cannot tell whether a firewall is in front of it.

## Backups

`data/` is the whole system — the queue, the schedule, the history of what went
out, and every secret the app holds. The videos can be uploaded again; this
cannot.

`reels-backup` in this folder is the nightly job. Install it and it takes one
dated tarball of everything that matters:

    sudo install -m 755 deploy/reels-backup /etc/cron.daily/reels-backup
    sudo /etc/cron.daily/reels-backup          # run it once to be sure

    /srv/backups/reels-2026-08-05.tar.gz
      queue.db           via sqlite .backup, so the WAL is included
      credentials.json   Page token + AI key + Telegram bot
      config.json        slots, categories, presets
      session-secret     if one was generated rather than set in .env
      thumbs/            the only picture left of a reel whose file was freed

Kept 14 days, mode 600, in a directory that is now 700 — it holds a live Page
token, and it was world-readable until that was noticed.

**A nightly `config.json` and `queue.db` is not enough**, which is what this used
to do. It left `credentials.json` out of every backup taken, so losing the box
meant generating the Page token, the API key and the bot token again by hand.

To restore:

    sudo systemctl stop fb-reels-scheduler
    sudo -u reels tar xzf /srv/backups/reels-YYYY-MM-DD.tar.gz -C /srv/reels/app/data
    sudo rm -f /srv/reels/app/data/queue.db-wal /srv/reels/app/data/queue.db-shm
    sudo systemctl start fb-reels-scheduler

Stop first, and drop the WAL: it belongs to the database that was just replaced,
and SQLite will happily apply it to the new one.

## Off the box: hourly, over Telegram

The nightly tarball above is on the same disk as the thing it protects, which
covers a bad deploy and not a dead VPS. So the app also sends itself to a
Telegram chat every hour — see `server/backup.js`. Set the bot up under
**Settings → Telegram**; nothing is sent until it is.

**Two files, never one:**

    reels-data-YYYY-MM-DD-HH-MM.tar.gz    ~1 MB
      data/queue.db  data/config.json  data/credentials.json
      data/session-secret  data/thumbs/  .env

    reels-code-YYYY-MM-DD-HH-MM.tar.gz    ~130 KB
      server/  web/  deploy/  package.json  package-lock.json
      .env.example  README.md

Separate because standing the code up on a new box and pouring the data into it
are two jobs done at two moments. One combined file means unpacking everything
to get at either half, and makes it easy to restore a stale database over a good
one by accident.

**The videos are not in either.** Hundreds of megabytes, Telegram refuses
anything over 50 MB from a bot, and they can be uploaded again. Everything that
cannot be made again is in here.

Rebuilding on a fresh VPS, from nothing but those two files:

    mkdir -p /srv/reels/app && cd /srv/reels/app
    tar xzf reels-code-….tar.gz              # the program
    tar xzf reels-data-….tar.gz              # data/ and .env, straight into place
    npm ci --omit=dev
    cp deploy/fb-reels-scheduler.service /etc/systemd/system/
    cp deploy/Caddyfile /etc/caddy/ && systemctl reload caddy
    systemctl enable --now fb-reels-scheduler

The data archive is laid out to match the app, so both extracts land where they
belong and nothing has to be moved. That was worth getting right: an earlier
version flattened it and put `.env` inside `data/`, which restores cleanly and
leaves the new box with no configuration at all.

Then re-upload the videos — through the dashboard's drop zone, or rsync into
`MEDIA_ROOT`.

**Who can read that chat can read the Page token.** `credentials.json` carries
the Facebook token, the AI key and the bot's own token, because a restore
without them is not a restore. Send the backups to a chat with yourself, not to
a group.

A standby copy (`AUTOPILOT=off`) does not send backups — its queue is the stale
one, and two copies filling the same chat with near-identical archives makes it
unclear which to restore.
