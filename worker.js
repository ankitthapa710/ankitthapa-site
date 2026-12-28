// Serves the website, and brings the published Google Doc to it:
//   /api/notes  -> the text of the Doc
//   /api/img    -> a picture from the Doc
//   /api/lines  -> the lines of the Doc "One Line a Day", for the black hole
// It also keeps the book and game suggestions from visitors:
//   /api/suggest  -> visitors send a book or a game, and the site shows the ones you approved
//   /api/gamecover -> finds the official cover of a suggested game on Steam
//   /suggestions  -> your private page to approve or delete them (needs ADMIN_PASSWORD)
import { DurableObject } from "cloudflare:workers";
const DOC = "https://docs.google.com/document/d/e/2PACX-1vTcbQvLZz63wP6-MHmzKjQHSTHXt44__15QyHSMbkf_AO2MwtsRhiooR6gyk7N3khO6XdEhfbezC9bY/pub?embedded=true";

async function notes() {
  const r = await fetch(DOC, { cf: { cacheTtl: 120, cacheEverything: true } });
  if (!r.ok) return new Response("Could not read the Google Doc", { status: 502 });
  return new Response(await r.text(), {
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "public, max-age=60",
      "x-content-type-options": "nosniff"
    }
  });
}

async function picture(src) {
  let u;
  try { u = new URL(src); } catch (e) { return new Response("Bad picture address", { status: 400 }); }
  // only pictures that live in Google Docs, nothing else
  const ok = u.protocol === "https:" && (
    (u.hostname === "docs.google.com" && u.pathname.startsWith("/docs-images-rt/")) ||
    /^lh\d+(-[a-z]+)?\.googleusercontent\.com$/.test(u.hostname));
  if (!ok) return new Response("Not allowed", { status: 403 });
  const r = await fetch(u.href, { cf: { cacheTtl: 86400, cacheEverything: true } });
  const type = r.headers.get("content-type") || "";
  if (!r.ok || !/^image\/(png|jpeg|gif|webp)/.test(type)) return new Response("Could not load the picture", { status: 502 });
  return new Response(r.body, {
    headers: { "content-type": type, "cache-control": "public, max-age=86400", "x-content-type-options": "nosniff" }
  });
}

const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" }
});
const clean = (v, max) => String(v == null ? "" : v).replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);

// the numbered lines of the second Doc, as a plain list
const LINES = "https://docs.google.com/document/d/e/2PACX-1vR0GdRst0BNP-gIpgBD05H_qT7NJ7CX2VEBGTkktDJgeTrANGkosvRB0wE4iQ1mrVgmt481xix6DDfj/pub?embedded=true";
async function oneLines() {
  const r = await fetch(LINES, { cf: { cacheTtl: 120, cacheEverything: true } });
  if (!r.ok) return json({ error: "Could not read the Google Doc" }, 502);
  const names = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", rsquo: "’", lsquo: "‘", ldquo: "“", rdquo: "”", ndash: "–", mdash: "—", hellip: "…" };
  const text = h => h.replace(/<[^>]*>/g, "").replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e) => {
    if (e[0] !== "#") return names[e.toLowerCase()] || m;
    const n = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : +e.slice(1);
    return n > 31 && n < 0x110000 ? String.fromCodePoint(n) : " ";
  }).replace(/\s+/g, " ").trim();
  const list = [...(await r.text()).replace(/<(script|style)[\s\S]*?<\/\1>/g, "").matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/g)].map(m => text(m[1].replace(/<br[^>]*>/g, " "))).filter(Boolean);
  if (!list.length) return json({ error: "No lines found" }, 502);
  return new Response(JSON.stringify(list), { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=60", "x-content-type-options": "nosniff" } });
}

/* the little box that stores suggestions */
export class SuggestBox extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.seen = new Map();   // visitor -> how many today (kept in memory only, never saved)
    this.sql.exec("CREATE TABLE IF NOT EXISTS books (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, author TEXT, name TEXT, at INTEGER, ok INTEGER DEFAULT 0)");
    // older versions only knew books, so add the column that says "book" or "game"
    if (!this.sql.exec("SELECT name FROM pragma_table_info('books') WHERE name = 'kind'").toArray().length)
      this.sql.exec("ALTER TABLE books ADD COLUMN kind TEXT DEFAULT 'book'");
  }
  allow(key, max) {
    const k = new Date().toISOString().slice(0, 10) + key;
    if (this.seen.size > 5000) this.seen.clear();
    const n = (this.seen.get(k) || 0) + 1; this.seen.set(k, n);
    return n <= max;
  }
  blocked(key, max) { return (this.seen.get(new Date().toISOString().slice(0, 10) + key) || 0) >= max; }
  add(who, b) {
    if (!this.allow("s" + who, 5)) return "limit";
    if (this.sql.exec("SELECT COUNT(*) AS n FROM books WHERE ok = 0").one().n >= 300) return "limit";
    const same = this.sql.exec("SELECT id FROM books WHERE lower(title) = lower(?) AND kind = ? LIMIT 1", b.title, b.kind).toArray();
    if (same.length) return "ok";
    this.sql.exec("INSERT INTO books (title, author, name, at, kind) VALUES (?, ?, ?, ?, ?)", b.title, b.author, b.by, Date.now(), b.kind);
    return this.allow("mail", 40) ? "new" : "ok";   // at most 40 emails a day
  }
  approved(kind) { return this.sql.exec("SELECT title, author, kind FROM books WHERE ok = 1 AND kind = ? ORDER BY id DESC LIMIT 60", kind).toArray(); }
  all() { return this.sql.exec("SELECT id, title, author, name AS by, at, ok, kind FROM books ORDER BY ok, id DESC").toArray(); }
  change(id, what) {
    if (what === "approve") this.sql.exec("UPDATE books SET ok = 1 WHERE id = ?", id);
    else if (what === "hide") this.sql.exec("UPDATE books SET ok = 0 WHERE id = ?", id);
    else if (what === "delete") this.sql.exec("DELETE FROM books WHERE id = ?", id);
  }
}

