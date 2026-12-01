// Returns the latest J2 stats and the latest note / radio posts as JSON.
// The homepage calls /api/latest on load and swaps in these values,
// so the site stays current without anyone editing the HTML.
// Results are cached on Netlify's CDN for 30 minutes.

const NOTE_USER = "ken_tshizanga";
const JLEAGUE_PLAYER_URL = "https://www.jleague.jp/player/1633289/";
const UA = "Mozilla/5.0 (compatible; kentshizanga-homepage/1.0)";

// Radio = title starts with "42Radio" or contains "ラジオ".
// Titles containing "Podcast" also count as radio, for posts published from 2026-10-30 16:45 JST on
// (older Podcast-titled posts stay in the note list, as the owner asked).
const PODCAST_AS_RADIO_FROM = Date.parse("2026-10-30T16:45:00+09:00");
const isRadio = (p) =>
  /^42Radio|ラジオ/.test(p.title) ||
  (/podcast/i.test(p.title) && Date.parse(p.publishAt || 0) >= PODCAST_AS_RADIO_FROM);
const cleanRadioTitle = (title) => title.replace(/^42Radio\s*/, "").trim();

async function fetchNote() {
  const posts = [];
  for (let page = 1; page <= 4; page++) {
    const res = await fetch(
      `https://note.com/api/v2/creators/${NOTE_USER}/contents?kind=note&page=${page}`,
      { headers: { "user-agent": UA, accept: "application/json" } }
    );
    if (!res.ok) throw new Error(`note ${res.status}`);
    const json = await res.json();
    for (const c of json?.data?.contents ?? []) {
      if (c?.name && c?.noteUrl) posts.push({ title: c.name.replace(/\s+/g, " ").trim(), url: c.noteUrl, publishAt: c.publishAt });
    }
    const radio = posts.filter((p) => isRadio(p));
    const note = posts.filter((p) => !isRadio(p));
    if ((radio.length >= 3 && note.length >= 3) || json?.data?.isLastPage) break;
  }
  return {
    radio: posts.filter((p) => isRadio(p)).slice(0, 3).map((p) => ({ title: cleanRadioTitle(p.title), url: p.url })),
    note: posts.filter((p) => !isRadio(p)).slice(0, 3).map((p) => ({ title: p.title, url: p.url })),
  };
}

// League season that is running now. From 2026/27 the J.League runs autumn→spring,
// so a season starts in summer (July 1 is used as the cut-off).
function seasonStart(now = new Date()) {
  const jst = new Date(now.getTime() + 9 * 3600e3);
  const y = jst.getUTCMonth() >= 6 ? jst.getUTCFullYear() : jst.getUTCFullYear() - 1;
  return Date.UTC(y, 6, 1);
}

const PLAYER_ID = "1633289";
const CLUB_PAGES = ["https://www.jleague.jp/club/miyazaki/day/", "https://www.jleague.jp/club/miyazaki/"];

