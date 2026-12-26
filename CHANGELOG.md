# Changelog

## v1.26 — 2026-12-26

### Undo with two devices open
- When the DM took back two changes together, or took one back and sent another, two open devices could each do a part. The hero then showed the wrong HP for up to a minute. One device now waits until it has what the other did.
- Undoing a party member's healing or temporary HP could be lost for good in the same way, or when the device doing it closed. It's now done by the next device that's open.
- "Your edits are kept in its History" no longer shows when you edited nothing, and two devices only applied the DM's or a party's changes at the same time.
- Database: run `supabase/schema.sql` again for the full fix. Reload the sheet on every device.

## v1.25 — 2026-12-26

### Your other devices catch up in seconds
- With a hero open on two devices and none of your heroes in a party, a change saved on one could take up to 30 seconds to show on the other. It now takes a few seconds, as it already did with a party.
- No database change. Reload the sheet on every device.

## v1.24 — 2026-12-26

### Damage and healing apply in the order they were sent
- With a hero open on two devices, a hit and a heal sent close together could apply the other way round. At full HP the heal then did nothing, and the sheet and the map showed different HP. They now always apply in the order they were sent.
- The second change can take a second or two longer to show. If the device that took the first one closed before saving it, that's up to about 20 seconds.
- Database: run `supabase/schema.sql` again for the full fix. Reload the sheet on every device.

## v1.23 — 2026-12-26

### The DM can take back damage or healing
- When the DM takes back a hit or a heal from the map, the sheet reverses what it really did: HP, temporary HP and Arcane Ward. Anything that happened since stays. The sheet says "The DM took back 5 damage" and the HP it leaves you with, and the party log shows it as undone.
- A sheet that's closed does it when it's next opened. One that hasn't had the change yet never applies it.
- Death saves and concentration stay as they are, and the sheet says so.
- Database: run `supabase/schema.sql` again. Until then the sheet works as before.

### Also
- **Open the map** goes to the map on the same site as the sheet.
- A link to Guildbinder, the page for both apps, under your heroes.

## v1.22 — 2026-12-25

### New name
- Character Forge is now called **Herobinder**. The DM's map it works with is now called Dungeonbinder.
- New web address: https://thekeithlim.github.io/herobinder/. **Open the map** goes to Dungeonbinder's new address.
- Your heroes, profile, homebrew and tables stay as they are. Backups made before this still restore. New ones are named `herobinder-backup-…`.

### Initiative at a DM table
- When the DM's map asks for initiative, the sheet offers **Roll initiative** with the hero's bonus, **Advantage** and **Disadvantage**, using the same dice as always. The total goes to the map and shows on all the hero's devices. Tapping the initiative number answers too; at other times it just rolls, as before.
- If the DM's map rolled first, the sheet shows that total. The DM can correct a total.
- The sheet says "You're next" and "Your turn".
- A roll made without a connection is kept, also through a reload, and sent as it was. If the DM has moved on by then, it's dropped and the sheet says so.
- Opening the map from the sheet (Join or **Open the map**) tells the map which hero's player it is, for 10 minutes. The DM's map also gets the hero's initiative bonus, after the hero's next change. The invite to a table mentions initiative.
- Database: run `supabase/schema.sql` again. Until then the sheet shows nothing about this and the map opens as before.

### Conditions at a DM table
- While a hero is at a table, its DM's map shows the hero's conditions, exhaustion and concentration. The DM can set or clear a condition, and the sheet says "DM: Poisoned" or "DM: Poisoned ended". The player can still change them on the sheet; the last change counts.
- The DM can end concentration, with everything the spell was holding on other heroes, but can't start it. If the hero has moved on to another spell, nothing happens. Exhaustion is changed only on the sheet.
- A change waits up to 24 hours for a device, then it's dropped. Conditions aren't in the party log.
- The invite to a table now says that the DM can see and change conditions.
- Database: run `supabase/schema.sql` again. Until then the DM can't see or change conditions, and everything else works as before. Copies of the app from before this ignore them.

### DM tables
- A DM's map (BMaps) can invite heroes and parties to its table. The sheet shows the invite with the table's name, says that the sender isn't verified and what joining allows, and offers **Join**, **Decline** and **Block**. Join opens the map in a new tab. Invites end after 12 hours, when the DM closes the room, or when the map has been closed for 5 minutes.
- While a hero is at a table, its DM sees the hero's name, portrait, HP, AC, speed and darkvision, and can damage or heal it. It applies once, however many devices are open, by the same rules as the Damage and Heal buttons, and the sheet says "DM: 8 damage". It's in the party log too.
- A change that waited up to 24 hours for a device applies by itself and says how old it is. An older one asks: **Apply** or **Ignore**. After 14 days it's dropped.
- The sheet always shows the table, with **Open the map** and **Leave**. A hero is at one table at a time and stays between sessions; a table unused for 30 days lets its heroes go. Leaving drops changes that haven't arrived.
- The table's party: one started from the table adds heroes as they join. In a party that already existed, whoever runs it is asked about each hero. A hero in another party stays there unless its player chooses to switch.
- **Invites off** covers tables too. Blocked tables can be unblocked on the Profiles page.
- Database: run `supabase/schema.sql` again. Until then nothing about tables shows. Copies of the app from before this don't see damage from a table; it waits for an up-to-date one. Speed and darkvision reach the DM after a hero's next change.