/* email you when a new suggestion arrives */
async function tellMe(env, b, url) {
  if (!env.EMAIL) return;
  try {
    await env.EMAIL.send({
      to: "ankitthapa10.at@gmail.com",
      from: { email: "books@ankitthapa.com", name: "Your website" },
      subject: "New " + b.kind + " suggestion: " + b.title,
      text: "Someone suggested a " + b.kind + " on your website.\n\n" + (b.kind === "game" ? "Game: " + b.title : "Book: " + b.title + "\nAuthor: " + (b.author || "not given")) + "\nFrom: " + (b.by || "no name") + "\n\nApprove or delete it: " + url.origin + "/suggestions"
    });
  } catch (e) { console.log("email not sent:", e && (e.code || e.message)); }   // the suggestion is saved either way
}

const box = env => env.BOX.get(env.BOX.idFromName("main"));
const visitor = request => request.headers.get("cf-connecting-ip") || "local";
const sameSite = (request, url) => request.headers.get("origin") === url.origin;

async function suggest(request, env, url, ctx) {
  if (request.method === "GET") return json(await box(env).approved(url.searchParams.get("kind") === "game" ? "game" : "book"));
  if (request.method !== "POST" || !sameSite(request, url)) return json({ error: "not allowed" }, 403);
  const raw = await request.text();
  if (raw.length > 2000) return json({ error: "too long" }, 413);
  let b; try { b = JSON.parse(raw); } catch (e) { return json({ error: "bad request" }, 400); }
  if (!b || typeof b !== "object") return json({ error: "bad request" }, 400);
  if (b.website) return json({ ok: true });              // filled only by spam bots
  const book = { title: clean(b.title, 120), author: clean(b.author, 80), by: clean(b.by, 40), kind: b.kind === "game" ? "game" : "book" };
  if (!book.title) return json({ error: "title needed" }, 400);
  const done = await box(env).add(visitor(request), book);
  if (done === "new") ctx.waitUntil(tellMe(env, book, url));
  return done === "limit" ? json({ error: "limit" }, 429) : json({ ok: true });
}

/* the official cover of a game, looked up on Steam. Only a game with the very same name counts */
async function gameCover(title) {
  const none = json({}), plain = t => String(t).toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  title = clean(title, 120); if (!plain(title)) return none;
  try {
    const r = await fetch("https://store.steampowered.com/api/storesearch/?l=english&cc=US&term=" + encodeURIComponent(title), { cf: { cacheTtl: 86400, cacheEverything: true } });
    if (!r.ok) return none;
    const hit = ((await r.json()).items || []).find(g => plain(g.name) === plain(title));
    if (!hit) return none;
    const res = json({ url: "https://cdn.cloudflare.steamstatic.com/steam/apps/" + Number(hit.id) + "/library_600x900.jpg" });
    res.headers.set("cache-control", "public, max-age=86400");
    return res;
  } catch (e) { return none; }
}

