// Reads the published Google Sheet (CSV), identifies every title from its IMDb id and writes data.json.
//   series -> TVmaze (no key), movies / fallback -> OMDb (OMDB_API_KEY)
// Already-known titles come from the previous data.json (the live site) so nothing is fetched twice.
// Usage: node scripts/sync.mjs [output-path]
import { readFile, writeFile, mkdir, appendFile } from 'node:fs/promises';
import { dirname } from 'node:path';

const SHEET_URL = process.env.SHEET_CSV_URL || 'https://ast-watchlist-data.metrickingfisher256.chatgpt.site/watchlist.csv';
const PREV_URL = process.env.PREV_DATA_URL || 'https://apps.ahmadsalehtuffaha.com/watchlist/data.json';
const OMDB_KEY = process.env.OMDB_API_KEY;
const OUT = process.argv[2] || 'data.json';
const FORCE = process.env.FORCE === 'true' || process.env.FORCE === '1';
const REFRESH_AFTER_H = 20; // series still airing are re-checked about once a day
const RETRY_MISS_AFTER_H = 6; // titles nobody could identify are retried every 6 hours
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hoursSince = (iso) => (iso ? (Date.now() - new Date(iso).getTime()) / 36e5 : Infinity);

if (!OMDB_KEY) console.warn('OMDB_API_KEY is missing: movies will not be identified.');

// ---------- sheet ----------
function parseCsv(text) {
  const rows = [];
  let row = [], cell = '', q = false;
  text = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      if (row.some((x) => x.trim())) rows.push(row);
      row = [];
    } else cell += c;
  }
  row.push(cell);
  if (row.some((x) => x.trim())) rows.push(row);
  return rows;
}

async function sheetRows() {
  const res = await fetch(SHEET_URL, { cache: 'no-store' });
  if (!res.ok) throw new Error(`Sheet ${res.status}`);
  const [head, ...body] = parseCsv(await res.text());
  const col = (name) => head.findIndex((h) => h.trim().toLowerCase() === name);
  const iUrl = col('imdb'), iEnt = col('enthusiasm'), iTags = col('tags');
  if (iUrl < 0) throw new Error('Sheet has no "IMDb" column');
  const byId = new Map();
  for (const r of body) {
    const link = (r[iUrl] || '').trim();
    const id = link.match(/tt\d{5,}/)?.[0];
    if (!id) { if (link) console.warn(`Skipped (no IMDb id): ${link}`); continue; }
    const n = Number(r[iEnt]);
    byId.set(id, {
      id,
      url: `https://www.imdb.com/title/${id}/`,
      enthusiasm: Number.isFinite(n) && r[iEnt]?.trim() !== '' ? n : null,
      tags: (r[iTags] || '').split(/[,;]/).map((t) => t.trim()).filter(Boolean),
    });
  }
  return [...byId.values()];
}

// ---------- previous data (cache) ----------
async function previous() {
  try {
    const res = await fetch(PREV_URL, { cache: 'no-store' });
    if (!res.ok) return { items: [], map: new Map() };
    const data = await res.json();
    const map = new Map();
    for (const it of data.items || []) {
      const id = it.imdbId || it.meta?.imdb || it.url?.match(/tt\d{5,}/)?.[0];
      if (id) map.set(id, it);
    }
    return { data, items: data.items || [], map, generatedAt: data.generatedAt };
  } catch {
    return { items: [], map: new Map() };
  }
}

// ---------- lookups ----------
async function getJson(url, tries = 3) {
  for (let i = 0; i < tries; i++) {
    const res = await fetch(url);
    if (res.status === 429) { await sleep(1500); continue; }
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`${res.status} ${url.split('?')[0]}`); // never print the key
    return res.json();
  }
  throw new Error(`rate limited ${url.split('?')[0]}`);
}
const fullSize = (u) => (u && u.includes('media-amazon.com') ? u.replace(/\._V1_.*\.(jpg|png)$/i, '._V1_.$1') : u);
const yearOf = (d) => (d ? Number(String(d).slice(0, 4)) : null);
const clean = (s) => String(s || '').replace(/<[^>]*>/g, '').trim();

