# Meal Planner — household dinners

Weekly dinner planner: builds a dinner plan from the saved recipes (the household
chooses how many dinners and which nights each week), produces a grocery list,
pushes it to AnyList, updates a dashboard page, and emails the plan. The scheduled
task fires **every Saturday at 3 pm**: it asks how many dinners and which nights
first (step 0), then runs the workflow for the coming week (the Sunday that
starts tomorrow). Also runs on demand ("run the meal plan").

First-time setup on a new machine: see [SETUP.md](SETUP.md). Do that before the
first run — the AnyList push and the dashboard both need one-time configuration.

## House rules
- **Vegetarian-first**: at most 1 non-vegetarian dinner per week, and rarely; always
  include the veg substitution note for meat recipes.
- **Protein cap: at most 2 dinners per week share a primary protein.** The planner
  used to require all-different proteins; on 2026-11-01 that became a cap of 2
  (`MAX_PER_PROTEIN` in `scripts/planner.py`), so a week can have two tofu dinners
  but not three. The other per-week limit is at most 1 non-vegetarian.
- **The Kale Power Salad is on the plan every other week.** It's a `"recurring"` entry
  in `data/preferences.json` (`id`, `every_n_weeks: 2`, `anchor: 2026-11-01`), so it
  lands on the Sunday weeks 11-01, 11-15, 11-29, … and counts as one of that week's
  dinners. Decided 2026-11-01. To change the schedule or add another recurring
  recipe, edit that list; no code change needed.
- **Fresh garlic is never a pantry staple.** Any garlic that isn't garlic powder or
  garlic salt (cloves, minced, grated, etc.) must be recorded as
  `"pantry_staple": false` in `data/recipes.json` so it always lands on the grocery
  list and gets pushed to AnyList. Only dried garlic (powder/salt) stays a staple.
  (Decided 2026-08-30, after garlic was missing from a shopping list.)
- **Noodles/pasta, tofu, gnocchi, tomatoes and croutons always get pushed to AnyList.** `data/anylist_rules.json`'s
  `include_keywords_regex` (`noodles?|pasta|tofu|gnocchi|tomatoes|croutons?`) overrides every exclude rule for
  these — needed because some ingredient names are "X noodles or rice noodles" /
  "pasta, polenta, or grain of choice" style either/or compounds that also contain
  an excluded staple word (rice, polenta, grain) and would otherwise get dropped.
  (Decided 2026-08-30; tomatoes added 2026-11-01 after the `oil` exclusion was dropping
  oil-packed sun-dried tomatoes. That rule now ignores "oil-packed".) Raw cashews are the
  opposite case: the household keeps them stocked, so they are in `exclude_items` and
  left off the AnyList push.
- **Universe of meals = `Recipes/` folder only.** Never add outside recipes without
  asking first. New saved .mhtml files dropped into `Recipes/` need to be extracted
  and added to `data/recipes.json` — `scripts/extract_recipes.py` pulls the raw
  schema.org data where the source page provides it, but most pages don't, so the
  structured records in `data/recipes.json` were built by reading each page's text.
  Adding a recipe means producing a record matching the existing schema: id, name,
  source_url, protein_primary, vegetarian/vegan, servings, times, per-ingredient
  entries (item, quantity, unit, store category, pantry_staple), nutrition, tags.
  `instructions` (step-by-step text) and `page_url` (its published clean recipe
  page) get filled in later, the first time the recipe is actually selected into
  a week's plan — see step 4 of the weekly workflow.

## Weekly workflow
Run in order. The date argument is optional — it defaults to the current or next
Sunday (on a Saturday that is tomorrow), and every step is idempotent for a given
week.

0. **Ask first, before running anything.** Ask the household how many dinners they
   want for the coming week and for which nights (Sunday through Saturday; the
   plan's Sunday itself counts as a night), and wait for the answer. Only skip the
   question if the request already states both the count and the nights. If nobody
   can answer (an unattended session, or no way to ask), run nothing and say so
   plainly in the summary; never fall back to a default week silently. The
   scheduled run does this every Saturday at 3 pm.
0b. **Confirm the dinners before running.** Once you have the count and nights,
   propose the dinners and wait for the household's OK. Nothing is written yet:
   `python scripts/planner.py [YYYY-MM-DD] --nights Mon,Tue --preview` prints the
   proposal with each recipe's id (it works even if a plan already exists for that
   week). Show the dinners (name, night, protein, time) and ask: approve, re-roll
   (`--preview --seed 2`, then 3, ...), or swap in specific recipes they name. If
   they name recipes, use exactly those. Run nothing else until they approve. The
   request can skip this only when it already names the exact dinners. The
   approved set is passed to step 1 as `--meals`. Added 2026-11-21.
