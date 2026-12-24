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

// Unauthenticated IG web GraphQL (anonymous CSRF only, no login).
// Covers licensed-music reels whose embed page hides the video.
async function fromIgGraphQL(code, isReel) {
  const desktopUA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
  const home = await timeoutFetch("https://www.instagram.com/", {
    redirect: "manual",
    headers: { "User-Agent": desktopUA },
  }, 6000);
  const csrf =
    home.headers.get("set-cookie")?.match(/csrftoken=([^;,\s]+)/)?.[1] ||
    crypto.randomUUID().replaceAll("-", "");
  try { await home.body?.cancel(); } catch {}
  const body = new URLSearchParams({
    variables: JSON.stringify({
      shortcode: code,
      fetch_tagged_user_count: null,
      hoisted_comment_id: null,
      hoisted_reply_id: null,
      __relay_internal__pv__PolarisAIGMMediaWebLabelEnabledrelayprovider: false,
    }),
    doc_id: "27128499623469141",
    lsd: "AVqbxe3J_YA",
    fb_api_req_friendly_name: "PolarisPostRootQuery",
    av: "0", __d: "www", __user: "0", __a: "1", __req: "3",
    __hs: "20000.HYP:instagram_web_pkg.2.1..0.0", dpr: "1", __ccg: "UNKNOWN",
    __comet_req: "7", jazoest: "2957", __spin_r: "1000000000", __spin_b: "trunk",
    fb_api_caller_class: "RelayModern", server_timestamps: "true",
  });
  const r = await timeoutFetch("https://www.instagram.com/graphql/query", {
    method: "POST",
    redirect: "manual",
    headers: {
      "User-Agent": desktopUA,
      "Content-Type": "application/x-www-form-urlencoded",
      "x-ig-app-id": "936619743392459",
      "x-fb-lsd": "AVqbxe3J_YA",
      "x-fb-friendly-name": "PolarisPostRootQuery",
      "x-requested-with": "XMLHttpRequest",
      Accept: "*/*",
      "Accept-Language": "en-US,en;q=0.9",
      "x-asbd-id": "129477",
      "x-csrftoken": csrf,
      Cookie: `csrftoken=${csrf}; ig_did=${crypto.randomUUID()}; mid=${crypto.randomUUID().replaceAll("-", "")}`,
      Origin: "https://www.instagram.com",
      Referer: "https://www.instagram.com/",
    },
    body: body.toString(),
  }, 10000);
  if (!r.ok) return null;
  const d = await r.json().catch(() => null);
  const root =
    d?.data?.xdt_api__v1__media__shortcode__web_info?.items?.[0] ||
    d?.data?.xdt_shortcode_media;
  if (!root) return null;
  const best = (variants) => {
    if (!Array.isArray(variants)) return null;
    const valid = variants.filter((v) => v?.url);
    valid.sort((a, b) =>
      ((b.width || b.config_width || 0) * (b.height || b.config_height || 0)) -
      ((a.width || a.config_width || 0) * (a.height || a.config_height || 0)));
    return valid[0]?.url || null;
  };
  const nodes = Array.isArray(root.carousel_media) ? root.carousel_media : [root];
  const media = [];
  for (const item of nodes) {
    const isVideo = item?.media_type === 2 || item?.is_video === true;
    const url = isVideo
      ? best(item.video_versions) || item.video_url
      : best(item.image_versions2?.candidates) || item.display_url;
    if (!url) return null;
    media.push({ url, type: isVideo ? "video" : "photo" });
  }
  if (!media.length) return null;
  if (isReel) {
    const vids = media.filter((m) => m.type === "video");
    return vids.length ? vids : null;
  }
  return media;
}