async function viaTvmaze(id, ov) {
  const tvm = (p) => getJson(`https://api.tvmaze.com${p}`);
  const found = ov.tvmaze ? { id: ov.tvmaze } : await tvm(`/lookup/shows?imdb=${id}`);
  if (!found) return null;
  const show = await tvm(`/shows/${found.id}?embed=seasons`);
  if (!show) return null;
  const rawSeasons = [...(show._embedded?.seasons || [])].sort((a, b) => a.number - b.number);
  let poster = show.image?.original || show.image?.medium || null;
  if (ov.posterSeason) { // anthology shows: a specific season's poster ("latest" or a number)
    const withImg = rawSeasons.filter((x) => x.image?.original || x.image?.medium);
    const pick = ov.posterSeason === 'latest' ? withImg[withImg.length - 1] : withImg.find((x) => x.number === Number(ov.posterSeason));
    if (pick) poster = pick.image.original || pick.image.medium;
  }
  const seasonList = rawSeasons.map((s) => ({ number: s.number, episodes: s.episodeOrder ?? null, year: yearOf(s.premiereDate) }));
  return {
    name: clean(show.name), category: 'Series', year: yearOf(show.premiered),
    language: show.language || null, ended: show.status === 'Ended',
    animation: (show.genres || []).includes('Animation'),
    meta: { source: 'tvmaze', id: show.id, poster, posterLarge: poster, backdrop: null, imdb: id, numberOfSeasons: seasonList.length || null, seasonList },
  };
}

async function viaOmdb(id) {
  if (!OMDB_KEY) return undefined; // cannot tell: not a "miss", try again later
  const d = await getJson(`https://www.omdbapi.com/?${new URLSearchParams({ apikey: OMDB_KEY, i: id })}`);
  if (!d) return null;
  if (d.Response === 'False') {
    if (/limit/i.test(d.Error || '')) throw new Error('OMDb daily limit reached');
    return null;
  }
  const isSeries = d.Type === 'series';
  const total = Number(d.totalSeasons);
  const poster = d.Poster && d.Poster !== 'N/A' ? d.Poster : null;
  return {
    name: clean(d.Title), category: isSeries ? 'Series' : 'Movies', year: yearOf(d.Year),
    language: d.Language && d.Language !== 'N/A' ? d.Language.split(',')[0].trim() : null,
    ended: isSeries ? /\d{4}\s*[–-]\s*\d{4}/.test(d.Year || '') : false,
    animation: /animation/i.test(d.Genre || ''),
    meta: { source: 'omdb', id: d.imdbID, poster, posterLarge: fullSize(poster), backdrop: null, imdb: d.imdbID, numberOfSeasons: isSeries && total > 0 ? total : null, seasonList: [] },
  };
}

async function identify(id, ov) {
  const tv = await viaTvmaze(id, ov);
  if (tv) return tv;
  return viaOmdb(id);
}

// ---------- main ----------
async function main() {
  let overrides = {};
  try { overrides = JSON.parse(await readFile('overrides.json', 'utf8')); } catch {}

  const rows = await sheetRows();
  if (!rows.length) throw new Error('Sheet is empty: refusing to publish an empty list');
  console.log(`Sheet: ${rows.length} titles`);
  const prev = await previous();

  const items = [];
  let fetched = 0;
  for (const row of rows) {
    const old = prev.map.get(row.id);
    const ov = { ...(overrides[row.id] || {}), ...(overrides[old?.name] || {}) };
    const ovKey = JSON.stringify(ov);
    const fetchedAt = old?.fetchedAt || prev.generatedAt || null;

    let need = !old;
    if (old && !old.meta && hoursSince(fetchedAt) > RETRY_MISS_AFTER_H) need = true;
    if (old && old.category === 'Series' && !old.ended && hoursSince(fetchedAt) > REFRESH_AFTER_H) need = true;
    if (old && (old.ovKey ?? '{}') !== ovKey) need = true;

    let base = old ? { ...old } : null;
    if (need) {
      try {
        const found = await identify(row.id, ov);
        fetched++;
        if (found) base = { ...found, fetchedAt: new Date().toISOString() };
        else if (found === null) base = { ...(old || {}), name: old?.name || row.id, category: old?.category || 'Series', meta: old?.meta || null, fetchedAt: new Date().toISOString() };
        if (found === null) console.warn(`No match: ${row.id}`);
        await sleep(600); // TVmaze allows ~20 calls / 10 s
      } catch (e) {
        console.warn(`Lookup failed for ${row.id}: ${e.message}`); // keep old data, retry next run
      }
    }
    if (!base) { console.warn(`Not added yet: ${row.id}`); continue; }
    items.push({
      id: row.id, imdbId: row.id,
      name: clean(base.name) || row.id,
      category: base.category || null, year: base.year ?? null, language: base.language || null,
      tags: row.tags, ended: !!base.ended, animation: !!base.animation,
      enthusiasm: row.enthusiasm, seasons: null, url: row.url,
      meta: base.meta || null, fetchedAt: base.fetchedAt || fetchedAt, ovKey,
    });
  }

  items.sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }));
  const same = JSON.stringify(items) === JSON.stringify(prev.items);
  const changed = FORCE || !same;
  console.log(`Fetched ${fetched} lookups. ${changed ? 'Changed: will deploy.' : 'No change: nothing to deploy.'}`);

  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, JSON.stringify({ generatedAt: changed || !prev.generatedAt ? new Date().toISOString() : prev.generatedAt, items }, null, 1));
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `changed=${changed}\n`);
}

main().catch((e) => { console.error(e); process.exit(1); });