1. `python scripts/planner.py [YYYY-MM-DD] --nights Mon,Wed,Thu --meals id1,id2,id3`
   — writes the approved dinners, one per night asked for (the count follows from
   the nights; a bare count like `3` uses the first N of Mon–Sat, and with neither
   it defaults to 4, Mon–Thu), writes `data/plans/<sunday>.json`, appends
   `data/history.json`. Without `--meals` it picks for you, which is only for a
   request that explicitly says to skip confirmation. "Plan already exists" is a
   normal, successful result for a re-run; `--force` replaces the week's plan
   (replacing a week also means clearing that week's old recipe items from AnyList
   first, tagged "<sunday> meal plan:", leaving favorites and hand-added items).
   Night dates are the plan's Sunday plus the weekday, so Monday is the day after.
2. `python scripts/grocery.py [YYYY-MM-DD]` — writes `data/plans/<sunday>_grocery.json`.
   Ingredients are combined across recipes: the same item merges into one line, "no unit"
   and "count" are the same thing, and an item with no quantity ("avocado, for serving")
   folds into the same item wherever it has one. If two recipes spell one ingredient
   differently ("sliced almonds" vs "toasted sliced almonds"), fix the item name in
   `data/recipes.json` so they merge. (Fixed 2026-11-29 after avocado and almonds were each listed twice.)
3. `node scripts/anylist_push.js [YYYY-MM-DD]` — pushes items to the AnyList list
   named in `~/.meal-planner/anylist.env`. **Exit code 2 means credentials are
   missing and nothing was pushed** — surface that in the run summary rather than
   treating the run as successful. Exit 4 means the `anylist` package isn't installed.
   Exit 5 means there is no grocery file for the week it resolved to — check the
   week it names in the error, since that is the one it was about to push.
   Re-running a week is safe even after the household has shopped: items already
   on the list, or checked off with that week's tag (`<sunday> meal plan:` for recipe
   items, `Weekly favorite (<sunday>)` for favorites), are skipped, never re-added.
   `--dry-run` prints what would be added without touching the list. To replace a
   week's dinners, remove only that week's still-unchecked recipe items first.
   The script prints the week it is pushing; confirm that line matches the week
   you intend, and pass the Sunday explicitly (`node scripts/anylist_push.js
   YYYY-MM-DD`) whenever there is any doubt.
   Before pushing, applies `data/anylist_rules.json`: omits ingredients we usually
   have stocked (spices, oils, grains, lentils, and a curated set of condiments/
   broths/etc. — see that file's notes for what's excluded vs. deliberately kept),
   swaps fresh-produce measurements for a whole-item buy (e.g. "2 tbsp lemon
   juice" -> "1 lemon"), and assigns each item an AnyList aisle category
   (`categoryMatchId`) so the app groups them under its built-in headers
   (Produce, Dairy, Meat, etc.) instead of one flat list. This only changes what's
   pushed to AnyList — the grocery JSON and dashboard stay at full recipe-accurate
   detail so the two can be cross-checked against each other. New recipes may
   introduce pantry items not yet covered by the rules file (exclusion or
   category); when that happens, ask before adding them rather than guessing.
   `node scripts/anylist_push.js --clear` removes every item currently on the
   list (useful when re-testing the filtering logic). After the recipe-derived
   items, it also adds every item on that AnyList list's built-in "favorites"
   (managed in the AnyList app itself, e.g. bananas, eggs, coffee) — every
   week, not just a one-time thing. Same idempotency: skipped if already on
   the list unchecked.
4. For any of this week's recipes that don't yet have `"instructions"` in
   `data/recipes.json`: read the recipe's page from `Recipes/<file>.mhtml` (see
   `scripts/extract_recipes.py`'s `mhtml_html()` for pulling plain text out of the
   .mhtml, or just read it directly) and add an `instructions` array (clean step
   strings, no ads/commentary/comment-thread noise) to that recipe's record —
   matching the style of the ones already done. Then
   `python scripts/build_recipe_pages.py <recipe-id> [<recipe-id> ...]` to render
   `docs/recipes/<id>.html`. If the recipe doesn't yet have a `page_url` in
   recipes.json, set it to `https://markwyand-home.github.io/meal-planner/recipes/<id>.html`
   (the GitHub Pages URL that path resolves to once pushed). This is a one-time
   cost per recipe — once `page_url` is set it's reused every time that recipe
   comes back into rotation.
5. `python scripts/build_dashboard.py [YYYY-MM-DD]` — regenerates `docs/index.html`.
   Each meal's title links to its recipe's `page_url` (clean instructions-only
   page) when set, falling back to the original noisy `source_url` otherwise.
