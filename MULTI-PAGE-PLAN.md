# Multi-Page support — plan and handoff

**Written 5 Aug 2026, against commit `fd0a9db`. Updated 5 Aug 2026 at `6579f4b`.**

This document exists so the work can be picked up by someone — or some other
session — with none of the conversation that produced it. It is written to be
read top to bottom once, then used as a checklist.

## Status

Stages 1, 2 and 4 of §8 are **built, tested and committed on `main`. Nothing has
been deployed** — the VPS is still running the single-page code, and the owner
has said deployment happens last, after everything else is verified.

| Stage | State |
|---|---|
| 1. Data layer | done — `30360c6` |
| 2. Server logic | done — `2003146` |
| 3. Token flow (`/me/accounts`) | **skipped on purpose** — see §3 |
| 4. Dashboard | done — `f9e47c6` |
| — two-page prep | done — `6579f4b` |
| 5. Verify | done — one full cycle with two Pages, `1c39f04` |
| 6. Deploy | **done** — `95facc1` live on the VPS since 2026-08-05 19:07Z |

Where this document and the code disagree, the code is right — the differences
are called out in place below, each marked **Changed**.

The second Page is ready to be added but has not been: **HIBS**, Facebook Page
id **`1159949287211496`** — a Clothing shop with no followers yet. Adding it
needs its token pasted into the dashboard by the owner.

**The id in the Page's URL is not the id Graph wants.** HIBS lives at
`facebook.com/profile.php?id=61593076133536`, and that number is useless to the
API — `/61593076133536` answers *"does not exist, cannot be loaded due to
missing permissions, or does not support this operation"*, which reads exactly
like a permissions problem and is not one. The id Graph knows it by came out of
`/me/accounts` and is the one above. Take Page ids from `/me/accounts`, never
from the address bar.

The first Page is really called **HABU SHOP** (`1216601558205466`, Electronics
shop) — worth renaming "Page 1" to that.

---

## 0. The message to start a fresh session with

Kept here so it survives with everything else. Paste this, nothing more:

> This is a **live** system — a real Facebook Page posts to a schedule from a
> VPS, unattended. Treat it that way.
>
> The project is at `D:\scheduler for fb video`. **Read `MULTI-PAGE-PLAN.md`
> in full before touching anything**, especially §2 (the traps this system has
> already sprung) and §9 (how to test without touching anything real).
>
> Your job is the Page layer described in that document. Start at stage 1 in
> §8 and work down. It is fine to disagree with the plan — say so before
> implementing, do not silently do something else.
>
> Rules that matter more than speed:
> - Never deploy between the posting slots: 08:00, 20:00, 23:00 Asia/Dhaka.
> - Exactly one copy may post. The VPS posts; this Windows machine has
>   `AUTOPILOT=off` and must keep it.
> - Test on a throwaway copy, never on the live machines or the real database.
> - Back up before any migration. Verify by restoring, not by assuming.
> - Never put a token or password in chat. They go in through the dashboard.
>
> SSH to the VPS works from this machine with the existing key. Deploy with
> `./deploy/push.sh`. Reply in Banglish (Bengali in Latin script) — that is how
> the owner writes.

---

## 1. Where things stand

One Facebook Page, posting on a schedule from a VPS.

    Windows  D:\scheduler for fb video    a test box. AUTOPILOT=off in .env.
    VPS      root@187.127.217.44          the one that posts
             /srv/reels/app               code, .env beside it
             /srv/reels/app/data          queue.db, config.json, credentials.json
             /srv/reels/videos            MEDIA_ROOT
             /srv/reels/repo.git          bare git remote (`git push vps main`)
             https://video.habiburrahman.cloud   behind Caddy, login required

    Ubuntu 24.04 · Node 22 · systemd unit `fb-reels-scheduler` · runs as `reels`
    SSH is key-only. fail2ban is on. Deploy with `./deploy/push.sh`.

**Current shape of the data.** One page, three categories, **119** videos, 6 of
them on Facebook. Autopilot posts one video per time slot per category, taking
whichever is next by serial.

**Changed.** This said 122 when it was written; the database has held 119 since
before the migration ran. Any check that counts rows should count 119.

