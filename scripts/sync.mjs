// Reads the Notion "Watch List" database, enriches each title from TMDB, writes data.json.
// Usage: node scripts/sync.mjs [output-path]   (env: NOTION_TOKEN, TMDB_API_KEY, optional NOTION_DATABASE_ID)
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

const NOTION_TOKEN = process.env.NOTION_TOKEN;
const TMDB_KEY = process.env.TMDB_API_KEY;
const DB_ID = process.env.NOTION_DATABASE_ID || '883d4f76927f40b7ba3f18cf43c52d50';
const OUT = process.argv[2] || 'data.json';

if (!NOTION_TOKEN) {
  console.error('NOTION_TOKEN is missing.');
  process.exit(1);
}
if (!TMDB_KEY) console.warn('TMDB_API_KEY is missing: posters and extra details will be skipped.');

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

async function tmdb(path, params = {}) {
  const qs = new URLSearchParams({ api_key: TMDB_KEY, ...params });
  const res = await fetch(`https://api.themoviedb.org/3${path}?${qs}`);
  if (!res.ok) throw new Error(`TMDB ${res.status} ${path}`);
  return res.json();
}

async function findOnTmdb(item, overrides) {
  const type = item.category === 'Movies' ? 'movie' : 'tv';
  const forced = overrides[item.name];
  if (forced) return { type: forced.type || type, id: forced.id };
  const yearKey = type === 'movie' ? 'year' : 'first_air_date_year';
  const search = async (withYear) =>
    (await tmdb(`/search/${type}`, {
      query: item.name,
      include_adult: 'false',
      ...(withYear && item.year ? { [yearKey]: String(item.year) } : {}),
    })).results || [];
  let results = await search(true);
  if (!results.length && item.year) results = await search(false);
  if (!results.length) return null;
  const want = item.name.toLowerCase();
  const exact = results.find((r) => (r.title || r.name || '').toLowerCase() === want);
  return { type, id: (exact || results[0]).id };
}

async function enrich(item, overrides) {
  const hit = await findOnTmdb(item, overrides);
  if (!hit) {
    console.warn(`No TMDB match: ${item.name}`);
    return null;
  }
  const d = await tmdb(`/${hit.type}/${hit.id}`, {
    append_to_response: hit.type === 'tv' ? 'external_ids,images' : 'images',
    include_image_language: 'en,null',
  });
  const imdb = hit.type === 'tv' ? d.external_ids?.imdb_id : d.imdb_id;
  const logo = (d.images?.logos || [])[0]?.file_path || null;
  const seasons = hit.type === 'tv'
    ? (d.seasons || [])
        .filter((s) => s.season_number > 0)
        .map((s) => ({
          number: s.season_number,
          episodes: s.episode_count,
          year: s.air_date ? Number(s.air_date.slice(0, 4)) : null,
        }))
    : [];
  return {
    id: hit.id,
    type: hit.type,
    poster: d.poster_path || null,
    backdrop: d.backdrop_path || null,
    logo,
    imdb: imdb || null,
    numberOfSeasons: hit.type === 'tv' ? d.number_of_seasons ?? null : null,
    seasonList: seasons,
  };
}

async function main() {
  let overrides = {};
  try {
    overrides = JSON.parse(await readFile('overrides.json', 'utf8'));
  } catch {}

  const items = (await notionPages()).map(toItem).filter((i) => i.name);
  console.log(`Notion: ${items.length} titles`);

  if (TMDB_KEY) {
    for (let i = 0; i < items.length; i += 5) {
      await Promise.all(
        items.slice(i, i + 5).map(async (item) => {
          try {
            item.tmdb = await enrich(item, overrides);
          } catch (e) {
            console.warn(`TMDB failed for ${item.name}: ${e.message}`);
            item.tmdb = null;
          }
        }),
      );
    }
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
