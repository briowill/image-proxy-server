import assert from "node:assert/strict";
import http from "node:http";
import { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { createApp } from "../src/app";
import { isBlockedSite } from "../src/lib/blocked.sites";
import { detectImageType, isPrivateAddress, parseRetryAfter, userAgentFor } from "../src/lib/image.fetcher";

const SITE = "https://www.orderproanalytics.com";
const MAX_FILE_SIZE = 1024 * 1024;
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64"
);

let source: http.Server;
let open_proxy: http.Server;
let real_proxy: http.Server;
let source_url = "";
let last_headers: http.IncomingHttpHeaders = {};

const listen = (server: http.Server) =>
  new Promise<string>((resolve) =>
    server.listen(0, "127.0.0.1", () =>
      resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)
    )
  );
const urls: { open: string; real: string } = { open: "", real: "" };

/** Asks a proxy for a link the way the website does. */
async function ask(target: string, proxy = urls.open, origin: string | null = SITE) {
  const response = await fetch(`${proxy}/?url=${encodeURIComponent(target)}`, {
    headers: origin ? { Origin: origin } : {},
  });
  const body = Buffer.from(await response.arrayBuffer());
  const is_json = response.headers.get("content-type")?.includes("json");
  return { response, body, json: is_json ? JSON.parse(body.toString()) : null };
}

before(async () => {
  // Stands in for the sites people download from.
  source = http.createServer((req, res) => {
    last_headers = req.headers;
    const send = (status: number, type: string | null, body: Buffer | string = "") => {
      res.writeHead(status, type ? { "Content-Type": type } : {});
      res.end(body);
    };
    switch (req.url) {
      case "/file/no-extension":
        return send(200, "image/png", PNG);
      case "/generic":
        return send(200, "application/octet-stream", PNG);
      case "/no-type":
        return send(200, null, PNG);
      case "/page":
      case "/page.jpg":
        return send(200, "text/html; charset=utf-8", "<!doctype html><title>Hi</title>");
      case "/data.json":
        return send(200, "application/json", '{"a":1}');
      case "/busy.jpg":
        res.writeHead(429, { "Content-Type": "text/plain", "Retry-After": "30" });
        return res.end("slow down");
      case "/403.jpg":
        return send(403, "text/plain", "no");
      case "/redirect":
        res.writeHead(302, { Location: "/file/no-extension" });
        return res.end();
      case "/redirect-private":
        res.writeHead(302, { Location: "http://169.254.169.254/latest/meta-data" });
        return res.end();
      case "/redirect-adult":
        res.writeHead(302, { Location: "https://cdn.onlyfans.com/a.jpg" });
        return res.end();
      case "/loop":
        res.writeHead(302, { Location: "/loop" });
        return res.end();
      case "/big.jpg": {
        // No Content-Length, so only the running total can catch it.
        res.writeHead(200, { "Content-Type": "image/jpeg" });
        const timer = setInterval(() => res.write(Buffer.alloc(256 * 1024)), 1);
        return void res.on("close", () => clearInterval(timer));
      }
      case "/big-stated.jpg":
      case "/big-generic":
        res.writeHead(200, {
          "Content-Type": req.url === "/big-generic" ? "application/octet-stream" : "image/png",
          "Content-Length": 2 * MAX_FILE_SIZE,
        });
        return res.end(Buffer.concat([PNG, Buffer.alloc(2 * MAX_FILE_SIZE - PNG.length)]));
      case "/slow.jpg":
        return; // Never answers.
      default:
        return send(404, "text/plain", "missing");
    }
  });
  source_url = await listen(source);

  const base = { allowed_origins: [SITE], max_file_size: MAX_FILE_SIZE, timeout_ms: 500 };
  // Allows only the local test server, so redirects elsewhere stay blocked.
  open_proxy = http.createServer(
    createApp({ ...base, is_blocked_address: (ip) => ip !== "127.0.0.1" && isPrivateAddress(ip) })
  );
  real_proxy = http.createServer(createApp(base));
  urls.open = await listen(open_proxy);
  urls.real = await listen(real_proxy);
});

after(() => {
  for (const server of [source, open_proxy, real_proxy]) {
    server.closeAllConnections();
    server.close();
  }
});

test("saves images whatever the link or file type looks like", async () => {
  for (const path of ["/file/no-extension", "/generic", "/no-type", "/redirect"]) {
    const { response, body } = await ask(source_url + path);
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get("content-type"), "image/png", path);
    assert.equal(response.headers.get("access-control-allow-origin"), SITE);
    assert.deepEqual(body, PNG);
  }
});

test("gives the size of a file that is too large when the site states it", async () => {
  for (const path of ["/big-stated.jpg", "/big-generic"]) {
    const { response, json } = await ask(source_url + path);
    assert.equal(response.status, 413, path);
    assert.equal(json.file_size, 2 * MAX_FILE_SIZE, path);
  }
  const { json } = await ask(`${source_url}/big.jpg`);
  assert.equal("file_size" in json, false);
});

