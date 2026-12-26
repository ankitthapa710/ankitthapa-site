// Serves the website, and lets it read the published Google Doc at /api/notes.
const DOC = "https://docs.google.com/document/d/e/2PACX-1vTcbQvLZz63wP6-MHmzKjQHSTHXt44__15QyHSMbkf_AO2MwtsRhiooR6gyk7N3khO6XdEhfbezC9bY/pub?embedded=true";

export default {
  async fetch(request, env) {
    if (new URL(request.url).pathname !== "/api/notes") return env.ASSETS.fetch(request);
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
};