async function getText(url) {
  const res = await fetch(url, { headers: { "user-agent": UA, accept: "text/html" } });
  if (!res.ok) throw new Error(`jleague ${res.status}`);
  return (await res.text()).replace(/\\"/g, '"');
}

// Pull a JSON array that starts at `"key":[` out of a page.
function jsonArrays(html, key) {
  const out = [];
  let i = -1;
  while ((i = html.indexOf(`"${key}":[`, i + 1)) >= 0) {
    const s = i + key.length + 3;
    let depth = 0, j = s;
    for (; j < html.length; j++) {
      if (html[j] === "[") depth++;
      else if (html[j] === "]" && --depth === 0) break;
    }
    try { out.push(JSON.parse(html.slice(s, j + 1))); } catch { /* skip */ }
  }
  return out;
}

const todayJst = () => {
  const d = new Date(Date.now() + 9 * 3600e3);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
};

// Goals by this player on one match page's official scorer list (0 if none / not played yet).
async function goalsOnMatchPage(path) {
  const html = await getText("https://www.jleague.jp" + path);
  let best = 0;
  for (const list of jsonArrays(html, "playerScoreList")) {
    const n = list.filter((g) => String(g?.href || "").includes(PLAYER_ID) && !g?.ownGoal).length;
    if (n > best) best = n;
  }
  return best;
}

async function fetchStats() {
  const html = await getText(JLEAGUE_PLAYER_URL);
  const m = html.match(
    /"playerInfo":\{"numberOfAppearances":"?(\d+)"?,"goals":"?(\d+)"?,"assists":"?(\d+)"?/
  );
  if (!m) throw new Error("jleague stats not found");
  // 1) The summary on the player page (the J.League refreshes it only every few days).
  const stats = { matches: Number(m[1]), goals: Number(m[2]), assists: Number(m[3]) };

  // 2) The match-by-match history on the same page, updated soon after each game.
  const seen = new Set();
  let matches = 0, goals = 0;
  try {
    const history = jsonArrays(html, "playerHistory")[0] || [];
    const from = seasonStart();
    for (const h of history) {
      const id = String(h.id || "").match(/history-(\d{10})/);
      if (id) seen.add(id[1]);
      const d = String(h.date || "").match(/^(\d{2})\/(\d{1,2})\/(\d{1,2})$/);
      if (!d || !/明治安田/.test(h.competition || "") || !h.appearance) continue;
      if (Date.UTC(2000 + Number(d[1]), Number(d[2]) - 1, Number(d[3])) < from) continue;
      matches++;
      goals += Number(h.goals) || 0;
    }
  } catch { /* keep going */ }

  // 3) The official scorer list of the club's latest match that is not in the history yet
  //    (on match day the history can lag; the match page lists scorers live).
  try {
    const paths = new Set();
    for (const url of CLUB_PAGES) {
      const page = await getText(url).catch(() => "");
      for (const p of page.match(/\/match\/j[123]\/\d{4}\/\d{6}/g) || []) paths.add(p);
      if (paths.size) break;
    }
    const today = todayJst();
    for (const p of paths) {
      const [, year, md] = p.match(/(\d{4})\/(\d{6})$/);
      const key = year + md; // same form as the history ids, e.g. 2026112912
      if (seen.has(key)) continue;
      const when = Date.UTC(Number(year), Number(md.slice(0, 2)) - 1, Number(md.slice(2, 4)));
      if (when > today || when < seasonStart()) continue;
      const g = await goalsOnMatchPage(p + "/");
      if (g > 0) { goals += g; matches++; } // scored, so he played
    }
  } catch { /* keep going */ }

  if (matches > stats.matches) stats.matches = matches;
  if (goals > stats.goals) stats.goals = goals;
  return stats;
}

const PODCAST_ID = "1887278282";

async function fetchPodcast() {
  const res = await fetch(
    `https://itunes.apple.com/lookup?id=${PODCAST_ID}&entity=podcastEpisode&country=jp&limit=10`,
    { headers: { "user-agent": UA, accept: "application/json" } }
  );
  if (!res.ok) throw new Error(`podcast ${res.status}`);
  const json = await res.json();
  const episodes = (json?.results ?? [])
    .filter((r) => r.wrapperType === "podcastEpisode" && r.trackName && r.trackViewUrl)
    .sort((a, b) => String(b.releaseDate).localeCompare(String(a.releaseDate)))
    .slice(0, 3)
    .map((r) => ({ title: r.trackName.replace(/\s+/g, " ").trim(), url: r.trackViewUrl.split("&uo=")[0] }));
  if (!episodes.length) throw new Error("podcast episodes not found");
  return episodes;
}

export default async () => {
  const [noteResult, statsResult, podcastResult] = await Promise.allSettled([
    fetchNote(),
    fetchStats(),
    fetchPodcast(),
  ]);
  const body = { updatedAt: new Date().toISOString() };
  if (noteResult.status === "fulfilled") Object.assign(body, noteResult.value);
  else body.noteError = String(noteResult.reason);
  if (statsResult.status === "fulfilled") body.stats = statsResult.value;
  else body.statsError = String(statsResult.reason);
  if (podcastResult.status === "fulfilled") body.podcast = podcastResult.value;
  else body.podcastError = String(podcastResult.reason);

  const ok = [noteResult, statsResult, podcastResult].every((r) => r.status === "fulfilled");
  return new Response(JSON.stringify(body), {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "public, max-age=0, must-revalidate",
      // Cache on Netlify's CDN: 30 min when everything worked, 5 min otherwise.
      "netlify-cdn-cache-control": ok
        ? "public, s-maxage=1800, stale-while-revalidate=86400"
        : "public, s-maxage=300",
    },
  });
};

export const config = { path: "/api/latest" };