// FastDL (snapsave network) fallback: resolves licensed-music reels.
let fastdlCache = { exp: "", token: "", at: 0 };
async function fromFastDL(postUrl, isReel) {
  const desktopUA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
  if (!fastdlCache.token || Date.now() - fastdlCache.at > 10 * 60 * 1000) {
    const page = await timeoutFetch("https://fastdl.to/en", {
      headers: { "User-Agent": desktopUA },
    }, 8000);
    const html = await page.text();
    const exp = html.match(/k_exp\s*=\s*["']([^"']+)["']/)?.[1];
    const token = html.match(/k_token\s*=\s*["']([^"']+)["']/)?.[1];
    if (exp && token) fastdlCache = { exp, token, at: Date.now() };
  }
  const payload = new URLSearchParams({
    q: postUrl, vt: "reel", t: "media", lang: "en", v: "v2",
    ...(fastdlCache.token ? { k_exp: fastdlCache.exp, k_token: fastdlCache.token } : {}),
  });
  const r = await timeoutFetch("https://fastdl.to/api/ajaxSearch", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
      "User-Agent": desktopUA,
      "X-Requested-With": "XMLHttpRequest",
      Origin: "https://fastdl.to",
      Referer: "https://fastdl.to/en",
    },
    body: payload.toString(),
  }, 14000);
  if (!r.ok) return null;
  const text = await r.text();
  let html = text;
  try {
    const d = JSON.parse(text);
    html = d?.data || "";
  } catch {}
  if (!html) return null;
  const media = [];
  const seen = new Set();
  for (const m of html.matchAll(/href=["']([^"']+)["']/g)) {
    const href = m[1].replace(/&amp;/g, "&");
    if (!/(snapcdn|rapidcdn|cdninstagram|fbcdn)/.test(href)) continue;
    if (seen.has(href)) continue;
    seen.add(href);
    let type = /\.mp4(\?|$)/i.test(href) ? "video" : "photo";
    let url = href;
    const jwt = href.match(/token=([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/);
    if (jwt) {
      try {
        const decoded = Buffer.from(jwt[1].split(".")[1], "base64url").toString("utf-8");
        if (/\.(mp4|mov|webm)/i.test(decoded)) type = "video";
        else if (/\.(jpe?g|png|webp)/i.test(decoded)) type = "photo";
        // Unwrap the snapcdn proxy: its token payload carries the direct
        // IG CDN URL. The proxy itself returns blank/error pages to
        // iOS Shortcuts, so never hand it to the phone.
        const payload = JSON.parse(decoded);
        if (payload?.url && /^https:\/\//.test(payload.url)) url = payload.url;
      } catch {}
    }
    media.push({ url, type });
  }
  if (!media.length) return null;
  if (isReel) {
    const vids = media.filter((m) => m.type === "video");
    return vids.length ? [vids[0]] : null;
  }
  return media;
}

// Verify each media URL really serves image/video bytes before returning
// it, so the phone never saves a blank or error page. IG only; X path
// is left exactly as it was.
async function verifyMedia(media) {
  if (!media?.length) return null;
  const checks = await Promise.all(media.map(async (m) => {
    try {
      const r = await timeoutFetch(m.url, {
        headers: { "User-Agent": UA, Range: "bytes=0-1023" },
      }, 8000);
      const ct = r.headers.get("content-type") || "";
      try { await r.body?.cancel(); } catch {}
      if (!r.ok && r.status !== 206) return false;
      return m.type === "video" ? ct.startsWith("video/") : ct.startsWith("image/");
    } catch {
      return false;
    }
  }));
  return checks.every(Boolean) ? media : null;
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
    const verified = (p, name) => p.then(verifyMedia).then((m) => {
      if (m && !source) source = name;
      return m;
    });
    // Highest quality first: official embed/GraphQL renditions are the
    // best IG serves (up to 1080x1920). Only fall through to FastDL /
    // Cobalt when the official sources have no usable media (e.g.
    // licensed-music reels). Cobalt is already asked for max quality.
    media = await raceValid([
      verified(fromIgEmbed(code, isReel), "ig-embed"),
      verified(fromIgGraphQL(code, isReel), "ig-graphql"),
    ]);
    if (!media) {
      media = await raceValid([
        verified(fromFastDL(canonical, isReel), "fastdl"),
        verified(fromCobalt(COBALT[0], canonical, isReel), "cobalt"),
      ]);
    }
    if (!media) {
      media = await raceValid(COBALT.slice(1).map((i) => verified(fromCobalt(i, canonical, isReel), "cobalt-backup")));
    }
    if (media) {
      // IG photo CDN URLs are signed with many parameters that iOS
      // Shortcuts mangles ("Bad URL hash"). Serve photos through our
      // own simple proxy URL instead. Videos keep direct CDN links.
      media = media.map((m) => {
        if (m.type !== "photo") return m;
        const name = (m.url.split("/").pop() || "photo.jpg").split("?")[0];
        const u = Buffer.from(m.url, "utf-8").toString("base64url");
        return {
          ...m,
          url: `https://bear-life-fawn.vercel.app/api/file?k=${KEY}&u=${u}&n=${encodeURIComponent(name)}`,
        };
      });
    }
  } else {
    return res.status(400).json({ error: "unsupported url" });
  }

  if (!media) {
    return res.status(502).json({ error: "all sources failed", ms: Date.now() - started });
  }
  return res.status(200).json({ media, source, ms: Date.now() - started });
}