The migrated page is called **"Page 1"**, because `credentials.json` had a blank
`pageName` to build it from. It can be renamed from Settings → Facebook without
touching the id the videos point at.

    config.json   { folder, timezone, …, categories: [ {…}, {…}, {…} ] }
    credentials.json  { pageId, token, pageName, savedAt, anthropic:{…}, telegram:{…} }
    videos table  … category_id TEXT …

The Page token is a **PAGE** token and **never expires**. It cannot list other
Pages — `/me/accounts` on it answers *"Tried accessing nonexisting field
(accounts)"*. Adding pages therefore needs a **User** token, once.

**What else is running:** hourly Telegram backup (two archives, data and code),
Telegram alerts on post/failure/token, insights read back every six hours, a
nightly on-disk tarball. All described in `README.md` and `deploy/README.md`.

---

## 2. Ground rules — read before touching anything

These are not style preferences. Each one is a trap that has already been hit
on this system.

1. **Exactly one copy may post.** A copy started with `AUTOPILOT=off` refuses
   every publish path. Two copies without it both take the front of the same
   queue — two reels once went out one second apart. The VPS is the one that
   posts; Windows carries `AUTOPILOT=off`. Never remove it from both.

2. **Never deploy inside a posting window.** Slots are 08:00, 20:00 and 23:00
   Asia/Dhaka. A deploy restarts the service.

3. **Test on a throwaway copy, never on the real machines.** The recipe is in
   §9. It has caught real bugs every time it was used.

4. **`data/` and `.env` are not in git and are not shipped by push.sh.** The
   queue and every token live there.

5. **Secrets never go through chat.** Tokens are pasted into the dashboard,
   which writes them to `data/credentials.json` (mode 600).

6. **GNU tar on Windows treats `C:\…` as a remote host.** Anything that shells
   out to tar must write to stdout, not to a path. `server/backup.js` shows the
   pattern.

7. **sshd and fail2ban config ordering matters** — see `deploy/README.md`.
   Not relevant to this work, but do not "tidy" those files.

---

## 3. What is being built

A Page layer above the existing Category layer.

    Page   (its own Facebook token, its own video folder, its own on/off)
     └── Category   (time slots, presets, product link, hashtags)  ← unchanged
          └── Video

Decisions already made with the owner:

| Question | Answer |
|---|---|
| How are Page tokens supplied? | Paste **one User token**; the app calls `/me/accounts`, lists the Pages, the owner ticks the ones to add, and the app stores each Page's own token. All the Pages are under the same Facebook account, so one User token reaches all of them. A manual per-Page paste stays available as a fallback. |
| Video folders | **One folder per Page**, under `MEDIA_ROOT`. |
| Viewing | Both. An "All pages" overview for looking, but **editing and posting require one Page to be selected**. |
| How many Pages | 1–5, not fixed. Build it as a list, do not hard-code two. |

**The User token is not stored.** It is used once to fetch the Page tokens and
then discarded. It expires in 60 days and carries far more authority than any
Page token; keeping it buys nothing.

**Changed — the discovery flow was not built.** The owner asked for it to be
left out for now, so Pages are added the fallback way: one paste per Page, of
that Page's own token, in Settings → Facebook → Add a Page. Everything else in
this document assumed only that a Page ends up in `credentials.json` keyed by
its Facebook id, which this does, so nothing downstream changes.

`listPagesForUserToken` in §5 is therefore **not written**. Adding it later is
one Graph call plus a route and a picker; nothing has to be undone first.

**Changed — the folder rules have two cases, not one.** A Page added through
the dashboard gets its own subfolder, as planned. The Page an existing install
was *migrated* into keeps `folder: ""`, meaning the root itself — its videos
were already sitting there and giving it a subfolder would break every stored
path. The scanner skips other Pages' folders when it walks that root, or a
recursive import into the first Page would swallow the second Page's reels.

---

## 4. Data model

### 4.1 `data/config.json`

Everything that describes *how the owner works* stays global. Everything that
describes *a Page* moves into it.

```jsonc
{
  "folder": "/srv/reels/videos",   // the root; each page gets a subfolder
  "timezone": "Asia/Dhaka",
  "startDate": "", "skipWeekdays": [],
  "language": "English", "hashtagCount": 6,
  "deleteAfterUpload": false,
  "autoUpload": true,              // autopilot master
  "systemPaused": false,           // emergency stop, everything
  "telegramBackup": true, "telegramBackupAt": null,
  "telegramAlerts": true, "tokenAlertAt": null,

  "pages": [
    {
      "id": "habushop",            // slug, stable, referenced by videos
      "name": "Habushop",
      "pageId": "1216601558205466",// the Facebook Page id
      "enabled": true,             // pause one page without touching the others
      "folder": "habushop",        // subfolder under config.folder
      "categories": [ /* exactly the shape they have today */ ]
    }
  ]
}
```

