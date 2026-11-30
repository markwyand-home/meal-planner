/**
 * Push the week's grocery list into AnyList.
 *
 * Credentials come from ~/.meal-planner/anylist.env (ANYLIST_EMAIL /
 * ANYLIST_PASSWORD), never printed. Target list from ANYLIST_LIST
 * (default "Groceries"). That file lives outside the project folder so it is
 * never synced to cloud storage or copied with the project.
 *
 * Run:  node scripts/anylist_push.js [YYYY-MM-DD]
 *       node scripts/anylist_push.js --clear   (removes every item from the list)
 *       node scripts/anylist_push.js [YYYY-MM-DD] --dry-run   (print what would be added)
 * The project folder is found from the script's location; override with
 * MEAL_PLANNER_HOME if you run it from elsewhere or pipe it via stdin.
 *
 * Idempotent: items already on the list (same name, unchecked) are skipped.
 *
 * Before pushing, applies data/anylist_rules.json: drops likely-already-stocked
 * pantry items (spices, oils, grains, lentils, condiments, etc. — see that file
 * for the exact list) and, for fresh-produce ingredients, swaps the recipe
 * measurement ("2 tbsp lemon juice") for a whole-item buy ("1 lemon"). This only
 * affects what gets pushed to AnyList — data/plans/<week>_grocery.json and the
 * dashboard keep the full, recipe-accurate list untouched for cross-checking.
 *
 * After the recipe-derived items, also adds every item on this list's AnyList
 * "favorites" (a built-in AnyList feature, managed in the app itself — not
 * anylist_rules.json) every week, e.g. household staples like bananas or coffee.
 */

const fs = require("fs");
const path = require("path");
const os = require("os");

const BASE = process.env.MEAL_PLANNER_HOME ||
  (typeof __dirname !== "undefined" ? path.resolve(__dirname, "..") : process.cwd());

const CRED_FILE = path.join(os.homedir(), ".meal-planner", "anylist.env");

// The `anylist` package may sit next to the project or in a shared install.
const LIB_CANDIDATES = [
  path.join(BASE, "node_modules", "anylist"),
  path.join(os.homedir(), ".meal-planner", "node_modules", "anylist"),
  path.join(os.homedir(), "AppData", "Local", "meal-planner-anylist", "node_modules", "anylist"),
  "anylist",
];
let AnyList = null;
for (const candidate of LIB_CANDIDATES) {
  try { AnyList = require(candidate); break; } catch (e) { /* try next */ }
}
if (!AnyList) {
  console.error("Could not find the `anylist` package. Run:  npm install anylist\n" +
    "in the project folder (or ~/.meal-planner).");
  process.exit(4);
}