6. Commit and push so GitHub Pages redeploys the live site:
   `git add docs/ data/recipes.json data/plans/<sunday>.json data/plans/<sunday>_grocery.json data/history.json`
   then commit (message like `Week of <sunday>: dinner plan`) and `git push`.
   **This auto-commit/push is scoped to this scheduled weekly routine only** — the
   user explicitly authorized it for this task; it does not extend to other edits
   in this project or repo. Only stage the paths listed above, never `git add -A`,
   so unrelated in-progress local edits aren't swept into the weekly commit.
7. Email the plan to the addresses listed in `~/.meal-planner/recipients.txt` (one
   per line, outside this public repo — read it at run time; subject
   "Dinner plan — week of <Monday's date>"): the meals with links, times and
   protein, any veg-substitution notes, average per-serving nutrition, a line
   confirming groceries are in AnyList, and the dashboard link. If no mail tool
   is connected in the session, say so in the summary instead of silently
   skipping.

   **HTML goes in the mail tool's HTML field, never its plain-text body.** Gmail's
   `send_message` has both `htmlBody` (rich) and `body` (plain-text alternative);
   putting markup in `body` delivers a wall of visible `<p>` tags, which is what
   happened on 2026-09-17. Send `htmlBody` with the formatted version **and**
   `body` with a plain-text version of the same content — never markup in `body`.
   If the available mail tool has no HTML field, send plain text only: no tags.

   **Keep the HTML minimal — no inline CSS.** Allowed: `<h2>`, `<p>`, `<strong>`,
   `<em>`, `<a href>`, `<br>`, `<ul>/<li>`, `<hr>`. No `style=` attributes, no
   `<div>` nesting, no wrapper element around the whole message. Gmail renders
   that fine, and the household is two people who need the meals, links and times
   — not a designed email.

   This is a reliability rule, not a taste one. A large styled HTML document is
   the single densest thing this workflow puts inside a tool parameter, and on
   2026-09-17 the send was rejected twice with "failed to produce a valid tool
   call" before a third attempt went through. Nothing reached Gmail on the failed
   attempts; the payload never serialized. A small tag set keeps the parameter
   small enough that the send works first time, without a human noticing and
   asking for a retry. If a send is ever rejected that way, shrink the HTML —
   do not just retry the same payload.

**Hosting**: the dashboard and recipe pages are served by GitHub Pages from the
public `markwyand-home/meal-planner` repo (`main` branch, `/docs` folder) at
`https://markwyand-home.github.io/meal-planner/` — a fixed URL that updates
automatically on every push, no manual republish/re-pin step and no per-week URL
lookup needed. The repo is public (recipes and meal-plan data are visible to
anyone with the URL; no secrets live in it — AnyList credentials stay in
`~/.meal-planner/anylist.env`, outside the repo).

Verify at the end of a run that steps 1–6 all produced their outputs, and that the
push succeeded (`git push` didn't fail — e.g. on a conflict with a manual edit made
between runs). A partial run (plan written but no grocery file, or a
`docs/index.html` older than the plan, or a push failure) means the pipeline
stopped midway and the week is not actually done — say so plainly rather than
reporting the dashboard link as current.

## Preferences & feedback
- Ratings live in `data/preferences.json`:
  `{"ratings": {"<recipe-id>": {"rating": "loved|liked|ok|disliked|never", "notes": "…"}}, "exclusions": ["<id>", …]}`
- When someone gives feedback ("we loved X", "skip Y for a while"), update this file.
  `never` and entries in `exclusions` remove a recipe from rotation entirely.
- The planner excludes repeats within 2 weeks, down-weights recent and disliked
  recipes, and boosts loved ones. Two recipes are tagged `"role": "light"`
  (side-style salads) and surface less often as mains.
- `"recurring"` in the same file lists recipes that are always included on a schedule:
  `[{"id": "<recipe-id>", "every_n_weeks": 2, "anchor": "YYYY-MM-DD"}]`. A week is due
  when its Sunday is a whole multiple of `every_n_weeks` from the anchor. Excluded or
  `never`-rated recipes are skipped, and a short week keeps them first.

## Credentials
The AnyList login lives in `~/.meal-planner/anylist.env`, deliberately outside this
folder so it is never synced to cloud storage or copied along with the project.
Never print its contents. It is the only secret this project uses.

## Troubleshooting
- **Scripts fail with "Permission denied" when Python or Node opens them.** Some
  endpoint-protection software blocks reads of newly created script files. Work
  around it by piping through stdin and passing the project path via the
  environment: `MEAL_PLANNER_HOME="<project dir>" cat scripts/planner.py | python -`
  (same shape for `node -`). All scripts support this.
- **`node`/`npm` not found** after installing Node via winget: the installer's
  directory may not be on PATH. Locate `node.exe` under
  `%LOCALAPPDATA%\Microsoft\WinGet\Packages\` and either add it to PATH or call it
  by full path.