`categories[]` does **not** change shape. `timeSlots`, `autoLastPostedAt`,
`productLink`, `linkLabel`, `fixedHashtags`, `hashtagPool`, `styleSamples`,
`captionInstructions`, `presets` all stay per category.

**Migration.** `loadConfig()` already migrates a pre-categories config
(`migrateToCategories`). Add the same kind of step: if `pages` is absent and
`categories` is present, wrap them into a single page built from
`credentials.json`'s `pageId` / `pageName`. Keep `slugify` for the id. Delete
the top-level `categories` afterwards the way `MOVED_TO_CATEGORY` already does.

### 4.2 `data/credentials.json`

```jsonc
{
  "pages": {
    "1216601558205466": { "token": "…", "name": "Habushop", "savedAt": "…" }
  },
  "anthropic": { "apiKey": "…", "savedAt": "…" },
  "telegram":  { "botToken": "…", "chatId": "…", "savedAt": "…" }
}
```

Keyed by **Facebook Page id**, not by the config slug — the slug is a display
concern and could be renamed; the Facebook id is what the token belongs to.

Migrate the existing flat `pageId`/`token`/`pageName` into `pages` on first
read, then stop writing them. `credentials.js` already has `readStore` /
`writeStore` helpers that merge rather than overwrite; use them.

**Changed — the flat fields are copied, not moved.** They stay on disk until a
fresh token is saved for that same Page. This runs unattended on a VPS: if the
code is ever rolled back to a version that only knows the flat fields, it has to
still find its token. They stop being *read* the moment `pages` exists.

`loadCredentials()` currently returns `{pageId, token, …}` and has many callers.
Replace it with something explicit — `loadPageToken(fbPageId)` — and convert
every caller rather than leaving a "primary page" fallback. A silent fallback to
page one is exactly how a video ends up posted to the wrong Page.

Callers today: `fbReels.js` (`credentials()`), `insights.js`, `alerts.js`,
`backup.js`, `autopilot.js` (presence check only), `index.js` (several routes).

### 4.3 `data/queue.db`

Add one column and change one index.

```sql
ALTER TABLE videos ADD COLUMN page_id TEXT;   -- guarded, as the others are
UPDATE videos SET page_id = '<first page slug>' WHERE page_id IS NULL;

DROP INDEX IF EXISTS idx_videos_category_hash;
CREATE UNIQUE INDEX IF NOT EXISTS idx_videos_page_category_hash
  ON videos(IFNULL(page_id,''), IFNULL(category_id,''), content_hash)
  WHERE content_hash IS NOT NULL;
```

Why the index changes: category ids are only unique **within** a page now — two
Pages can both have a category called `light`. The same video should be allowed
on two different Pages, and refused twice inside one Page's category.

`db.js` already has a guarded migration list (`ALTER TABLE … ADD COLUMN` inside
an existence check) and a precedent for dropping a superseded index
(`idx_videos_hash`). Follow both.

---

## 5. Server changes, file by file

**`config.js`** — `pages[]`, the migration above, and helpers alongside the
existing `getCategory` / `defaultCategoryId`: `listPages()`, `getPage(id)`,
`defaultPageId()`, `addPage()`, `removePage()`, `savePage(id, patch)`. Category
helpers take a page id.

**`credentials.js`** — the token map, `loadPageToken`, `savePageToken`,
`removePageToken`, `listPageCredentials` (masked).

**`fbReels.js`** — `credentials()` becomes `credentialsFor(pageId)`. Every
exported function that talks to Graph needs to know which Page: `uploadOne`
looks the video's page up, `updateRemote` / `deleteRemote` / `refreshRemote`
take it from the row, `checkConnection` takes a page argument. `tokenExpiry`
too — and then the alert has to say *which* Page's token.

Also add: `listPagesForUserToken(userToken)` → `GET /me/accounts?fields=id,name,access_token`.
That is the whole of the new token flow on the Graph side.

