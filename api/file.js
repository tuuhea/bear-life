// Photo proxy for the IG/X downloader shortcut.
// IG CDN photo URLs are signed with many query parameters; iOS Shortcuts
// mangles them and IG replies "Bad URL hash". The phone instead fetches
// this simple URL and we stream the photo from IG's CDN server-side.
const KEY = "e3eff150ef206a2c626794ecb9bb7012";
const UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

module.exports = async function handler(req, res) {
  if (req.query.k !== KEY) {
    return res.status(401).json({ error: "unauthorized" });
  }
  let target;
  try {
    target = Buffer.from((req.query.u || "").toString(), "base64url").toString("utf-8");
    const u = new URL(target);
    const hostOk = ["cdninstagram.com", "fbcdn.net"].some(
      (h) => u.hostname === h || u.hostname.endsWith("." + h)
    );
    if (u.protocol !== "https:" || !hostOk) throw new Error("bad host");
  } catch {
    return res.status(400).json({ error: "bad url" });
  }
  const name = ((req.query.n || "photo.jpg").toString()).replace(/[^\w.\-]/g, "_");
  try {
    const upstream = await fetch(target, {
      headers: { "User-Agent": UA },
      signal: AbortSignal.timeout(20000),
    });
    const ct = upstream.headers.get("content-type") || "";
    if (!upstream.ok || !ct.startsWith("image/")) {
      return res.status(502).json({ error: "upstream failed" });
    }
    const buf = Buffer.from(await upstream.arrayBuffer());
    res.setHeader("Content-Type", ct);
    res.setHeader("Content-Length", buf.length);
    res.setHeader("Content-Disposition", `inline; filename="${name}"`);
    res.setHeader("Cache-Control", "no-store");
    return res.status(200).send(buf);
  } catch {
    return res.status(502).json({ error: "upstream failed" });
  }
};