### Party invites
- Whoever started a party now finds heroes by name (the hero's or the player's, 3 letters or more) and invites them, instead of adding them. The player gets a message on the sheet with **Accept** and **Decline**. Invites wait 12 hours, at most 5 for one hero, and can be taken back. A hero in another party is asked before leaving it.
- **Invites off**, on the Profiles page, stops new invites to that profile's heroes.
- An invite reaches an open sheet at once, even if the hero isn't in a party; if that fails, within 30 seconds.
- Making a profile now says that its name and its heroes' names can be found by name.
- Limits are per profile or party, with higher totals for the site: 60 saves and other changes a minute and 40 history copies a day per profile, 3 parties per profile, 600 log lines a day per party; 1,000 profiles, 200 parties, 300 portraits, 500 history copies and 10,000 log lines a day in all. Saves by different people no longer wait for one shared counter.
- Database: run `supabase/schema.sql` again. Until then the app adds heroes the old way. After it, a copy of the app from before this asks to be reloaded when it tries to add a hero.

### XP and milestone levelling
- The builder has a **Levelling** choice next to Level: XP or Milestone. It's saved on the hero, so it's the same on every device. New heroes start with XP; Table rules → Levelling can change that. Heroes made before this are milestone, as they were, until switched.
- XP heroes have an XP bar on the Play sheet: XP so far, what the next level needs, and **+ XP** to add some (or take some off) with a note. The last 20 entries are kept and the latest can be undone. `/xp 450 goblin ambush` does the same, with or without a party.
- With enough XP, Level up says "Ready for level 5"; it never levels by itself. After an award worth several levels it stays ready until the hero catches up. Levelling early is allowed and says how much XP is missing. Undoing a level keeps XP.
- In the builder, XP follows the level until it's typed or earned. Switching to Milestone hides XP but keeps it.
- The printed sheet's Experience points box shows the hero's XP, or "Milestone".
- No database change.

### Parties (phase 3): buffs and debuffs
- **Buff…** on an ally's card: cast your buff spells that can target others (Bless, Shield of Faith, Aid, Guidance, Heroism, Sanctuary, Resistance, Protection from Evil and Good…) on that ally and up to two more, yourself included, or send a custom effect (name, what it does, buff or debuff, duration). Also `/buff NAME SPELL [NAME2 NAME3]`, with Tab completing spells and names (`me` for yourself). Slots are spent as for healing; a concentration spell becomes what you concentrate on.
- Effects are reminder chips ("Bless: +1d4 to attack rolls and saving throws · 1 min · Mira"), shown under Conditions on your sheet and on each hero's party card along with their conditions and concentration. Debuffs are dashed, red and marked ▼. Aid raises HP and max HP; Shield of Faith adds 2 to AC. Durations are shown, not timed.
- **+ Buff or debuff** adds one to yourself, ready-made (Bane, Hex, Bless…) or custom. Your sheet also lists the buffs you keep up on others, each with × to end it.
- A buff ends, everywhere and once: when either side taps it off; when the caster's concentration ends, moves to another spell or the spell is cast again (on every target, including one that's offline when it happens); on a long rest; on a short rest if it lasts an hour or less. The caster's Undo (10 seconds) takes a cast off all its targets.
- Database: new kinds `buff` and `buff_end` in `cf_send`, `cf_inbox` and `cf_resolve`, with checks on every field, at most 3 heroes per cast, and endings that never expire. Party members now include their effects, conditions and concentration. Run `supabase/schema.sql` again.

### Fixed
- Healing or temporary HP is no longer lost when the device that received it closes before saving, or when no other device was open in the next 10 minutes. The database now notes when a save includes each one; any that no save has included is applied by the hero's next device to sync, once, however long after. Run `supabase/schema.sql` again. Until then the 10-minute check below still applies.
- Healing or temporary HP could be lost when two devices open on the same hero saved it at the same moment (the server keeps one copy). Each device now checks the last 10 minutes of healing sent to its heroes, and applies any that its copy has no record of, once. Run `supabase/schema.sql` again.
- Receiving a buff no longer cuts a hero's record of received healing and buffs to 30 (it's 100, as for healing), which could make a recent heal apply twice after a very busy ten minutes.

### Parties: giving coins
- Give coins… on an ally's card (an amount and pp, gp, ep, sp or cp), or `/give bors 5 gp` (Tab completes the coin). The giver confirms; the coins leave their purse at once and show under "On its way" in Gear; the ally accepts or declines; declined, cancelled or not answered in 24 hours, they come back. Each happens once, even with two of the ally's devices open.
- You can't give more than you have, or part of a coin. The database also checks the amount: whole copper, 1 cp to 100,000 gp, matching what was typed.
- Messages and the party log show the amount as typed ("5 gp"). A hero's coins are still one total, shown in gp, sp and cp, so 2 pp given arrive as 20 gp.
- Database: `cf_send` accepts coin gifts. Run `supabase/schema.sql` again.