// minimal .env parser (no extra deps)
function loadEnv(file) {
  const env = {};
  if (!fs.existsSync(file)) return env;
  for (const line of fs.readFileSync(file, "utf-8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
  return env;
}

// Formatted from local date parts, never toISOString(): that converts to UTC, so
// from ~8pm US Eastern onward it rolls to the next calendar day and this returns
// the Sunday after the intended one. The Python scripts all use a local date, and
// this has to agree with them or it reads a different week's grocery file.
function weekSunday(arg) {
  if (arg) return arg;
  const d = new Date();
  d.setDate(d.getDate() + ((7 - d.getDay()) % 7));
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function loadRules() {
  const rulesPath = path.join(BASE, "data", "anylist_rules.json");
  if (!fs.existsSync(rulesPath)) {
    return {
      exclude_categories: new Set(), exclude_keywords_regex: [], exclude_items: new Set(),
      include_keywords_regex: [], produce_conversions: {}, section_category_defaults: {}, item_category_map: {},
    };
  }
  const raw = JSON.parse(fs.readFileSync(rulesPath, "utf-8"));
  return {
    exclude_categories: new Set(raw.exclude_categories || []),
    exclude_keywords_regex: (raw.exclude_keywords_regex || []).map(p => new RegExp(p, "i")),
    exclude_items: new Set((raw.exclude_items || []).map(s => s.toLowerCase())),
    include_keywords_regex: (raw.include_keywords_regex || []).map(p => new RegExp(p, "i")),
    produce_conversions: raw.produce_conversions || {},
    section_category_defaults: raw.section_category_defaults || {},
    item_category_map: Object.fromEntries(Object.entries(raw.item_category_map || {}).map(([k, v]) => [k.toLowerCase(), v])),
  };
}

// include_keywords_regex overrides everything else below: an ingredient
// matching it (e.g. "chinese egg noodles or rice noodles", which also
// contains the excluded word "rice") is never treated as a pantry staple.
function isPantryStaple(it, category, rules) {
  const name = it.item.toLowerCase();
  if (rules.include_keywords_regex.some(re => re.test(name))) return false;
  if (rules.exclude_categories.has(category)) return true;
  if (rules.exclude_items.has(name)) return true;
  return rules.exclude_keywords_regex.some(re => re.test(name));
}

function fmtQty(q, unit) {
  if (q === null || q === undefined) return "";
  q = Math.round((q + 1e-9) * 100) / 100;
  const qStr = Math.abs(q - Math.round(q)) < 0.01 ? String(Math.round(q)) : String(q);
  if (unit === "count" || !unit) return qStr;
  return `${qStr} ${unit}`;
}

// For fresh produce, swap the recipe measurement for a whole-item buy (e.g.
// "2 tbsp lemon juice" -> "1 lemon"). See data/anylist_rules.json.
function applyProduceConversion(it, category, rules) {
  if (category !== "produce") return it;
  const conv = rules.produce_conversions[it.item];
  if (!conv) return it;
  const name = conv.name || it.item;
  const display = (fmtQty(1, conv.unit) + " " + name).trim();
  return { ...it, item: name, quantity: 1, unit: conv.unit, display };
}

// AnyList categoryMatchId for the app's built-in aisle headers. See
// data/anylist_rules.json's _category_note for the valid ids and reasoning.
function categoryFor(it, section, rules) {
  return rules.section_category_defaults[section]
    || rules.item_category_map[it.item.toLowerCase()]
    || "other";
}

(async () => {
  const env = loadEnv(CRED_FILE);
  const email = env.ANYLIST_EMAIL, password = env.ANYLIST_PASSWORD;
  const listName = env.ANYLIST_LIST || "Groceries";
  if (!email || !password) {
    console.error(`AnyList credentials missing in ${CRED_FILE} (ANYLIST_EMAIL / ANYLIST_PASSWORD). ` +
      "See SETUP.md. Skipping push.");
    process.exit(2);
  }

  const any = new AnyList({ email, password });
  await any.login();
  await any.getLists();
  const list = any.getListByName(listName);
  if (!list) {
    console.error(`List "${listName}" not found in AnyList. Available lists: ` +
      any.lists.map(l => l.name).join(", "));
    process.exit(3);
  }

  if (process.argv[2] === "--clear") {
    const toRemove = [...list.items];
    for (const item of toRemove) await list.removeItem(item);
    console.log(`AnyList "${listName}": removed ${toRemove.length} items.`);
    process.exit(0);
  }

  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const week = weekSunday(args.find(a => /^\d{4}-\d{2}-\d{2}$/.test(a)));
  const groceryPath = path.join(BASE, "data", "plans", `${week}_grocery.json`);
  if (!fs.existsSync(groceryPath)) {
    console.error(`No grocery list for the week of ${week} (${groceryPath}).\n` +
      "Run scripts/grocery.py for that week first, or pass the intended Sunday as an argument.");
    process.exit(5);
  }
  console.log(`Pushing the grocery list for the week of ${week}.`);
  const grocery = JSON.parse(fs.readFileSync(groceryPath, "utf-8"));
  const rules = loadRules();

  const existing = new Set(list.items.filter(i => !i.checked).map(i => i.name.toLowerCase()));
  // Re-running a week after the household has shopped must not bring back what
  // they already bought: items checked off with this week's tag count as done too.
  const bought = new Set(list.items
    .filter(i => i.checked && ((i.details || "").startsWith(`${week} meal plan:`) || i.details === `Weekly favorite (${week})`))
    .map(i => i.name.toLowerCase()));
  const act = async (item) => { if (!dryRun) await list.addItem(item); };
  let added = 0, skipped = 0, staples = 0;
  const wouldAdd = [];
  const staplesOmitted = [], converted = [];
  for (const [section, items] of Object.entries(grocery.sections)) {
    for (const raw of items) {
      if (isPantryStaple(raw, section, rules)) { staples++; staplesOmitted.push(raw.display); continue; }
      const it = applyProduceConversion(raw, section, rules);
      if (it.display !== raw.display) converted.push(`${raw.display}  ->  ${it.display}`);
      const name = it.display;
      if (existing.has(name.toLowerCase()) || bought.has(name.toLowerCase())) { skipped++; continue; }
      const item = any.createItem({ name, categoryMatchId: categoryFor(raw, section, rules) });
      item.details = `${grocery.week_of} meal plan: ${raw.for.join(", ")}`;
      await act(item);
      wouldAdd.push(name);
      existing.add(name.toLowerCase());
      added++;
    }
  }
  console.log(`AnyList "${listName}": ${added} items ${dryRun ? "would be added" : "added"}, ${skipped} already on the list or bought this week, ${staples} pantry staples omitted.`);
  if (dryRun && wouldAdd.length) console.log(`  Would add: ${wouldAdd.join("; ")}`);
  if (staplesOmitted.length) console.log(`  Omitted: ${staplesOmitted.join(", ")}`);
  if (converted.length) console.log(`  Converted to whole-item: ${converted.join("; ")}`);

  // Every week, also add AnyList's own "favorites" for this list (a built-in
  // AnyList feature, separate from the recipe-derived grocery list) — e.g.
  // household staples like bananas, eggs, coffee.
  const favList = any.getFavoriteItemsByListId(list.identifier);
  let favAdded = 0, favSkipped = 0;
  const favWouldAdd = [];
  if (favList) {
    for (const fav of favList.items) {
      if (existing.has(fav.name.toLowerCase()) || bought.has(fav.name.toLowerCase())) { favSkipped++; continue; }
      const item = any.createItem({ name: fav.name, categoryMatchId: fav.categoryMatchId });
      item.details = `Weekly favorite (${week})`;
      await act(item);
      favWouldAdd.push(fav.name);
      existing.add(fav.name.toLowerCase());
      favAdded++;
    }
  }
  console.log(`AnyList "${listName}": ${favAdded} favorites ${dryRun ? "would be added" : "added"}, ${favSkipped} already on the list or bought this week.`);
  if (dryRun && favWouldAdd.length) console.log(`  Would add: ${favWouldAdd.join("; ")}`);
  process.exit(0);
})().catch(e => { console.error("AnyList push failed:", e.message); process.exit(1); });
