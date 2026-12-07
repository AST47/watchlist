// Reads the Notion "Watch List" database and enriches each title:
//   series  -> TVmaze (no key needed), falling back to OMDb
//   movies  -> OMDb (free key, env OMDB_API_KEY)
// Writes data.json.   Usage: node scripts/sync.mjs [output-path]
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

const NOTION_TOKEN = process.env.NOTION_TOKEN;
const OMDB_KEY = process.env.OMDB_API_KEY;
const DB_ID = process.env.NOTION_DATABASE_ID || '883d4f76927f40b7ba3f18cf43c52d50';
const OUT = process.argv[2] || 'data.json';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (!NOTION_TOKEN) {
  console.error('NOTION_TOKEN is missing.');
  process.exit(1);
}
if (!OMDB_KEY) console.warn('OMDB_API_KEY is missing: movies will have no poster.');

async function notionPages() {
  const out = [];
  let cursor;
  do {
    const res = await fetch(`https://api.notion.com/v1/databases/${DB_ID}/query`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${NOTION_TOKEN}`,
        'Notion-Version': '2022-06-28',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ page_size: 100, start_cursor: cursor }),
    });
    if (!res.ok) throw new Error(`Notion ${res.status}: ${await res.text()}`);
    const json = await res.json();
    out.push(...json.results);
    cursor = json.has_more ? json.next_cursor : undefined;
  } while (cursor);
  return out;
}

function toItem(page) {
  const p = page.properties;
  const name = (p.Name?.title || []).map((t) => t.plain_text).join('').trim();
  return {
    id: page.id,
    name,
    category: p.Category?.select?.name || null,
    year: p.Year?.number ?? null,
    language: p.Language?.select?.name || null,
    tags: (p.Tags?.multi_select || []).map((t) => t.name),
    ended: !!p.Ended?.checkbox,
    animation: !!p.Animation?.checkbox,
    enthusiasm: p.Enthusiasm?.number ?? null,
    seasons: p.Seasons?.number ?? null,
    url: p.URL?.url || null,
  };
}

// GET json; null on 404; retries on 429. Error messages never include the query string (keys).
async function getJson(url, tries = 3) {
  for (let i = 0; i < tries; i++) {
    const res = await fetch(url);
    if (res.status === 429) {
      await sleep(1500);
      continue;
    }
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`${res.status} ${url.split('?')[0]}`);
    return res.json();
  }
  throw new Error(`rate limited ${url.split('?')[0]}`);
}

// Amazon poster URLs carry resize modifiers; dropping them gives the full-size image.
const fullSize = (u) => (u && u.includes('media-amazon.com') ? u.replace(/\._V1_.*\.(jpg|png)$/i, '._V1_.$1') : u);

const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
const yearOf = (d) => (d ? Number(String(d).slice(0, 4)) : null);

async function viaTvmaze(item, ov) {
  const tvm = (p) => getJson(`https://api.tvmaze.com${p}`);
  let id = ov.tvmaze;
  if (!id && ov.imdb) id = (await tvm(`/lookup/shows?imdb=${ov.imdb}`))?.id;
  if (!id) {
    const list = (await tvm(`/search/shows?q=${encodeURIComponent(item.name)}`)) || [];
    const sameName = list.filter((r) => norm(r.show.name) === norm(item.name));
    const pool = sameName.length ? sameName : list;
    const byYear = item.year
      ? pool.find((r) => yearOf(r.show.premiered) && Math.abs(yearOf(r.show.premiered) - item.year) <= 1)
      : null;
    // Without a name or year match we'd rather have no poster than a wrong one.
    if (!byYear && !sameName.length) return null;
    id = (byYear || pool[0]).show.id;
  }
  const show = await tvm(`/shows/${id}?embed=seasons`);
  if (!show) return null;
  const rawSeasons = [...(show._embedded?.seasons || [])].sort((a, b) => a.number - b.number);
  let poster = show.image?.original || show.image?.medium || null;
  if (ov.posterSeason) {
    // Anthology shows: use a specific season's poster ("latest" or a season number).
    const withImg = rawSeasons.filter((x) => x.image?.original || x.image?.medium);
    const pick = ov.posterSeason === 'latest'
      ? withImg[withImg.length - 1]
      : withImg.find((x) => x.number === Number(ov.posterSeason));
    if (pick) poster = pick.image.original || pick.image.medium;
  }
  const seasonList = rawSeasons.map((s) => ({
    number: s.number,
    episodes: s.episodeOrder ?? null,
    year: yearOf(s.premiereDate),
  }));
  return {
    source: 'tvmaze',
    id: show.id,
    poster,
    posterLarge: poster,
    backdrop: null,
    imdb: show.externals?.imdb || null,
    numberOfSeasons: seasonList.length || null,
    seasonList,
  };
}

async function viaOmdb(item, ov) {
  if (!OMDB_KEY) return null;
  const type = item.category === 'Movies' ? 'movie' : 'series';
  const q = (extra) => getJson(`https://www.omdbapi.com/?${new URLSearchParams({ apikey: OMDB_KEY, ...extra })}`);
  let d = ov.imdb
    ? await q({ i: ov.imdb })
    : await q({ t: item.name, type, ...(item.year ? { y: String(item.year) } : {}) });
  if ((!d || d.Response === 'False') && !ov.imdb && item.year) d = await q({ t: item.name, type });
  if (!d || d.Response === 'False') return null;
  const total = Number(d.totalSeasons);
  return {
    source: 'omdb',
    id: d.imdbID,
    poster: d.Poster && d.Poster !== 'N/A' ? d.Poster : null,
    posterLarge: d.Poster && d.Poster !== 'N/A' ? fullSize(d.Poster) : null,
    backdrop: null,
    imdb: d.imdbID,
    numberOfSeasons: type === 'series' && total > 0 ? total : null,
    seasonList: [],
  };
}

async function enrich(item, overrides) {
  const ov = { ...(overrides[item.name] || {}) };
  // The IMDb link saved in Notion is the most reliable way to identify a title.
  ov.imdb ||= item.url?.match(/imdb\.com\/title\/(tt\d+)/)?.[1];
  if (item.category === 'Movies') return viaOmdb(item, ov);
  return (await viaTvmaze(item, ov)) || (await viaOmdb(item, ov));
}

async function main() {
  let overrides = {};
  try {
    overrides = JSON.parse(await readFile('overrides.json', 'utf8'));
  } catch {}

  const items = (await notionPages()).map(toItem).filter((i) => i.name);
  console.log(`Notion: ${items.length} titles`);

  for (const item of items) {
    try {
      item.meta = await enrich(item, overrides);
      if (!item.meta) console.warn(`No match: ${item.name}`);
    } catch (e) {
      console.warn(`Lookup failed for ${item.name}: ${e.message}`);
      item.meta = null;
    }
    if (item.category !== 'Movies') await sleep(1000); // TVmaze allows ~20 calls / 10 s
  }

  items.sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }));
  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, JSON.stringify({ generatedAt: new Date().toISOString(), items }, null, 1));
  console.log(`Wrote ${OUT}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