### Parties (phase 1)
- The Play sheet's Story view (Features on a phone) has a Party panel, with a Party quick link. A hero with a profile can start a party (just a name).
- Whoever started the party adds heroes to it, picked from a list of everyone's heroes (heroes already in another party are shown but can't be picked), and can take a hero out again, to undo a wrong add. Players don't join by themselves; each can take their own hero out with Leave party. A hero is in one party at a time, up to 8 heroes to a party.
- The panel shows the members (name, level, class and whose profile) and the party log: started, added (and by whom), removed and left. It refreshes with the 30-second sync while the sheet is open, so a hero added from another device shows up within half a minute, and it shows the last copy when offline.
- When the last hero is out, the party closes.
- Database: parties (with who started them), members and the log are new tables, closed to the website's key like the others; the website reaches them only through the new party functions, which check who may do what. Caps: 20 parties, 8 heroes a party, 500 log lines a day (100 for any one party). The nightly clean-up removes log lines after 30 days. Run `supabase/schema.sql` again to add them; it keeps everything already saved.

### Parties (phase 2): helping each other
- The Turn view lists your allies, most hurt first, with their HP. Tap one and your healing spells go to them: Cast rolls, spends the slot and sends the total (the Cast button says who). Heal…, Temp HP… and Give… send any amount (a number or dice) or an item. The ally you picked is remembered for that hero.
- Slash commands: press `/` on the Turn view (or the / button). `/hw` and `/cw` (if the hero has them), `/heal`, `/temp`, `/give` and `/help`, which lists the hero's own commands with examples. Tab completes commands, names and items; a near spelling picks the closest match. The buttons' hover text shows the matching command.
- The target's own device applies a send: healing up to the maximum (and, at 0 HP, clearing death saves), temporary HP keeping the higher. It shows a message, with Undo. The sender can undo for 10 seconds; undoing never takes a hero below 0 HP. Each send is claimed in the database before it's applied, so it applies once, even with two of the target's devices open.
- Give: the giver confirms; the item leaves their gear and shows "on its way" in Gear. The target accepts or declines. Declined, cancelled or not answered in 24 hours, it comes back. Custom items go whole (with their details); part of a stack can be given; items arrive unequipped.
- Party devices tell each other when something changes (Supabase Realtime, broadcast only), so a heal shows on the other phone in about 2 seconds. The 30-second sync stays, for phones that were asleep or offline. Sends made offline wait in a queue and go once when the connection is back.
- When whoever started a party leaves, the hero who's been in it longest runs it. A deleted hero (or every hero of a deleted profile) leaves its party.
- The party log shows heals, temporary HP and gifts, and how each ended (waiting, undone, declined, expired).
- Database: new `cf_send`, `cf_inbox` and `cf_resolve` functions (the tables stay closed). Sends count against the party log caps (500 a day, 100 for any one party). `cf_party_log` gained a parameter (lines whose status changed). Run `supabase/schema.sql` again; it keeps everything already saved. The 2-second updates use public Realtime channels (on by default; if the project's Realtime settings allow only private channels, sends still arrive with the 30-second sync).

### Fixed
- Life clerics' healing spells now include Disciple of Life (+2 + the slot's level, for spells of 1st level and up): on the Cast buttons, in each slot's hover text ("Heals 2d8 + 7 (includes Disciple of Life: +4)"), and in the roll, which shows the working ("5 + 3 modifier + 3 Disciple of Life = 11"). At 17th level Supreme Healing rolls every die at its maximum, and the roll says so. Healing sent to an ally includes it. Upcast healing now reads "2d8 + 7" rather than "1d8 + 3+1d8".
- Printed sheet: Portent dice get a write-in box per die (2, or 3 with Greater Portent at 14th level) in Limited uses, instead of tick boxes, so the d20s rolled after a long rest can be written down.
- Tests: the online tests' start-up check waited a full minute every run, because it called a function from the old group-code version.

## v1.21 — 2026-12-22

### QA pass (phase 2: builder)
- Built 288 heroes through the builder's own screens (every race and subrace with every class, levels 1–20, standard array and point buy, all 13 backgrounds), plus every subclass, then checked each finished hero's Play sheet and printed sheet. Also tested changing class, race and level after making picks, overlapping skills, point buy limits, rolling scores, starting gold, multiclassing, and every step on a phone.
- Spell picker: once Magical Secrets (or Pact of the Tome) picks are used up, spells from other classes' lists are locked, and a note shows how many are used. Before, you could pick any number and only the review page complained.
- Spell picker: Eldritch Knights and Arcane Tricksters see the school rule as they pick (Abjuration/Evocation or Enchantment/Illusion, plus the free picks), and other schools lock once the free picks are used.
- Review: **Fix** on a second class's spell issue opens that class's spell list, not the first class's.
- Review: a pick that's no longer allowed is named ("Stealth, Deception"), not shown as its internal id ("animalHandling").
- Phone: casters with many spell levels no longer make the Spells step wider than the screen; the level tabs wrap.

### Once-per-day features
- **Arcane Ward** (School of Abjuration): Resources has a ward pool. **Create ward** once per long rest (max HP = 2 × wizard level + INT). Damage comes off the ward first, then temporary HP, then HP; a ward at 0 HP stays up. Buttons restore 2 × spell level when you cast an abjuration spell. From wizard 6, **Ward takes hit** spends the ward on an ally's damage (Projected Ward) without touching your HP. The HP panels show the ward's HP; a long rest ends it. The printed sheet has a line for it.
- **Drow Magic** and **Infernal Legacy**: Faerie Fire (3rd level), Hellish Rebuke as a 2nd-level spell (3rd level) and Darkness (5th level) each have a once-per-long-rest box in Resources, and a card under Attack or Reaction with **Cast** (no slot), the Charisma save DC and damage. Works for characters who can't otherwise cast spells. The printed sheet lists them under Limited uses.