test("gives a reason for each kind of failure", async () => {
  const cases: [string, number, string][] = [
    [`${source_url}/page`, 400, "page_link"],
    [`${source_url}/page.jpg`, 400, "page_link"],
    [`${source_url}/data.json`, 400, "not_an_image"],
    [`${source_url}/403.jpg`, 403, "http_error"],
    [`${source_url}/missing.jpg`, 404, "http_error"],
    [`${source_url}/big.jpg`, 413, "too_large"],
    [`${source_url}/slow.jpg`, 504, "timeout"],
    [`${source_url}/loop`, 502, "blocked_or_network"],
    ["http://127.0.0.1:1/a.jpg", 502, "blocked_or_network"],
    ["Red shirt", 400, "not_an_image"],
    ["ftp://example.com/a.jpg", 400, "not_an_image"],
  ];
  for (const [link, status, reason] of cases) {
    const { response, json } = await ask(link);
    assert.equal(response.status, status, link);
    assert.equal(json.reason, reason, link);
  }
});

test("never connects to private addresses", async () => {
  const links = [
    `${source_url}/file/no-extension`,
    source_url.replace("127.0.0.1", "localhost") + "/file/no-extension",
    "http://2130706433/a.jpg",
    "http://[::1]/a.jpg",
    "http://[::ffff:127.0.0.1]/a.jpg",
    "http://169.254.169.254/a.jpg",
  ];
  for (const link of links) {
    const { response, json } = await ask(link, urls.real);
    assert.equal(response.status, 400, link);
    assert.equal(json.error, "This address is not allowed", link);
  }
  const redirected = await ask(`${source_url}/redirect-private`);
  assert.equal(redirected.json.error, "This address is not allowed");
});

test("refuses adult sites, including after a redirect", async () => {
  for (const link of ["https://cdni.pornpics.com/a.jpg", "https://CDN.OnlyFans.com./a.jpg", `${source_url}/redirect-adult`]) {
    const { response, json } = await ask(link);
    assert.equal(response.status, 403, link);
    assert.deepEqual(json, { error: "This site is not supported", reason: "blocked_or_network" }, link);
  }
});

test("tells adult sites from others with similar names", () => {
  for (const host of ["imx.to", "image.imx.to", "wimg.rule34.xxx", "i3.hentaifoxcd.com", "e-hentai.org", "images03-fame.gammacdn.com"]) {
    assert.equal(isBlockedSite(host), true, host);
  }
  for (const host of ["cdn.shopify.com", "m.media-amazon.com", "notimx.to", "imx.to.example.com", "www.xxxlutz.at", "www.vapornation.com", "www.ville-pornic.fr", "www.essex.ac.uk", "sussex.com", "onlyfans.com.example.org"]) {
    assert.equal(isBlockedSite(host), false, host);
  }
  // Longer than DNS allows, so refused without being matched.
  assert.equal(isBlockedSite("a.".repeat(5000) + "com"), true);
});

test("tells private addresses from public ones", () => {
  for (const ip of ["10.1.2.3", "172.31.0.1", "192.168.1.1", "100.64.0.1", "0.0.0.0", "::", "fd00::1", "fe80::1", "64:ff9b::7f00:1", "2002:7f00:1::", "nonsense"]) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
  for (const ip of ["8.8.8.8", "172.32.0.1", "2606:4700::1111"]) {
    assert.equal(isPrivateAddress(ip), false, ip);
  }
});

test("recognises SVG but not a web page that contains one", () => {
  assert.equal(detectImageType(Buffer.from('<?xml version="1.0"?>\n<svg xmlns="x">')), "image/svg+xml");
  assert.equal(detectImageType(Buffer.from("<!doctype html><body><svg></svg>")), null);
});

test("does not claim to come from the image's own site", async () => {
  await ask(`${source_url}/generic`);
  assert.equal(last_headers.referer, undefined);
});

test("passes on how long a busy site asked us to wait", async () => {
  const { response, json } = await ask(`${source_url}/busy.jpg`);
  assert.equal(response.status, 429);
  assert.deepEqual(json, {
    error: "Failed to fetch image: 429 Too Many Requests",
    reason: "http_error",
    retry_after: 30,
  });
  const now = Date.parse("2026-12-21T10:00:00Z");
  assert.equal(parseRetryAfter("Mon, 21 Dec 2026 10:01:30 GMT", now), 90);
  assert.equal(parseRetryAfter("Mon, 21 Dec 2026 09:00:00 GMT", now), 0);
  assert.equal(parseRetryAfter("soon", now), undefined);
  assert.equal(parseRetryAfter(null, now), undefined);
});

test("names itself to Wikimedia, which refuses bots posing as browsers", () => {
  for (const link of ["https://upload.wikimedia.org/a.jpg", "https://en.wikipedia.org/a.jpg"]) {
    assert.equal(userAgentFor(new URL(link), "mailto:x@example.com"), "OrderProImageProxy/1.1 (mailto:x@example.com)", link);
  }
  for (const link of ["https://example.com/a.jpg", "https://notwikipedia.org/a.jpg"]) {
    assert.match(userAgentFor(new URL(link)), /^Mozilla/, link);
  }
});

test("refuses other sites", async () => {
  for (const origin of [null, "https://example.com", `${SITE}.evil.com`]) {
    const { response } = await ask(`${source_url}/generic`, urls.open, origin);
    assert.equal(response.status, 403);
  }
});
