const http = require("http");
const fs = require("fs");
const path = require("path");

const PORT = process.env.PORT || 3000;
const CACHE_MS = 10 * 60 * 1000;

const OUTLETS = [
  { id: "bbc", name: "BBC News", domains: ["bbc.com", "bbc.co.uk"] },
  { id: "times", name: "The Times", domains: ["thetimes.co.uk"] },
  { id: "nyt", name: "New York Times", domains: ["nytimes.com"] },
  { id: "dailymail", name: "Daily Mail", domains: ["dailymail.co.uk"] },
  { id: "guardian", name: "The Guardian", domains: ["theguardian.com"] },
  { id: "telegraph", name: "The Telegraph", domains: ["telegraph.co.uk"] },
  { id: "independent", name: "The Independent", domains: ["independent.co.uk"] },
  { id: "cnn", name: "CNN", domains: ["cnn.com"] },
  { id: "reuters", name: "Reuters", domains: ["reuters.com"] },
  { id: "ap", name: "Associated Press", domains: ["apnews.com"] },
  { id: "aljazeera", name: "Al Jazeera", domains: ["aljazeera.com"] },
  { id: "fox", name: "Fox News", domains: ["foxnews.com"] },
  { id: "wapo", name: "Washington Post", domains: ["washingtonpost.com"] },
  { id: "npr", name: "NPR", domains: ["npr.org"] },
  { id: "toi", name: "Times of India", domains: ["timesofindia.indiatimes.com"] },
  { id: "hindu", name: "The Hindu", domains: ["thehindu.com"] },
];

const cache = new Map();

function decode(s) {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&amp;/g, "&");
}

function parseRss(xml) {
  const items = [];
  const re = /<item>([\s\S]*?)<\/item>/g;
  let m;
  while ((m = re.exec(xml))) {
    const get = (tag) => {
      const x = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`).exec(m[1]);
      return x ? decode(x[1]).trim() : "";
    };
    items.push({
      title: get("title").replace(/\s+-\s+[^-]+$/, ""),
      link: get("link"),
      published: get("pubDate"),
    });
  }
  return items;
}

async function fetchOutlet(outlet, q) {
  const key = outlet.id + "|" + q;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.time < CACHE_MS) return hit.items;

  const sites = outlet.domains.map((d) => `site:${d}`).join(" OR ");
  const query = `${q} (${sites}) when:${q ? "7d" : "1d"}`.trim();
  const url =
    "https://news.google.com/rss/search?q=" +
    encodeURIComponent(query) +
    "&hl=en-GB&gl=GB&ceid=GB:en";

  const res = await fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0 (news-compare)" },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error("HTTP " + res.status);
  const items = parseRss(await res.text()).slice(0, 15);
  cache.set(key, { time: Date.now(), items });
  return items;
}

const STOP = new Set(
  "the and for with from after over into about amid says say said new more than not but will would could may how why what who when where their his her has have had out off its this that these those are was were been".split(" ")
);

function tokens(title) {
  return new Set(
    title
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length > 2 && !STOP.has(w))
      .map((w) => w.replace(/(ing|ed|es|s)$/, ""))
  );
}

function similar(a, b) {
  let shared = 0;
  for (const w of a) if (b.has(w)) shared++;
  return shared >= 3 || (shared >= 2 && shared / Math.min(a.size, b.size) >= 0.6);
}

function clusterStories(results) {
  const all = [];
  results.forEach((r) =>
    r.items.forEach((it) =>
      all.push({ outletId: r.id, outlet: r.name, title: it.title, link: it.link, published: it.published, tok: tokens(it.title) })
    )
  );
  const parent = all.map((_, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  for (let i = 0; i < all.length; i++) {
    for (let j = i + 1; j < all.length; j++) {
      if (all[i].outletId !== all[j].outletId && similar(all[i].tok, all[j].tok)) {
        parent[find(i)] = find(j);
      }
    }
  }
  const groups = new Map();
  all.forEach((a, i) => {
    const r = find(i);
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r).push(a);
  });
  return [...groups.values()]
    .map((articles) => {
      articles.sort((x, y) => new Date(y.published) - new Date(x.published));
      const outlets = new Set(articles.map((a) => a.outletId)).size;
      return {
        title: articles[0].title,
        outlets,
        articles: articles.map(({ outlet, title, link, published }) => ({ outlet, title, link, published })),
      };
    })
    .filter((s) => s.outlets >= 2)
    .sort((a, b) => b.outlets - a.outlets || new Date(b.articles[0].published) - new Date(a.articles[0].published));
}

function sendJson(res, data) {
  res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

http
  .createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");

    if (url.pathname === "/api/outlets") {
      return sendJson(res, OUTLETS.map(({ id, name }) => ({ id, name })));
    }

    if (url.pathname === "/api/search") {
      const q = (url.searchParams.get("q") || "").trim().slice(0, 200);
      const ids = (url.searchParams.get("outlets") || "").split(",").filter(Boolean);
      const chosen = OUTLETS.filter((o) => ids.includes(o.id));
      const results = await Promise.all(
        chosen.map(async (o) => {
          try {
            return { id: o.id, name: o.name, items: await fetchOutlet(o, q) };
          } catch (e) {
            return { id: o.id, name: o.name, items: [], error: true };
          }
        })
      );
      return sendJson(res, { outlets: results, stories: clusterStories(results) });
    }

    fs.readFile(path.join(__dirname, "index.html"), (err, html) => {
      if (err) {
        res.writeHead(500);
        return res.end("index.html not found");
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
    });
  })
  .listen(PORT, () => console.log(`News compare running on http://localhost:${PORT}`));