### QA pass (phase 1)
- Swept every class and subclass at levels 1, 3, 6, 11, 17 and 20 (240 characters) on the Play sheet (PC and phone) and the printed sheet; checked every limited-use resource against the Player's Handbook; checked numbers by hand on ten characters and four multiclass ones.
- Phone: the Features quick-link bar made the page 2px wider than the screen.
- Level 20: Rage and Archdruid Wild Shape show **Unlimited** (Rage showed 99/99; Wild Shape stayed at 2). Sorcerous Restoration gives back 4 sorcery points on a short rest.
- Divine Intervention, Tides of Chaos and Benign Transposition say when they really come back. Drow Magic's summary includes Darkness at 5th level.
- Long rest takes off a level of exhaustion, and does nothing at 0 HP (the rules need at least 1 HP). A stable character who takes damage is dying again.
- Level up with rolled HP: type the roll from your own die, or let the app roll once (no more unlimited rerolls).

### Play sheet
- **Edit** beside max HP changes your maximum by hand (Aid, the Tough feat, a house rule). It's flagged ⚑ like other overrides, shows the calculated value, and **Use calculated** puts it back. At full HP you stay at full; otherwise current HP can't sit above the new maximum. On phones it's in the band under the pinned strip.
- View tabs and the phone dock use drawn line icons (swords, d20, sparkle, backpack, scroll, quill), each in its own colour, so they look the same on every phone and computer instead of mixing emoji with text symbols.
- Features view shows the portrait large: on PC in its own column beside the features (260px, stays in view as you scroll, tap to change); on phones the header portrait grows to 132px instead of adding a second copy.
- Phone: the quick-link bar in Features stays pinned just below the HP strip while you scroll.
- Features are grouped: **Class features**, **Racial traits**, **Background**, **Feats**. The quick links at the top jump to each group (on phones, followed by Notes, Personality, Appearance, Backstory).
- AC, hit points, Initiative, Speed and Proficiency numbers are a size larger (PC band and phone strip).
- Phone: there was a second set of Amount / Damage / Heal under the pinned strip. Now the pinned strip is the one place for them, and it gains Temp HP. The band below keeps hit dice, the −5 … +5 steps and death saves.
- The Spellcasting panel (save DC, spell attack, prepared) now sits above Resources.
- Open/close arrows (Cast a Spell, its groups, the help links) sit after the text instead of before it.
- Spell names are as bold as attack and feature names.
- "Concentrating on…" moved from Resources into the Spellcasting panel. Characters with no spellcasting only see it, in Resources, while they're concentrating (on a potion, say).
- Spell slots and limited uses are blue lozenges on small raised keys instead of purple boxes, so they look like buttons. A filled lozenge is one you still have; a used one turns hollow on a dashed key and moves to the end of the row. Tap a filled one to spend it, a hollow one to undo. In the Resources column the count ("3 left · 1 used") sits under the keys.
- Dark mode is quieter: skill and save numbers only keep an outline when you're proficient, ability stripes are thinner, section rules are fine lines, and Damage, Heal and Cast are tinted instead of solid pastel.
- The six ability plates in the PC header are a size smaller again. Phone plates are unchanged.

### Paper sheet
- Arcane Recovery says "once a day, after a short rest" on the printed sheet too (it said "long rest").
- Pages are plain white (no parchment), so the **Save ink** option is gone.
- Paper defaults to **A4**. Letter is still in the Paper menu, and a size you pick is remembered.
- Page 1: **Notes** moved to the right column under Equipment, which now has 10 blank lines. Bonus actions & reactions fills the rest of the middle column with lines to write on.
- Arcane Recovery says "once a day, after a short rest" on the printed sheet too (it said "long rest").

### Online profiles
- Lower caps: 100 portraits (was 400) and 200 history copies a day (was 1,500), with a new limit of 60 a day for any one profile, so one profile saving over and over can't use up the day's backups for everyone. Run the updated `supabase/schema.sql` in Supabase to apply them.
- The ☁ header button opens a menu: every profile, the one in use ticked, each with its hero count. Pick one to switch this device to it, or "Manage profiles…" for the Profiles page. A browser with heroes but no profile asks before adding them to the profile you pick.
- The profile in use is always in the header (☁ and its name, with a dot: green synced, amber syncing, red a problem); tap it to switch or manage profiles. The home page shows it in large type above your heroes. On a phone, a hero's pages show just ☁ and the dot, to leave room for Build / Play / Print.
- Optional: once the site has a Supabase project set up (see the README), the ☁ Profiles button in the header lets each player make a profile and pick it on any device. Their heroes are stored online in the profile and follow it. No accounts or passwords. Heroes made before picking a profile are added to it; without a profile, heroes stay in that browser only.
- Anyone can see every profile and view or print its heroes, but heroes can only be edited or deleted from the profile they belong to.
- Switching a device to another profile swaps the heroes shown. Unsynced changes must be saved first; the app says so.
- History: before a hero is overwritten, the old copy is kept (at most one per 10 minutes of editing, and always before a delete or restore). Hero ⋯ menu → History… restores any copy. Deleted heroes come back from Profiles → Recently deleted heroes.
- Deleting a profile removes it and its heroes for everyone; it can be restored for 30 days. Other devices using it are told, and keep their copies.
- If two devices change the same hero at once, the first save wins, the other is kept in its History, and a note says so.
- Portraits are stored once, not in every copy. Caps on profiles, heroes, history and saves keep the free tier from filling up.