**`autopilot.js`** — the loops become page × category. `pendingQueue`,
`projectSchedule`, `upcomingPlan` and `autopilotStatus` all gain a page
dimension. Keep **one post per tick** across everything: that is what stops a
catch-up turning into a burst. A disabled page is skipped like a disabled
category.

**`scanner.js`** — scanning and uploads are confined to the page's folder
(`config.folder` + `page.folder`), the way `MEDIA_ROOT` already confines them.
Creating a page creates its folder.

**`insights.js`** — group the videos by page and run one batch pass per page
with that page's token. `bestTimes` becomes per page: two Pages have different
audiences and averaging them together answers nothing.

**`alerts.js` / `backup.js`** — alerts name the Page. Backups are unchanged;
`credentials.json` carries every Page token, so the archive already covers it.

**`index.js`** — routes gain a page parameter. New ones:

    POST   /api/pages/discover     { userToken }  -> [{id, name, alreadyAdded}]
    POST   /api/pages              { pageId, name, token }  add one
    PATCH  /api/pages/:id          rename, enable/disable, folder
    DELETE /api/pages/:id          refuses while videos still point at it
    GET    /api/state?pageId=…     scoped

`/api/state` returns every page, and the videos carry `page_id` so the client
can filter without a round trip.

---

## 6. Dashboard

The scope bar above the tabs gains a second select:

    PAGE [ Habushop ▾ ]   CATEGORY [ Light ▾ ]
         [ All pages   ]           [ All categories ]

- Category options depend on the selected Page.
- "All pages" is a **viewing** mode: Queue, Published, Insights and the
  autopilot plan show everything, and every form that writes to one Page steps
  aside — exactly how "All categories" behaves today (`showingAll()`,
  `applyScopeLocks()`, `.scope-notice`).
- Publish buttons stay disabled under "All pages". Posting to the wrong Page is
  not undoable in any way that matters.
- `localStorage` keeps the chosen page next to `reelsCategory`.

**Settings → Facebook** becomes a list of Pages instead of one form:

    Habushop        1216601558205466   EAAMf9JT…9UBIZD (204)   [Check] [Remove]
    [+ Add pages]   -> paste a User token -> tick the Pages to add

Each row keeps the existing five-point check. `renderChecks()` is already shared
and takes a list.

---

## 7. Migration and its risks

This is the dangerous part: 122 videos, 6 already on Facebook, autopilot live.

- **Additive only.** A column, an index swap, and a config wrapper. Nothing is
  deleted, no row is rewritten except to fill `page_id`.
- **Idempotent.** Run twice and the second run does nothing. The existing
  guarded-migration style gives this for free.
- **Back up first**, separately from the nightly job:

      ssh root@187.127.217.44 "/etc/cron.daily/reels-backup"   # one fresh tarball
      # or a named copy:
      sqlite3 …/queue.db ".backup /srv/backups/queue-pre-multipage.db"
      cp …/config.json /srv/backups/config-pre-multipage.json

- **Dry-run against a copy of the real database first** (§9). Check afterwards:
  122 rows, all with `page_id` set, 6 with `fb_video_id`, `PRAGMA
  integrity_check` = ok, and `upcomingPlan()` produces the same order it did
  before.
- **The rollback** is `git --git-dir=/srv/reels/repo.git archive <commit> | tar
  x -C /srv/reels/app` plus restoring `data/` from the tarball. Both are proven.

---

## 8. Order of work

Each stage should leave the tree working and committed.

1. **Data layer.** `config.js` pages + migration, `credentials.js` token map,
   `db.js` column + index. No behaviour change for a single page.
2. **Server logic.** Token per page through `fbReels.js`, then `autopilot.js`,
   `insights.js`, `scanner.js`, `alerts.js`.
3. **Token flow.** `/me/accounts` discovery and the add-pages route.
4. **Dashboard.** Page selector, scope locks, Settings → Facebook page list.
5. **Verify** (§9) — migration on a copy of the real database, then a full cycle
   on a throwaway copy with two fake Pages.
6. **Deploy** outside a posting window, then check the live state.

**What is actually left — adding HIBS on the VPS.** Everything else is done; 3
was dropped on purpose.

The deploy ran at 2026-08-05 19:07Z, six hours clear of a posting slot. On the
VPS afterwards: **122 rows, all with `page_id`, 8 still on Facebook, index
swapped, `integrity_check` ok**, the plan unchanged at 109 waiting and the next
three at 08:00 / 20:00 / 23:00. "Page 1" is now **HABU SHOP**. Both invariants
hold — the VPS `.env` has no `AUTOPILOT` line, the Windows one has
`AUTOPILOT=off`.

