// bear-downloader: resolve IG/X post URL -> direct media list.
// Sources race in parallel; first VALID result wins.
// A reel/video post must return a video item, never just the cover photo.
const KEY = "e3eff150ef206a2c626794ecb9bb7012";
const UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
const COBALT = [
  "https://api.cobalt.liubquanti.click",
  "https://cobaltapi.kittycat.boo",
  "https://dog.kittycat.boo",
  "https://cobaltapi.squair.xyz",
  "https://rue-cobalt.xenon.zone",
  "https://cobaltapi.cjs.nz",
];

function timeoutFetch(url, opts = {}, ms = 9000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  return fetch(url, { ...opts, signal: ctl.signal }).finally(() => clearTimeout(t));
}

// First promise that resolves to a non-empty media array wins.
function raceValid(promises) {
  return new Promise((resolve) => {
    let pending = promises.length;
    if (!pending) return resolve(null);
    for (const p of promises) {
      Promise.resolve(p)
        .then((v) => {
          if (v && v.length) resolve(v);
          else if (--pending === 0) resolve(null);
        })
        .catch(() => {
          if (--pending === 0) resolve(null);
        });
    }
  });
}

async function fromFxTwitter(id) {
  const r = await timeoutFetch(`https://api.fxtwitter.com/status/${id}`, {
    headers: { "User-Agent": UA, Accept: "application/json" },
  }, 8000);
  if (!r.ok) return null;
  const d = await r.json();
  const all = d?.tweet?.media?.all || [];
  const media = all.filter((m) => m.url).map((m) => ({
    url: m.url,
    type: m.type === "photo" ? "photo" : "video",
  }));
  return media.length ? media : null;
}

function unescapeHtmlJson(html) {
  return html
    .replace(/\\+"/g, '"')
    .replace(/\\+\//g, "/")
    .replace(/\\u0026/g, "&");
}

function extractAll(html, key) {
  const out = [];
  const re = new RegExp(`"${key}":"(https:[^"]+)"`, "g");
  let m;
  while ((m = re.exec(html))) {
    const u = m[1].replace(/\\u0026/g, "&");
    if (!out.includes(u)) out.push(u);
  }
  return out;
}

async function fromIgEmbed(code, isReel) {
  const r = await timeoutFetch(`https://www.instagram.com/p/${code}/embed/captioned/`, {
    headers: { "User-Agent": UA, "Accept-Language": "en-US" },
  }, 8000);
  if (!r.ok) return null;
  const html = unescapeHtmlJson(await r.text());
  // Each media node carries is_video + display_url (+ video_url for videos).
  // The main node duplicates the first carousel child; dedupe by file name.
  const segments = html.split('"is_video":').slice(1);
  const seen = new Set();
  const media = [];
  for (const seg of segments) {
    const isVideo = seg.startsWith("true");
    const videoUrl = seg.match(/"video_url":"(https:[^"]+)"/)?.[1];
    const photoUrl = seg.match(/"display_url":"(https:[^"]+)"/)?.[1];
    if (isVideo && !videoUrl) return null; // incomplete -> Cobalt fallback
    const url = isVideo ? videoUrl : photoUrl;
    if (!url) continue;
    const name = url.split("/").pop().split("?")[0];
    if (seen.has(name)) continue;
    seen.add(name);
    media.push({ url, type: isVideo ? "video" : "photo" });
  }
  if (!media.length) return null; // single photo -> Cobalt fallback
  if (isReel) {
    const vids = media.filter((m) => m.type === "video");
    return vids.length ? vids : null; // reel: video only, never the cover
  }
  return media;
}

async function fromCobalt(instance, postUrl, isReel) {
  const r = await timeoutFetch(instance + "/", {
    method: "POST",
    headers: {
      "User-Agent": UA,
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      url: postUrl,
      downloadMode: "auto",
      videoQuality: "max",
      filenameStyle: "basic",
    }),
  }, 12000);
  const d = await r.json().catch(() => null);
  if (!d) return null;
  let media = [];
  if (Array.isArray(d.picker)) {
    media = d.picker
      .filter((i) => i.url)
      .map((i) => ({ url: i.url, type: i.type === "video" ? "video" : "photo" }));
  }
  if (d.url) {
    const isVideo = /\.mp4(\?|$)/.test(d.url) || /\.mp4$/.test(d.filename || "");
    media.push({ url: d.url, type: isVideo ? "video" : "photo" });
  }
  if (!media.length) return null;
  if (isReel) {
    const vids = media.filter((m) => m.type === "video");
    return vids.length ? vids : null; // cover-only result is invalid for a reel
  }
  // If a picker mixes a cover photo with the real video, drop the cover
  // when there is exactly one video and one photo.
  if (media.length === 2 && media.some((m) => m.type === "video") && media.some((m) => m.type === "photo")) {
    return media.filter((m) => m.type === "video");
  }
  return media;
}

module.exports = async function handler(req, res) {
  if (req.headers["x-bear-key"] !== KEY) {
    return res.status(401).json({ error: "unauthorized" });
  }
  let postUrl = (req.query.url || "").toString().trim();
  if (!postUrl && req.method === "POST") {
    postUrl = (req.body?.url || "").toString().trim();
  }
  postUrl = postUrl.replace(/\?.*$/, "").replace("twitter.com", "x.com");
  if (!postUrl) return res.status(400).json({ error: "missing url" });

  const started = Date.now();
  let media = null;
  let source = null;

  const xMatch = postUrl.match(/x\.com\/[^/]+\/status\/(\d+)/);
  const igMatch = postUrl.match(/instagram\.com\/(reel|reels|p|tv)\/([A-Za-z0-9_-]+)/);

  if (xMatch) {
    media = await raceValid([
      fromFxTwitter(xMatch[1]).then((m) => { if (m) source = "fxtwitter"; return m; }),
      fromCobalt(COBALT[0], postUrl, false).then((m) => { if (m && !source) source = "cobalt"; return m; }),
    ]);
    if (!media) {
      media = await raceValid(COBALT.slice(1).map((i) => fromCobalt(i, postUrl, false)));
      if (media) source = "cobalt-backup";
    }
  } else if (igMatch) {
    const isReel = igMatch[1] === "reel" || igMatch[1] === "reels" || igMatch[1] === "tv";
    const code = igMatch[2];
    const canonical = `https://www.instagram.com/${isReel ? "reel" : "p"}/${code}/`;
    media = await raceValid([
      fromIgEmbed(code, isReel).then((m) => { if (m) source = "ig-embed"; return m; }),
      fromCobalt(COBALT[0], canonical, isReel).then((m) => { if (m && !source) source = "cobalt"; return m; }),
    ]);
    if (!media) {
      media = await raceValid(COBALT.slice(1).map((i) => fromCobalt(i, canonical, isReel)));
      if (media) source = "cobalt-backup";
    }
  } else {
    return res.status(400).json({ error: "unsupported url" });
  }

  if (!media) {
    return res.status(502).json({ error: "all sources failed", ms: Date.now() - started });
  }
  return res.status(200).json({ media, source, ms: Date.now() - started });
}