### Portraits
- New uploads are stored at up to 600px on the longest side (was 360px), so the large portrait in Features is sharp on high-density screens. Portraits already uploaded stay at 360px until you upload them again.
- A transparent picture that would be too big for the cloud (Safari saves those as PNG) is shrunk until it fits.

### Play sheet: portrait, story, resources
- The portrait is bigger (124px on PC, 72px on phones, up from 32px). Tap it to add or change a photo.
- A **Story ›** link beside the class line opens the story.
- **Features** and **Story** are separate views on PC. The phone dock keeps five buttons: Features shows features with the story below.
- Short rest and Long rest buttons are gone from Resources; **Rest ▾** at the top does both.
- Phone: the small HP strip at the top of Resources is gone (the pinned strip already shows HP).
- Resource names (Arcane Recovery, Channel Divinity…) show the feature's summary on hover or tap.
- View tab and dock icons for Turn, Checks, Spells and Story have colour (red, blue, purple, green) to match the emoji ones.
- Quick links at the top of Features and Story (Features, Notes, Personality, Appearance, Backstory) jump to each section.
- Headings: one section size, sentence case ("Cast a spell", "Bonus action"), "and" instead of "&", no dotted underline on headings. "Actions in combat" is gone (the section names say it). Traits, ideals, bonds and flaws sit together under **Personality**.
- The portrait no longer says "Change"; an empty one still says "Add photo".
- Arcane Recovery reads "Once a day, after a short rest" instead of "Long rest".
- Diviners: Portent dice have number fields. Type the d20 you rolled (or tap Roll), then **Use** when you replace a roll. A long rest clears them.

### Play sheet, wide screens
- Passive Perception, Investigation and Insight moved from the top of the checks column to between the saving throws and the skills they come from. On phones they stay under the ability plates.

