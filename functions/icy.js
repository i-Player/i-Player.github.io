// iPlayer – pośrednik odczytu danych ICY stacji radiowej (funkcja hostingu w formacie „Pages Functions”, adres: /icy?url=https://stacja/stream)
// Bez parametru stream: zwraca JSON { name, title } z pierwszego bloku metadanych i zamyka połączenie.
// Z parametrem stream=1: trzyma jedno połączenie ze stacją (jak AIMP) i wysyła linię JSON { url, name, title } przy każdej zmianie tytułu.
// Plik jest opcjonalny: bez niego iPlayer działa jak dotąd, tylko bez odczytu danych radiowych przez pośrednika.

const MAX_METAINT = 65536;      // większy interwał metadanych = odrzucamy (ochrona przed nadużyciem)
const TIMEOUT_MS = 8000;
const STREAM_MAX_MS = 20 * 60 * 1000;      // jedno długie połączenie trwa najwyżej tyle; iPlayer połączy się ponownie

function json(obj, status) {
  return new Response(JSON.stringify(obj), { status: status || 200, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}

// adresy prywatne i lokalne są zabronione (pośrednik nie może służyć do skanowania sieci)
function hostAllowed(h) {
  h = h.toLowerCase();
  if (!h || h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal") || h.indexOf(".") < 0 && h.indexOf(":") < 0) return false;
  if (h.indexOf(":") >= 0) return false;      // adresy IPv6 w ogóle nie
  var m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(h);
  if (m) {
    var a = +m[1], b = +m[2];
    if (a === 0 || a === 10 || a === 127 || a === 169 && b === 254 || a === 172 && b >= 16 && b <= 31 || a === 192 && b === 168 || a === 100 && b >= 64 && b <= 127 || a >= 224) return false;
  }
  return true;
}

function decode(u8) {
  try { return new TextDecoder("utf-8", { fatal: true }).decode(u8); } catch (e) {}
  try { return new TextDecoder("windows-1250").decode(u8); } catch (e) { return ""; }
}

export async function handle(request, opts) {
  opts = opts || {};
  var site = request.headers.get("sec-fetch-site");
  if (!opts.allowPrivate && site && site !== "same-origin") return json({ error: "forbidden" }, 403);      // tylko wywołania z samej strony iPlayera
  var raw = new URL(request.url).searchParams.get("url") || "", u;
  try { u = new URL(raw); } catch (e) { return json({ error: "bad url" }, 400); }
  if ((u.protocol !== "http:" && u.protocol !== "https:") || u.username || u.password) return json({ error: "bad url" }, 400);
  if (!opts.allowPrivate && !hostAllowed(u.hostname)) return json({ error: "host not allowed" }, 400);
  if (new URL(request.url).searchParams.get("stream") === "1") return stream(u, opts);
  var ctl = new AbortController(), tm = setTimeout(function () { ctl.abort(); }, TIMEOUT_MS);
  try {
    var r = await fetch(u.toString(), { headers: { "Icy-MetaData": "1", "User-Agent": "iPlayer-icy/1.0" }, signal: ctl.signal, redirect: "follow" });
    var mi = parseInt(r.headers.get("icy-metaint"), 10), name = r.headers.get("icy-name") || "";
    if (!(mi > 0) || mi > MAX_METAINT || !r.body) { try { ctl.abort(); } catch (e) {} return json({ name: name, title: "", noicy: true }); }
    var rd = r.body.getReader(), buf = new Uint8Array(0), want = mi + 1, len = -1;
    while (buf.length < want) {
      var c = await rd.read(); if (c.done) break;
      var nb = new Uint8Array(buf.length + c.value.length); nb.set(buf); nb.set(c.value, buf.length); buf = nb;
      if (len < 0 && buf.length > mi) { len = buf[mi] * 16; want = mi + 1 + len; }
    }
    try { ctl.abort(); } catch (e) {}
    if (len < 0 || buf.length < want) return json({ name: name, title: "", noicy: true });
    var txt = len ? decode(buf.subarray(mi + 1, mi + 1 + len)) : "", m = /StreamTitle='([\s\S]*?)';/.exec(txt);
    return json({ url: u.toString(), name: name, title: m ? m[1].trim() : "" });
  } catch (e) {
    return json({ error: "fetch failed" }, 502);
  } finally { clearTimeout(tm); }
}

async function stream(u, opts) {
  var ctl = new AbortController(), tm = setTimeout(function () { ctl.abort(); }, TIMEOUT_MS), r;
  try { r = await fetch(u.toString(), { headers: { "Icy-MetaData": "1", "User-Agent": "iPlayer-icy/1.0" }, signal: ctl.signal, redirect: "follow" }); }
  catch (e) { clearTimeout(tm); return json({ error: "fetch failed" }, 502); }
  clearTimeout(tm);
  var mi = parseInt(r.headers.get("icy-metaint"), 10), name = r.headers.get("icy-name") || "";
  if (!(mi > 0) || mi > MAX_METAINT || !r.body) { try { ctl.abort(); } catch (e) {} return json({ name: name, title: "", noicy: true }); }
  var rd = r.body.getReader(), enc = new TextEncoder(), url = u.toString(), t0 = Date.now(), last = null;
  var st = 0, toMeta = mi, need = 0, got = 0, parts = [];      // st: 0 dźwięk, 1 bajt długości, 2 metadane
  var body = new ReadableStream({
    start(ctrl) { ctrl.enqueue(enc.encode('{"hello":1}\n')); },      // od razu wysyłamy pierwszą linię, żeby hosting nie przytrzymywał odpowiedzi
    async pull(ctrl) {
      try {
        var sent = false;
        while (!sent) {      // czytamy dalej, aż pojawi się zmiana tytułu (pull nie jest wywoływany ponownie bez wysłania danych)
        if (Date.now() - t0 > (opts.maxMs || STREAM_MAX_MS)) { ctl.abort(); ctrl.close(); return; }
        var c = await rd.read();
        if (c.done) { ctrl.close(); return; }
        var v = c.value, n = v.length, i = 0;
        while (i < n) {
          if (st === 0) { var k = Math.min(toMeta, n - i); i += k; toMeta -= k; if (!toMeta) st = 1; }
          else if (st === 1) { need = v[i++] * 16; got = 0; parts = []; if (!need) { st = 0; toMeta = mi; } else st = 2; }
          else {
            var k2 = Math.min(need - got, n - i); parts.push(v.subarray(i, i + k2)); got += k2; i += k2;
            if (got === need) {
              var all = new Uint8Array(need), o = 0; parts.forEach(function (q) { all.set(q, o); o += q.length; });
              var m = /StreamTitle='([\s\S]*?)';/.exec(decode(all));
              if (m && m[1].trim() !== last) { last = m[1].trim(); ctrl.enqueue(enc.encode(JSON.stringify({ url: url, name: name, title: last }) + "\n")); sent = true; }
              st = 0; toMeta = mi;
            }
          }
        }
        }
      } catch (e) { try { ctrl.close(); } catch (e2) {} }
    },
    cancel() { try { ctl.abort(); } catch (e) {} }
  });
  return new Response(body, { headers: { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store, no-transform", "content-encoding": "identity", "x-accel-buffering": "no" } });
}

export async function onRequestGet(context) { return handle(context.request, {}); }
export async function onRequestPost(context) { return handle(context.request, {}); }      // iPlayer wywołuje tryb strumieniowy przez POST, żeby service worker go nie przechwytywał
