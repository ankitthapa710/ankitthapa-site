// Serves the website, and brings the published Google Doc to it:
//   /api/notes  -> the text of the Doc
//   /api/img    -> a picture from the Doc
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

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/notes") return notes();
    if (url.pathname === "/api/img") return picture(url.searchParams.get("src"));
    return env.ASSETS.fetch(request);
  }
};
