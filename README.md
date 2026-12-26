# Herobinder

Build and play D&D 5e (2014) characters in the browser. Live at
https://thekeithlim.github.io/herobinder/

Characters are saved in the player's browser (localStorage, under `cfpublic.` and `cfp.` names, so this public build never reads or overwrites the friends' build at thekeithlim.github.io/CharForge/, which shares the same browser storage). With [online
profiles](#online-profiles-supabase) set up, a player's heroes are also kept
online in their profile and follow it to any device. The app works offline and can be installed to a phone's home screen.

## How it's published

GitHub Pages serves the repository root from `main`. There is **no build
step**: merging to `main` publishes the files as they are, usually within a
minute or two. Players who already have the app open see "A new version of
Herobinder is ready" with a Reload button.

## Files

| File | What it is |
| --- | --- |
| `index.html` | The page shell: meta tags, font preloads, and the three files below. |
| `app.js` | The app (React and all app code). |
| `app.css` | All styles. Later rules override earlier ones, so fixes are appended near the end. |
| `boot.js` | Runs before the app: parchment texture, theme colour, offline cache registration and the update prompt. |
| `cloud-config.js` | Online profile settings: the Supabase project URL and public key. Empty means sync is off. |
| `supabase/schema.sql` | The online profiles database: run it in the Supabase SQL editor. |
| `sw.js` | Offline cache. Its `FILES` list must name every file the app needs. |
| `fonts/` | Barlow Semi Condensed (interface and numbers) and Spectral (headings and prose) for the app; Alegreya and Source Sans 3 for the paper sheet. All under the SIL Open Font License 1.1; each family's licence and copyright notice is in `fonts/OFL-*.txt`. |
| `manifest.webmanifest`, `icon-*.png` | Home-screen install. |

`app.js` and `app.css` were split out of a single minified `index.html` and
formatted with Prettier. The code is readable line by line, but many names are
still the short ones the original build produced (`Z` is React, `l.jsx` creates
elements, and so on). Give things proper names as you work on them.

## When you add or rename a file

Add it to `FILES` in `sw.js`, or offline mode will break, and to `SITE` in
`tests/offline.spec.mjs`. Bump `CACHE` in `sw.js` only if you need to force
every player's cache to be rebuilt, and keep its `herobinder-` prefix: other
apps on the same site share the browser's caches. All paths are relative, so the
app works from any folder.

## Running it locally

Needs Node 22.

```bash
npm install
npm run serve
```

Then open http://127.0.0.1:8080/. Opening `index.html` straight from disk
doesn't work, because browsers won't load `app.js` as a module from `file://`.

## Tests

```bash
npx playwright install chromium
npm test
```

The tests (in `tests/`) cover the things that have broken before:
- saved data is never lost
- starter heroes and the name prompt
- import and Back navigation
- WCAG AA contrast in light and dark
- layout at desktop and phone widths
- the offline cache and the update prompt
- online profiles (`tests/cloud.spec.mjs`): two devices on one profile, a save
  reaching the other one in seconds,
  switching profiles, viewing (not changing) another profile's heroes,
  clashing edits, history and restore, deleting and restoring heroes and
  profiles, and what the public key can't do
- XP and milestone levelling (`tests/xp.spec.mjs`)
- parties (`tests/party.spec.mjs`): starting a party, its creator inviting
  and removing heroes, another device seeing the same members and log,
  leaving, who may do what, caps, and who sees which log lines
- party invites (`tests/invites.spec.mjs`): search, inviting, accepting,
  declining and switching, Invites off, alerts, limits, and the app with a
  database that isn't updated yet
- DM tables (`tests/tables.spec.mjs`): the DM's calls and their errors,
  inviting, joining, leaving and blocking, damage applied once with two
  devices open, conditions, initiative, the map's tickets, late changes, taking changes back, no jump in HP while a sheet saves, the table's
  party, and the app with a database that isn't updated yet
- party sends (`tests/party2.spec.mjs`): healing, temporary HP and items
  between party members, applied once with two of the target's devices open,
  Undo (and Undo racing the target's sync), Accept, Decline and the 24-hour
  return, the offline queue, slash commands, Realtime nudges, the creator
  leaving and a deleted hero leaving its party

The sync tests need a local Postgres and PostgREST set up like a Supabase
project, and are skipped otherwise. CI starts them (the `cloud` job); to run
them yourself, see that job's steps and set `CF_DB_URL`, `CF_PGRST` and
`CF_JWT_SECRET`.

GitHub runs them on every pull request and on every push to `main`
(`.github/workflows/test.yml`), and posts a preview link on each pull request.

## XP and milestone levelling

Each hero levels by **XP** or by **milestone**, chosen in the builder next to
Level. XP heroes get an XP bar on the Play sheet, with **+ XP** (or
`/xp 450 goblin ambush`; `/xp -50` corrects a mistake), the last 20 entries,
and Undo for the latest. When there's enough XP the Level up button says
"Ready for level N"; heroes never level by themselves. Milestone heroes just
use Level up when the DM says so.

It's saved on the hero as `levelling`, `xp` and `xpLog`. Heroes from before
this have none of them and count as milestone; don't fill in defaults when
loading, or every hero would look changed and be uploaded again. A missing `xp`
means the minimum for the hero's level. **Table rules → Levelling** only sets
what new heroes start with.

## Online profiles (Supabase)

Optional. Each player makes a profile (just a name, no password) and picks it
on each of their devices with the ☁ Profiles button in the header, which then shows the profile's name. Their heroes are stored in that
profile and appear on every device that uses it; a change saved on one shows on the
others within a few seconds while they're open. Heroes made before picking a
profile are added to it. Each device keeps its own copy, so the app works
offline and syncs when it can. Without a profile, heroes stay in that browser
only.

Anyone can see the list of profiles and view (and print) any profile's heroes,
but a hero can only be edited or deleted on a device using the profile it
belongs to; the database refuses anything else. Because there are no
passwords, anyone can pick any profile, or delete one: this is for a group
that trusts each other, not for keeping heroes private.

Nothing is lost to an edit or a delete. Before a hero is overwritten, the old
copy goes into its history (at most one copy per 10 minutes of editing, and
always before a delete or a restore). Restore from the hero's ⋯ menu →
History…, or Profiles → Recently deleted heroes. A deleted profile, with its
heroes, can be restored from Profiles → Recently deleted profiles for 30 days;
after that it's gone for good. Old copies are thinned out nightly: all of the
last 30 days are kept, then one a day, then one a week after 6 months.

**Parties.** On the Play sheet's Story view (Features on a phone), a hero
with a profile can start a party (just a name). Whoever started it then finds
heroes by name (the hero's or the player's) and invites them. The player gets a
message on the Play sheet and accepts or declines within 12 hours. The creator
can take an invite back or take a hero out again, and each player can take
their own hero out. **Invites off** on the Profiles page refuses new invites.
A hero is in one party at a time (accepting asks before leaving another), up to
8 to a party. The panel lists the members and a shared party log (started,
joined, removed, left), refreshed every 30 seconds while the sheet is open. When the last hero
is out, the party closes. If whoever started it leaves, the hero who has been
in it longest runs it instead; a deleted hero leaves its party. Log lines are
kept 30 days.

**DM tables.** A DM's map on another site (Dungeonbinder) can make a table and invite
heroes or whole parties to it, with the `cf_table_*` functions in
`supabase/schema.sql`. The DM needs no profile: the map gets a random key, and
the database keeps only a hash of it. The player joins, declines or blocks the
table from a message on the sheet. Until they join, and after they leave, the
table can find a hero by name but can't see or change it. While they're
joined, the DM sees the hero's HP, AC, speed, darkvision, initiative bonus, conditions,
exhaustion, concentration and portrait, and can send damage and healing, set or
clear conditions, and end concentration (never start it, or change exhaustion). The hero's own devices claim and apply those, once,
like party sends below. The sheet shows the table on every view, with Leave.

The map reads the table every few seconds (`cf_table_read`). It gets each
hero's saved HP, the changes that aren't in it yet, and `now`, the HP with
those applied. All of it comes from one moment, so HP never jumps while a sheet
saves; keep that read in one `stable` function. Conditions work the same way
but stay apart (`waiting_conditions`, and `table_conditions` in `cf_inbox`), so
nothing that expects HP changes reads one. The last change to a condition
counts, and one that no device has saved after 24 hours is dropped.

The DM can take back damage or healing (`cf_table_undo`). If no device had it
yet, none will apply it. If one had, the hero's own devices reverse it, when
next opened if need be. Each change is recorded on the hero with what it really
did (`play.cfApplied`), so taking it back adds that difference to the HP the
hero has now. The record stays, marked as reversed, so no copy of the hero does it
twice. Until a save shows that, the map sees the change under the hero's
`undoing`. A change can be taken back for 24 hours after it was applied. Death
saves and concentration aren't restored. A sheet still running the version from
before this leaves it for the next one that has it.

The map can ask a hero for initiative (`cf_table_initiative`). The sheet then
offers the roll and sends the die and total back (`cf_table_roll`), and shows
"You're next" and "Your turn". A roll keeps the first total stored, from either
side; the DM can replace it. A roll made without a connection is kept and sent
as it was. When the sheet opens the map, it puts a random ticket in the address
after the room code and gives the database only its hash (`cf_table_ticket`), so
the map knows which hero's player it is. Tickets last 10 minutes; initiative
ends 12 hours after its last change, or when the hero leaves. The DM's functions return
`{"error": "cf:..."}` instead of failing.

**Helping each other.** In a party, the Turn view lists your allies, most hurt
first. Tap one, and your healing spells go to them: Cast rolls, spends the
slot and sends the total at once. Heal…, Temp HP… and Give… send a number,
dice (`2d4+2`) or an item. Or press `/` and type a command: `/hw bors`,
`/cw bors 2` (with a 2nd-level slot), `/heal bors 7`, `/temp bors 5`,
`/give bors rope 1`, `/give bors 5 gp`, `/help`. Tab completes names; a near spelling is enough.

Nobody's device changes anyone else's hero. A send goes to the database, and
the target's own device picks it up (within about 2 seconds while it's open;
otherwise at its next sync) and changes its own hero, once even with two of
its devices open. Healing goes up to the hero's maximum and, at 0 HP, clears
death saves; temporary HP keep the higher of old and new. The sender can undo
for 10 seconds, the target from its message. An item leaves the giver's gear
straight away and shows "on its way" until the target accepts it; if they
decline, or haven't answered in 24 hours, it comes back. Sends made offline
wait and go when the connection is back.

Coins go the same way (Give coins…, or `/give bors 5 gp`): pp, gp, ep, sp or
cp, never more than the hero has. They leave the purse at once and show "on
their way" until accepted, and come back if declined or after 24 hours.

Buffs and debuffs: tap an ally, then **Buff…**, to cast one of your buff spells
that can go on others (Bless, Shield of Faith, Aid…) on them and up to two
more (yourself included), or to send a custom effect. Or type
`/buff bors bless mira me`. The slot is spent as for healing. Each hero's
buffs, debuffs, conditions and concentration show on their party card and,
for your own hero, under Conditions, where you can also add one to yourself
(a monster's Bane, say) and see the buffs you keep up on others. They're
reminders, except that Aid raises HP and max HP and Shield of Faith adds 2 to
AC. A buff ends when either side taps it off, when the caster's concentration
ends or moves to another spell (on every target, even one that's offline),
on a long rest, or on a short rest if it lasts an hour or less.

**Setting it up**

1. Create a free project at https://supabase.com.
2. In its **SQL Editor**, run all of `supabase/schema.sql`. Running it again
   later is safe. If it says pg_cron isn't available, turn on **pg_cron**
   under Database → Extensions and run it again. (If the project has the older
   group-code tables, the script deletes them and their data.)
3. Put the project URL and the **anon** (or publishable) key, from Project
   Settings → API, into `cloud-config.js`, and publish.
4. Open the site, tap ☁ Profiles in the header, and make a profile.

**What protects the data.** The anon key is public: it's in the page. The
database only lets it call the `cf_*` functions, never read the tables or run
maintenance. Never put the service_role / secret key in the site. Caps across
the project: 1,000 profiles (deleted ones count until they're gone for good), 30
heroes a profile, 64 KB a hero, 300 portraits, 500 history copies a day (40 for
any one profile), 1,500 saves and other changes a minute (60 for any one
profile), 200 parties (closed ones count for 30 days; 3 for any one profile), 8
heroes a party, 5 waiting invites a hero, 500 DM tables (20 heroes, 60 HP and condition changes a minute and 600 a day each), 30 searches a minute for any one
profile, and 10,000 party log lines (sends included) a day (600 for any one party). Normal use stays far inside the free tier's 500 MB (a hero
is a few KB), but nothing without passwords can stop someone determined from
filling the caps; if that happens, delete the junk in the Table Editor. Free Supabase projects pause after about a week unused; un-pause yours
in the dashboard (heroes keep working on each device meanwhile).

## Credits

This work includes material taken from the System Reference Document 5.1 ("SRD 5.1") by Wizards of the Coast LLC and available at https://dnd.wizards.com/resources/systems-reference-document. The SRD 5.1 is licensed under the Creative Commons Attribution 4.0 International License available at https://creativecommons.org/licenses/by/4.0/legalcode.

That material is in `srd.json`: full text for spells, features, traits and conditions. The one-line summaries in `app.js` are the app's own. Page numbers ("PHB 58") point to the Player's Handbook (2014) and don't come from the SRD.