async function signedIn(request, env) {
  const m = /^Basic (.+)$/.exec(request.headers.get("authorization") || "");
  if (!m || await box(env).blocked("wrong" + visitor(request), 20)) return false;   // 20 wrong tries a day, then locked
  let given = ""; try { given = new TextDecoder().decode(Uint8Array.from(atob(m[1]), c => c.charCodeAt(0))); } catch (e) { return false; }
  const h = async t => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t)));
  const a = await h(given.slice(given.indexOf(":") + 1)), b = await h(env.ADMIN_PASSWORD);
  let diff = 0; for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  if (diff === 0) return true;
  await box(env).allow("wrong" + visitor(request), 0);
  return false;
}

async function admin(request, env, url) {
  const page = (t, status, extra) => new Response(t, { status, headers: Object.assign({ "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" }, extra) });
  if (!env.ADMIN_PASSWORD) return page("Almost ready. In Cloudflare, open ankitthapa > Settings > Variables and secrets, and add a Secret named ADMIN_PASSWORD.", 503);
  if (!(await signedIn(request, env))) return page("Password needed", 401, { "www-authenticate": 'Basic realm="Suggestions", charset="UTF-8"' });
  if (request.method === "POST") {
    if (!sameSite(request, url)) return json({ error: "not allowed" }, 403);
    const b = await request.json().catch(() => ({}));
    await box(env).change(Number(b.id) || 0, String(b.what));
    return json(await box(env).all());
  }
  const data = JSON.stringify(await box(env).all()).replace(/</g, "\\u003c");
  return new Response(ADMIN_PAGE.replace("__DATA__", () => data), {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-frame-options": "DENY", "x-robots-tag": "noindex", "referrer-policy": "same-origin" }
  });
}

const ADMIN_PAGE = `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Suggestions</title><style>
body{background:#070913;color:#e9e8f2;font:16px/1.6 system-ui,sans-serif;max-width:720px;margin:0 auto;padding:48px 20px}h1{font-size:22px;margin:0 0 4px}h2{font-size:15px;color:#9b99b0;font-weight:500;margin:32px 0 6px}
.muted{color:#9b99b0;font-size:14px;margin:0}.row{display:flex;gap:10px;align-items:center;border-top:1px solid rgba(255,255,255,.12);padding:12px 0;flex-wrap:wrap}.row div{flex:1 1 260px;min-width:0;overflow-wrap:anywhere}
button{font:inherit;font-size:14px;color:inherit;background:rgba(255,255,255,.08);border:1px solid rgba(255,255,255,.25);border-radius:99px;padding:6px 16px;cursor:pointer}button:hover{background:rgba(255,255,255,.18)}</style></head><body>
<h1>Suggestions</h1><p class="muted">Only approved books and games show on your site.</p><div id="out"></div><script>
let rows = __DATA__;
const el = (t, x, c) => { const e = document.createElement(t); if (x) e.textContent = x; if (c) e.className = c; return e; };
async function act(id, what) { const r = await fetch("/suggestions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id, what }) }); if (r.ok) { rows = await r.json(); draw(); } else alert("That did not work. Please reload the page."); }
function part(name, list, on) {
  const s = el("section"); s.append(el("h2", name + " (" + list.length + ")"));
  if (!list.length) s.append(el("p", "Nothing here yet.", "muted"));
  list.forEach(b => {
    const r = el("div", "", "row"), i = el("div"); i.append(el("strong", b.title), el("p", [b.kind === "game" ? "Game" : "Book", b.author, b.by && "from " + b.by, new Date(b.at).toLocaleDateString()].filter(Boolean).join(" \u00b7 "), "muted"));
    const a = el("button", on ? "Hide" : "Approve"), d = el("button", "Delete"); a.onclick = () => act(b.id, on ? "hide" : "approve"); d.onclick = () => { if (confirm("Delete " + b.title + "?")) act(b.id, "delete"); };
    r.append(i, a, d); s.append(r);
  }); return s;
}
function draw() { document.getElementById("out").replaceChildren(part("Waiting for you", rows.filter(b => !b.ok), false), part("On your site", rows.filter(b => b.ok), true)); }
draw();
</script></body></html>`;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/api/notes") return notes();
    if (url.pathname === "/api/lines") return oneLines();
    if (url.pathname === "/api/img") return picture(url.searchParams.get("src"));
    if (url.pathname === "/api/suggest") return suggest(request, env, url, ctx);
    if (url.pathname === "/api/gamecover") return gameCover(url.searchParams.get("t"));
    if (url.pathname === "/suggestions") return admin(request, env, url);
    return env.ASSETS.fetch(request);
  }
};