The pre-migration backup is on the server at
`/srv/backups/queue-pre-multipage-20260805-1907.db` with its config and
credentials beside it, and it was opened and counted rather than assumed.

**Note the two databases differ and are meant to.** The VPS holds 122 rows and
8 published; the Windows copy holds 119 and 7, because the VPS has kept posting
and the Windows one is a test box with its own `data/`. Neither is a copy of
the other, and `push.sh` never sends `data/`.

Still to do, in the dashboard at https://video.habiburrahman.cloud:

- Add **HIBS** (`1159949287211496`), pasting the System User token. It is
  assigned to the *Reels Scheduler* system user in the DESHI CART portfolio,
  with Content and Insights, and generated with no expiry.
- Put something in `/srv/reels/videos/hibs`, which the app creates on add.
- HIBS carries `read_insights`, which HABU SHOP's token does not — so watch
  time and reach will appear for HIBS and stay blank for HABU SHOP until that
  token is reissued too.

Stage 5 ran a full cycle on a throwaway copy with two Pages live at once — scan
into each Page's own folder, caption, schedule, four autopilot ticks, then the
insights read back — against a stub Graph rigged to refuse any token used on a
Page it does not own. It never refused one. Worth keeping from that run:

- No tick posted more than once, and the two owed slots were taken one per tick.
  Two Pages do not double the posts per tick; they take turns.
- A switched-off Page keeps its slot owed rather than losing it: switch it back
  on and the post it missed is the next one out.
- Each reel carried its own Page's caption and category link.

**Then, on the VPS, in this order:**

1. Deploy outside 08:00 / 20:00 / 23:00 Asia/Dhaka (§10), and confirm the live
   state. The migration runs on first boot; back up first (§7).
2. Rename "Page 1" to **HABU SHOP**.
3. Add **HIBS**, Facebook Page id `1159949287211496`, in Settings → Facebook →
   Add a Page. **The owner pastes the token** — it does not go through chat, an
   agent, or a file.

   Paste a **long-lived User** token, not the short-lived one the Graph API
   Explorer hands out. `resolvePageToken` turns whatever is pasted into that
   Page's own token, and a Page token inherits the lifetime of the User token it
   came from: derive one from a short-lived token and posting stops in hours.
   The Access Token Debugger's **Extend Access Token** button does the long-lived
   exchange without anybody having to handle the app secret.
4. Point HIBS at a folder and put something in it. Its videos live in
   `/srv/reels/videos/hibs`, which the app creates when the Page is added.

HIBS is brand new and had no followers when it was set up. Three reels a day
onto a Page with no audience is exactly the shape Facebook throttles, so it is
worth starting it with fewer slots than the first Page and watching the reach
before turning the rest on. That is a judgement for the owner, not a code
change — the slots are per category and already editable.

---

## 9. How to test without touching anything real

This pattern has caught a real bug every time it has been used. Do not skip it.

**A throwaway copy of the app**, with its own data directory, no accounts (so
the login gate stays open), and fake credentials so it can never reach Facebook:

```bash
SCRATCH=/tmp/testapp                 # or the session scratchpad on Windows
mkdir -p "$SCRATCH/data"
cp -r server web package.json "$SCRATCH/"
ln -s "$PWD/node_modules" "$SCRATCH/node_modules"   # mklink /J on Windows
node -e "require('better-sqlite3')('data/queue.db',{readonly:true}).backup('$SCRATCH/data/queue.db')"
cp data/config.json "$SCRATCH/data/"
# no credentials.json -> nothing can reach Facebook
cd "$SCRATCH" && node -e "require('better-sqlite3')('data/queue.db').exec('DELETE FROM users')"
PORT=3500 AUTOPILOT=off node server/index.js
```

Blank the inherited environment when starting it — `dotenv` reads the real
`.env` from the working directory:

```js
for (const k of ['SUPERADMIN_EMAIL','SUPERADMIN_PASSWORD','FB_PAGE_ID',
                 'FB_PAGE_ACCESS_TOKEN','ANTHROPIC_API_KEY','MEDIA_ROOT',
                 'TELEGRAM_BOT_TOKEN','TELEGRAM_CHAT_ID']) process.env[k] = ''
```