### Play sheet redesigned
- **Header:** a large portrait and name (the name shrinks to fit, then wraps), with race, class and level, background and alignment under it. On wide screens the six abilities sit at the right as plates: the full ability name in its colour, the modifier large with a simple icon (arm, arrow, heart, book, eye, mask), and the score. Tap a plate to roll that ability check. Your class's key abilities get a small "Key" tag.
- **Views:** Turn, Spells, Gear and Traits & story, as tabs under the header (the last view is remembered). Inspiration, Rest, Level up and a ⋯ menu (Edit in builder, Print, Export) sit at the right of the tabs.
- **Combat band:** Armor Class, hit points (amount, Damage, Heal, Temp HP, hit dice left), Initiative (tap to roll), Speed, Proficiency and Conditions in one row.
- **Turn view, three columns.** Left: passive scores, saving throws as six chips (proficient ones tinted) with racial save notes such as Fey Ancestry, and skills grouped by ability with a check button for each ability. Skill notes show where they matter, such as Stealth disadvantage from chain mail. Middle: Actions in combat, split into Attack, Cast a Spell, Bonus Action and Reaction, then the other actions (Dash, Dodge…) with All actions to open the full list. Right: resources (spell slots, limited uses, Short and Long rest, what you're concentrating on) and a spellcasting summary (save DC, spell attack, prepared count, link to the spell list). This column stays in view as you scroll; once the combat band scrolls away, a small AC and HP strip with Damage and Heal appears at its top.
- **Cast a Spell** opens and closes (open for full casters, closed for Paladins and Rangers, then remembered). Its heading shows your slots. Spells are grouped into Damage, Healing & buffs, Debuffs & control and Utility; Damage and Healing start open, and a closed group lists its spells. Concentration spells are tagged C. Cantrips roll straight away; slot spells have a Cast button that asks which slot to use, with Undo, as before. Bonus-action and reaction spells (Healing Word, Shield) are listed under Bonus Action and Reaction.
- Homebrew spells have a new **Kind of spell** field that picks their Cast a Spell group; left blank, healing spells go under Healing, spells with dice under Damage, and the rest under Utility.
- **Phone:** the header stays small. A dock at the bottom switches between Turn, Checks, Spells, Gear and Story, with the dice bar just above it. The AC and HP strip stays pinned at the top. Turn starts with Inspiration, Rest and Level up; Checks has the ability plates in a 3 × 2 grid, passive scores, saving throws and the grouped skills (no check buttons and no empty Constitution group).
- Works in light and dark mode.
- The Traits & story view heading reads **Features and traits**, as on paper.

### Paper sheet matches the Play sheet
- Page 1 has a new **Bonus actions & reactions** panel: class features (Cunning Action, Second Wind, Uncanny Dodge…), bonus-action and reaction spells (up to six, marked C for concentration), and Opportunity attack.
- Racial save notes (Dwarven Resilience, Fey Ancestry, Brave) are printed under the saving throws, and skill notes such as "Disadvantage: chain mail" next to Stealth.
- Skills are grouped by ability, in the Play sheet's order, instead of A–Z with an ability tag.
- "Limited-use features" is now **Limited uses**, as on the Play sheet.
- Page 1 Notes fills the space that is left, so page 1 stays one page.
- Fixed: on the Full-text spell pages, the spell level bars printed dark text on the dark bar.

### New look: Heraldry
- One colour system across the app. Light mode: cool stone background, off-white panels, near-black ink, deep blue for actions and links. Dark mode: the same scheme at night, navy with brighter blue. The old cream-and-gold palette is gone from the screens. The paper sheet keeps its parchment look and prints exactly as before.
- Each ability has its own heraldic colour (Strength red, Dexterity green, Constitution orange, Intelligence blue, Wisdom purple, Charisma gold). It's used on the ability shields, the sheet's ability boxes (a coloured left edge and modifier) and the review page's ability tiles. All of them pass 4.5:1 contrast in both themes.
- Class, race and starter icons are heater shields. Portrait presets stay round.
- New fonts: Barlow Semi Condensed for the interface and every number (lined, equal-width digits), and Spectral for headings, names and prose. Both are bundled for offline use. Small labels are no longer in capitals.
- The Level up button and key-ability highlights (ability scores step, review tiles) are blue instead of gold.
- The fonts' licences (SIL Open Font License 1.1) and copyright notices now ship with them in `fonts/`.
- Selectable cards keep their lift and get a blue ring and tint when picked.
- Fixed: in dark mode, picked skill and option chips and the Ritual / Concentration spell tags had dark text on a dark background. The paper sheet's headings no longer turn light in the on-screen preview in dark mode.

### Paper sheet: features, notes and spell text
- **Portrait on page 1.** The character portrait now sits in page 1's header, next to the name, instead of on page 2.

- **Full spell text on the paper sheet.** Before printing, pick **Spells: Short / Full text** in the print toolbar (remembered between prints). Short is the spell page with a one-line summary of each spell. Full text replaces those summaries, on the same spell page, with each spell's full SRD text: two columns on plain paper, a heading bar for each level, casting time, range, components and duration, and a box to tick for prepared spells. It runs onto more pages when there are many spells. Homebrew spells show their summary. There's no option to leave the spell page out any more.
- **Known and prepared counts on the spell page.** Under the slots, a line for each spellcasting class: cantrips known against the limit, plus any from race or subclass; spells known (Bard, Sorcerer, Ranger, Warlock); spells in the spellbook (Wizard); and prepared spells against the limit, plus always-prepared ones and where they come from. A short note says how to change them.
- Prep boxes are printed only for Wizards, whose spellbook holds more than they prepare. Clerics, Druids and Paladins list just their prepared spells, so their boxes, all filled, are gone. Always-prepared spells (e.g. Life Domain) are tagged in Full text too, and race spells such as the High Elf cantrip are tagged with their source.
- Fixed: on spell pages without a Prep column (Bard, Sorcerer, Ranger, Warlock, and now Cleric, Druid, Paladin), the spell name column was squeezed to 22px.
- Page 2's "Features, traits & feats" is now "Features and traits", grouped under Class features, Racial traits, Background feature and Feats (only the groups a character has).
- The features read in one column, with Notes right under them in the same column, filling the rest of the page with writing lines. Characters with more than 16 features and traits (high levels) switch to two columns so page 2 still fits on one sheet.
- The right column keeps personality, appearance and backstory, so backstory has more room.

### Review page redesigned
- The review step shows the character once, in one card: portrait, name, and class · race · background · alignment; then Combat (Armor Class, Hit Points, Speed, Initiative, Proficiency, Passive Perception) and Abilities side by side on wide screens, stacked on narrow ones.
- Each ability shows its modifier large, its score in a pill, and its saving throw; a gold dot marks saving-throw proficiency. Trained skills are chips, with expertise marked ★.
- **Your choices:** below the skills, everything the player picked: spells by level (cantrips, then each level with its slots; extra spellbook spells on one line; spells from race or subclass tagged with where they came from; at most 8 per level, then "+N more"), feats with what was picked inside them, class options such as Fighting Style, and languages and tools with their source. Each row has a Change link to its builder step. Automatic racial traits and class features are only counted, since the sheet lists them.
- The summary panel on the right is hidden on this step, since the card replaces it.
- One way forward: the last button is "▶ Play", shaped like the header's Play (dark in light mode, gold in dark mode). The duplicate "Open character sheet", "Print a paper sheet" and the summary panel's "Open play sheet" are gone; printing is still the 🖨 Print tab in the header.

### Fixed
- Play sheet, wide screens: in a short window the Resources column was cut off below Spellcasting, and at the bottom of the page it slid up and hid the AC/HP strip. The strip now stays at the top of the column, and the panels under it scroll on their own when they don't fit. The column stops above the dice bar.

## v1.1 — 2026-12-11

### Selectable cards stand out
- Option cards (class, race, background and the rest) now read as buttons: a firmer border and a raised shadow at rest, and they lift with a gold border on hover. The picked card gets a gold border and ring, a warm tint and a ✓ badge on its corner. Keyboard focus shows a gold outline. Text still meets WCAG AA in light and dark.

### New picks lead you to them
- After levelling up, if the new level brings spells, cantrips, skills or a feat to pick that the level-up box doesn't show itself, the box lists them. "Next: choose spells →" (or skills, or feat) takes you to that builder step. "Later" closes the box. If more than one step has new picks, the next step's banner picks up the rest.
- That covers new known spells and cantrips, a wizard's 2 spellbook spells, prepared casters' extra prepared spells, and Pact of the Tome's 3 cantrips when you take it while levelling up.
- In the builder, a choice that creates picks on a step you've already been through shows a "New picks waiting" banner with a button to that step. Examples are Pact of the Tome on the Class step (cantrips) and a feat with skill or spell picks.
- Picks that already appear where you are (such as Skilled's three skills right under the feat) don't show a banner.

### Full rules text (SRD 5.1)
- Spells, class and subclass features, racial traits, the Acolyte's background feature, the Grappler feat and conditions can now show their full rules text from the System Reference Document 5.1, licensed under CC-BY-4.0. The app's own one-line summaries stay as they were.
- On the play sheet, each spell has a ▾ button after Cast. It opens the spell's level, school, casting time, range, components, duration and full description under the row. Features and traits have a "Full rules text ▾" link under their summary. A chosen option such as a fighting style or invocation is included with its feature, and active conditions show their full text too.
- The ↗ links to dnd5e.wikidot.com are gone. The ¶ next to a spell's name in the builder opens its full text in the app, so it also works offline. The setting is now called "Show full-text buttons".
- Anything the SRD doesn't include says "Not in the SRD: summary only." That covers 42 spells (such as Hex, Chromatic Orb and the smite spells), subclasses other than the one per class in the SRD, most subraces, every background except Acolyte, and every feat except Grappler.
- Tables that the SRD prints inside rules (Wild Shape's beast shapes, Confusion, Teleport, Exhaustion, the Circle of the Land spells and others) display as tables.
- The sheet footer carries the CC-BY attribution. "PHB" page references stay.
- Rules-term tooltips (Initiative, Advantage, Concentration, Death saving throws, Spell slots and about 40 more) keep their plain-language line and add the SRD rules text under it. Long text scrolls inside the tooltip.
- Weapon property tooltips (finesse, versatile, heavy, light, loading, reach, thrown, two-handed, ammunition, range, special, simple, martial) add the SRD wording too.

### Look and feel
- Home, the builder and Rules now use the same warm parchment colours and dark brown header as the play sheet in light mode, instead of grey and navy. The browser's theme colour and the home-screen app colour match. Dark mode is unchanged.
- The d20 buttons beside abilities, saving throws, skills, initiative and spell attack are quiet grey dice until you point at or tap them, so the numbers stand out. Attack and damage "Roll" buttons keep their full style.
- A hero without a portrait shows its class icon on Home (✨ for a cleric, ⚔️ for a fighter…) instead of a plain letter.
- Hero cards keep Play, Edit and ⋯ on one row, with the date on the right.
- The sheet header keeps Background and Alignment together next to the name, instead of spreading them across the page.
- The −5 / −1 / +1 / +5 hit point buttons are now small centred chips under Amount, Damage and Heal.
- The conditions toggle reads "Show 9 more ▾" / "Show fewer ▴" and looks like a link, so it no longer passes for another condition.
- On phones, Home shows "Character Forge" in the header.
- New body font: Source Sans 3 replaces Alegreya Sans. Its letters are a little larger, and its numbers are full height and equal width, so stats, bonuses and dice line up. Semibold text now uses a real semibold. Headings stay in Alegreya. The page is 23 KB smaller.
- Dark mode: Damage, Heal, the active phone tab, step checkmarks, help icons and other filled buttons now use dark text, so they're readable. The "Skip to content" link and the spell-slot "left" count are readable too.
- Light mode: grey helper text and the gold help icon are a little darker, to meet contrast guidelines.
- Desktop header: a long character name is shortened with "…" instead of pushing the buttons onto a second row. Around tablet width (1010px and below), the sheet actions fold into the ⋯ menu sooner.
- Phone play sheet: the pinned vitals strip is shorter, the dice bar sits flush on the tab bar, and the tab bar shows an edge shadow when more tabs are off-screen.

### Play sheet
- On phones, the bottom section bar highlights the section you're reading. It used to say "Features" while you were on Spells, and "Combat" while you read the spell list.
- Notes now comes first in the Story section, above Personality traits. The section links read Notes, then Story, and the desktop tab is "Notes & story".
- Spell slots have no "Use 1" / "Undo" buttons: tap a box to mark a slot used, and tap it again to clear it.
- Every spell has the same plain "Cast" button, right-aligned on the spell's line. Cantrips without a roll (like Guidance) now have one too, and the cantrip button no longer shows a die.
- Skills always lists all 18. The "Trained / All 18" filter is gone, and so are "untrained" and "trained" in the legend; only "expertise" remains. Expertise dots are now gold in light mode too, so they don't look like trained dots.
- Tooltips are readable in dark mode. Before, they showed white text on a light panel.
- The combat section's first heading reads "Actions – Attack, Cast a Spell, Dash, Dodge, Help, Hide…". "All actions" under it expands every action you can take (Attack, Grapple, Shove, Cast a Spell, Dash, Disengage, Dodge, Help, Hide, Ready, Search, Use an Object), with a line on what each does.
- Short rest and Long rest are now one "Rest" menu in the top bar.
- On phones, tapping a rules term (like Charisma) shows its explanation in a panel above the bottom bars. Before, it could run off the right side of the screen.

### Play sheet (phone)
- Once you scroll, the pinned AC/HP strip folds into one slim row with a ± button. Tap it to damage or heal, and tap × to fold it again. The pinned controls now take about 27% of the screen instead of a third. At the top of the sheet the full controls show as before.
- The dice bar at the bottom stays on one row. Before, a note like "Took 3 damage." pushed the Normal / Adv / Dis switch onto two lines. On phones such notes now stay beside the control that made them (and in the roll log). The bar shows only roll results, and on very narrow screens just the total.

### Builder
- The live summary now lists "Give your character a name" for an unnamed starter, matching the "1" on the step list, instead of saying "Work through the steps".
- Builder option cards (class, race, background, Quick start) are wider on desktop: two columns instead of three at common widths, so their text no longer wraps after a few words.
- The Quick start heroes in Concept & Rules now show the same icons and difficulty badges (Easiest, Easy, Medium, Tricky) as the starter cards on Home.
- Bigger text on builder option cards: the gold summary line, the description (with more line spacing) and the difficulty badges. Compact grids keep their smaller text.

### For maintainers
- The app is now ordinary readable files: `index.html`, `app.js`, `app.css`, `boot.js` and `fonts/`. Before, it was one minified `index.html`. It still has no build step, and GitHub Pages publishes it as before. See the README.
- The offline cache saves and updates all of the app's files together, so a half-finished update can never mix old and new files. Changing any file brings up the Reload prompt.
- Automated tests (`npm test`) run on every pull request and every push to `main`. Each pull request gets a comment with a preview link.
- Nothing changes for players: every screen looks the same as before.

### Offline and install
- When a newer version has been published, a "A new version of Character Forge is ready" message with a Reload button appears. Before, you saw the old version until a later visit, with no sign an update was waiting.
- Loading a page that was never saved offline, while offline, now fails cleanly instead of throwing an error.
- The browser and phone status bar colour now matches the header on each screen and in dark mode. Before, it showed an old red from an earlier design.

### Fixes
- The ⋯ menu on a hero card on the home page was cut off by the card. It now opens over the page, and on narrow phones it shifts to stay on screen. This applies to every ⋯ menu.
- Saved characters or homebrew that can't be read are no longer erased. The original data is kept under a `.recovered-…` key in browser storage and a message explains what happened. If there's no room to keep a copy, saving pauses instead of overwriting.
- A custom item saved to Homebrew from the play sheet was lost the next time you edited Homebrew in the same session.
- Clicking a starter hero again reopens the one you haven't touched yet, instead of adding another "Unnamed hero" each time.
- A starter hero no longer opens with a red "Give your character a name" error. It appears once you leave the step without a name.
- The play sheet no longer calls a missing name an "unfinished choice". It says the hero is ready to play and links straight to the name field, matching the Home card.
- Deleting a character also clears its saved builder progress.
- A failed import no longer adds the file's homebrew anyway. Files holding only homebrew still import.
- The "Imported …" message now shows when the file also contained homebrew.
- Back on the Rules and Homebrew pages no longer leaves the app when you opened them directly or arrived from another site.
- Uploaded portraits with a transparent background no longer turn black. Ordinary photos are still saved as small JPEGs.

## v1.0 — 2026-12-07

### Gear and feats
- Armor types and weapon descriptions.
- Custom items, which you can save to Homebrew.
- Custom feats.

### Play sheet
- **Dice:** the tray starts collapsed and shows each result in a pill. Roll pills, and Normal/Adv/Dis buttons on the dice bar.
- **Spell slots:** using one shows a toast with Undo. Undo also ends or restores concentration.
- **HP and conditions:** HP buttons for −5, −1, +1 and +5. Conditions and exhaustion tracking.
- **Desktop layout:** tabs for Spells, Features, Gear, and Story & notes. Sheet actions sit in the header.
- **Phone layout:** a vitals strip at the top and a More menu.
- **Smaller changes:**
  - The story is now editable.
  - The skill list can show Trained or All.
  - Player only shows when it's filled in.
  - XP is gone.

### Look and feel
- Redesign with embedded Alegreya fonts.
- Parchment background on the sheet and in print.
- Warm "candlelit" dark mode.
- Chips and bigger tap targets.

### Phone
- The header is one row.
- Vitals stay pinned to the top.
- Tab bar along the bottom and a dice bar docked above it.

### Home
- Starter heroes with difficulty badges.
- Each character card shows level, AC and HP, with Play as the main button.
- ⋯ menus on cards and a Backup menu.
- "v1.0" label at the bottom of the page.

### Builder
- Class now comes before Race, with ★ badges.
- Calmer step checkmarks.
- The last step is now "Story & Review".
- Ability cards show the modifier first.
- Optional sections.
- Preset portraits.
- A 🎲 Roll idea button.
- Fixed: progress carried over when you switched characters.
- Fixed: a new character showed "✓ Ready" too early. It now says "In progress".

### Performance and offline
- The parchment texture is drawn once instead of every time.
- Notes no longer slow down while you type.
- The app works offline and can be installed to the home screen.

### Fixes
- Five copy bugs.
- The "choose a class" text.
- The name warning appeared too early.
- The conditions box caused sideways scrolling on phones.

## First release — 2026-12-05
- Character Forge app added.