**Stub servers** for anything remote. Two seams already exist for this and are
inert unless set:

    TELEGRAM_API_BASE   stands in for api.telegram.org
    FB_GRAPH_BASE       stands in for graph.facebook.com

They are how the token-expiry warnings were driven through all seven of their
branches without waiting a month, and how the backup upload was checked before
a real bot existed. Use them for `/me/accounts` too: a stub that returns three
Pages is the only way to see the discovery UI before the second real Page is
ready.

**Delete the throwaway copy afterwards**, especially if a real
`credentials.json` was ever copied into it.

---

## 10. Deploying

```bash
git push vps main          # history
./deploy/push.sh           # code, stamped into /srv/reels/app/.deployed
```

`push.sh` runs `node --check` on every server file first and refuses to send a
tree that does not parse. It warns loudly if the working tree is dirty. The
dashboard shows the deployed hash beside the Graph version.

Afterwards, confirm:

```bash
ssh root@187.127.217.44 "
  cat /srv/reels/app/.deployed
  systemctl is-active fb-reels-scheduler
  cd /srv/reels/app && sudo -u reels node -e \"
    import('./server/autopilot.js').then(m=>console.log(JSON.stringify(m.autopilotStatus(),null,1)))\"
"
```

`AUTOPILOT=off` must still be absent from the VPS `.env` and present in the
Windows one.

---

## 11. Things deliberately not in scope

- Interactive Telegram commands ("what is next?"). The post alert already
  carries the next item; a command loop is a separate feature.
- ~~Instagram cross-posting.~~ **Built, on the `instagram` branch, not deployed.**
  A Page can now carry the Instagram Business account attached to it and send
  each reel there after Facebook takes it. No second token: the Page token
  publishes to both, once it is regenerated with `instagram_basic` and
  `instagram_content_publish`.

  Two things about Instagram do not go away, and both are limits of its API
  rather than of this code:

  - **No scheduled publish time.** Facebook takes a future timestamp and
    publishes on its own; Instagram has none, and a media container expires 24
    hours after it is created, so it cannot be prepared early either. The
    cross-post therefore happens inside the autopilot tick, at the slot. A slot
    missed while the VPS is down still reaches Facebook later and never reaches
    Instagram.
  - **No delete.** There is no endpoint for removing published media. Deleting a
    reel from the queue takes it off Facebook and leaves the Instagram copy up.

  Also worth knowing: 100 API-published posts per account per rolling 24 hours,
  captions capped at 2200 characters and 30 hashtags (enforced before upload,
  see `composeIgCaption`), and a link in an Instagram caption is not clickable —
  it is dropped first when a caption has to be cut down.
- A watch folder that scans by itself.
- ~~`read_insights` — watch time and reach need a new token with that
  permission.~~ **Done.** Both Pages now carry it. Two things were needed and
  neither was code: the *Reels Scheduler* system user had to be given
  **Insights** on the Page in Business Manager, and the token had to be
  generated with `read_insights` in its scopes. Watch time now reads back —
  7 of the 8 published reels have it.

  The eighth is `Video_005` (`2293590868081460`), which refuses
  `comments.summary(true)` and so falls to the reduced field set, and that pass
  does not ask for watch time. Its likes are null for the same reason. Known,
  and the retry is what stops one awkward reel costing the other seven their
  numbers.

  Note the permission is cached per process — the running service keeps its
  first answer, so a restart is needed after granting it or the next refresh
  will still skip watch time.
- Removing the role system. There is one account today, but the owner intends
  to give a family member an `editor` account later. The boundaries were tested
  with one account per role and hold.

---

## 12. Known loose ends, unrelated to this work

- ~~Four videos in the `gold` category have never been checked, so autopilot
  will never post them — and the dashboard shows the category as "waiting 0",
  the same as a genuinely empty one.~~ **Fixed.** Categories now report what
  they are holding that cannot post and why — never checked, fails the spec, no
  caption, given up on, on hold — beside the waiting count. GOLD reads "4 never
  checked". The four videos are still there and still need checking.
- `lastEvent` in `autopilot.js` is in memory only, so autopilot history is lost
  on restart. An `events` table would fix it.
- `AUTOPILOT=off` is enforced at the code level, but two copies **both** without
  it would still collide. A database-level claim on the row would make it
  structural rather than conventional.
