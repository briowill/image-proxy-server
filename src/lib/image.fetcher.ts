import dns from "dns";
import net from "net";
import { Agent, fetch } from "undici";
import { isBlockedSite } from "./blocked.sites";

/** Why an image could not be fetched. The website logs these values as they are. */
export type FailureReason =
  | "page_link"
  | "not_an_image"
  | "too_large"
  | "http_error"
  | "timeout"
  | "blocked_or_network";

export type ImageFetchResult =
  | { ok: true; content_type: string; body: Buffer }
  | {
      ok: false;
      status: number;
      reason: FailureReason;
      error: string;
      /** Seconds the site asked us to wait, from its Retry-After header. */
      retry_after?: number;
      /** Bytes in a file that is too large, when the site said so. */
      file_size?: number;
    };

export interface ImageFetcherOptions {
  max_file_size: number;
  /** Limit for the whole download, redirects included. */
  timeout_ms: number;
  /** Tests replace this so they can use a server on localhost. */
  is_blocked_address?: (address: string) => boolean;
  /** A page or email where site owners can reach us. Sent to sites that ask bots to name themselves. */
  contact?: string;
}

const MAX_REDIRECTS = 5;
const DEFAULT_CONTACT = "https://www.orderproanalytics.com/image-downloader";
const BROWSER_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36";
// Wikimedia refuses bots that pose as a browser and asks them for a name and a
// contact instead: https://foundation.wikimedia.org/wiki/Policy:Wikimedia_Foundation_User-Agent_Policy
const NAMED_BOT_HOSTS = /(^|\.)(wikimedia|wikipedia|wikidata|mediawiki)\.org$/i;
const REDIRECT_STATUSES = [301, 302, 303, 307, 308];
const BLOCKED_ADDRESS_CODE = "EBLOCKEDADDRESS";
const TIMEOUT_CODES = [
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "ETIMEDOUT",
];
/** Enough of the file to recognise every format in detectImageType. */
const DETECTION_BYTES = 1024;

// Private, local and reserved ranges. Cloud metadata lives in 169.254.0.0/16.
const blocked_ranges = new net.BlockList();
(
  [
    ["0.0.0.0", 8],
    ["10.0.0.0", 8],
    ["100.64.0.0", 10],
    ["127.0.0.0", 8],
    ["169.254.0.0", 16],
    ["172.16.0.0", 12],
    ["192.0.0.0", 24],
    ["192.0.2.0", 24],
    ["192.168.0.0", 16],
    ["198.18.0.0", 15],
    ["198.51.100.0", 24],
    ["203.0.113.0", 24],
    ["224.0.0.0", 4],
    ["240.0.0.0", 4],
  ] as [string, number][]
).forEach(([range, prefix]) => blocked_ranges.addSubnet(range, prefix, "ipv4"));

// Public IPv6 is 2000::/3. Inside it, these can wrap a private IPv4 address or
// are reserved for documentation.
const public_ipv6 = new net.BlockList();
public_ipv6.addSubnet("2000::", 3, "ipv6");
const blocked_ipv6 = new net.BlockList();
blocked_ipv6.addSubnet("2001::", 32, "ipv6");
blocked_ipv6.addSubnet("2001:db8::", 32, "ipv6");
blocked_ipv6.addSubnet("2002::", 16, "ipv6");

/** The User-Agent for one request: our own name for sites that ask for it. */
export function userAgentFor(url: URL, contact = DEFAULT_CONTACT): string {
  return NAMED_BOT_HOSTS.test(url.hostname)
    ? `OrderProImageProxy/1.1 (${contact})`
    : BROWSER_USER_AGENT;
}

/** True for any address that is not on the public internet. */
export function isPrivateAddress(address: string): boolean {
  if (net.isIPv4(address)) return blocked_ranges.check(address, "ipv4");
  if (!net.isIPv6(address)) return true;
  return (
    !public_ipv6.check(address, "ipv6") || blocked_ipv6.check(address, "ipv6")
  );
}

/**
 * Recognises an image from its first bytes. Used when a host sends images with
 * a generic type such as application/octet-stream.
 */
export function detectImageType(bytes: Buffer): string | null {
  const text = bytes.toString("latin1");
  if (text.startsWith("\xff\xd8\xff")) return "image/jpeg";
  if (text.startsWith("\x89PNG\r\n\x1a\n")) return "image/png";
  if (text.startsWith("GIF87a") || text.startsWith("GIF89a")) return "image/gif";
  if (text.startsWith("RIFF") && text.slice(8, 12) === "WEBP") return "image/webp";
  if (text.startsWith("II*\0") || text.startsWith("MM\0*")) return "image/tiff";
  if (text.startsWith("\0\0\x01\0")) return "image/x-icon";
  if (text.startsWith("BM") && text.slice(6, 10) === "\0\0\0\0") return "image/bmp";
  if (text.slice(4, 8) === "ftyp") {
    const brand = text.slice(8, 12);
    if (brand === "avif" || brand === "avis") return "image/avif";
    if (["heic", "heix", "mif1", "msf1"].includes(brand)) return "image/heic";
  }
  // SVG is text: it may open with a byte order mark, an XML header or comments.
  if (
    /^(\xef\xbb\xbf)?\s*(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*(<!DOCTYPE svg[^>]*>\s*)?<svg[\s>]/i.test(text)
  ) {
    return "image/svg+xml";
  }
  return null;
}

type ImageFetchFailure = Extract<ImageFetchResult, { ok: false }>;

function failure(status: number, reason: FailureReason, error: string): ImageFetchFailure {
  return { ok: false, status, reason, error };
}

/** Reads Retry-After, which is either a number of seconds or a date. */
export function parseRetryAfter(value: string | null, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  const date = Date.parse(trimmed);
  return Number.isNaN(date) ? undefined : Math.max(0, Math.ceil((date - now) / 1000));
}

/** Finds an error code on an error or anywhere in its chain of causes. */
function findErrorCode(error: unknown): string {
  let current = error as { code?: unknown; cause?: unknown } | undefined;
  for (let depth = 0; current && depth < 5; depth++) {
    if (typeof current.code === "string") return current.code;
    current = current.cause as typeof current;
  }
  return "";
}

/** Turns a thrown fetch error into a reason the website can show and count. */
function failureFromError(error: unknown): ImageFetchResult {
  const code = findErrorCode(error);
  if ((error as Error)?.name === "TimeoutError" || TIMEOUT_CODES.includes(code)) {
    return failure(504, "timeout", "The site took too long to respond");
  }
  if (code === BLOCKED_ADDRESS_CODE) {
    return failure(400, "blocked_or_network", "This address is not allowed");
  }
  return failure(502, "blocked_or_network", "The site could not be reached");
}

/**
 * Creates the function that downloads one image.
 *
 * The address check runs inside the connection's own DNS lookup, so the address
 * that was checked is the one that gets used. Checking the name beforehand
 * would let a host answer with a public address first and a private one after.
 */
export function createImageFetcher(options: ImageFetcherOptions) {
  const is_blocked = options.is_blocked_address ?? isPrivateAddress;

  const safeLookup: net.LookupFunction = (hostname, lookup_options, callback) => {
    dns.lookup(hostname, { ...lookup_options, all: true }, (error, addresses) => {
      if (error) return callback(error, "", 0);
      if (addresses.some(({ address }) => is_blocked(address))) {
        const blocked: NodeJS.ErrnoException = new Error("Address not allowed");
        blocked.code = BLOCKED_ADDRESS_CODE;
        return callback(blocked, "", 0);
      }
      if (lookup_options.all) {
        return (callback as unknown as (e: null, a: dns.LookupAddress[]) => void)(null, addresses);
      }
      callback(null, addresses[0].address, addresses[0].family);
    });
  };
  const dispatcher = new Agent({ connect: { lookup: safeLookup } });

  return async function fetchImage(image_url: URL): Promise<ImageFetchResult> {
    const signal = AbortSignal.timeout(options.timeout_ms);
    let current_url = image_url;

    try {
      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        if (!["http:", "https:"].includes(current_url.protocol)) {
          return failure(400, "not_an_image", "Only HTTP and HTTPS URLs are allowed");
        }
        // Inside the loop, so a redirect or short link cannot lead to one either.
        if (isBlockedSite(current_url.hostname)) {
          return failure(403, "blocked_or_network", "This site is not supported");
        }
        // Connections to a plain IP address skip the DNS lookup, so check here.
        const host = current_url.hostname.replace(/^\[|\]$/g, "");
        if (net.isIP(host) && is_blocked(host)) {
          return failure(400, "blocked_or_network", "This address is not allowed");
        }

        const response = await fetch(current_url, {
          dispatcher,
          signal,
          redirect: "manual",
          headers: {
            "User-Agent": userAgentFor(current_url, options.contact),
            Accept: "image/webp,image/apng,image/*,*/*;q=0.8",
            "Accept-Language": "en-US,en;q=0.9",
            "Cache-Control": "no-cache",
            "Sec-Fetch-Dest": "image",
            "Sec-Fetch-Mode": "no-cors",
            "Sec-Fetch-Site": "cross-site",
          },
        });

        const location = response.headers.get("location");
        if (REDIRECT_STATUSES.includes(response.status) && location) {
          await response.body?.cancel();
          current_url = new URL(location, current_url);
          continue;
        }
        if (!response.ok) {
          await response.body?.cancel();
          const result = failure(
            response.status >= 400 ? response.status : 502,
            "http_error",
            `Failed to fetch image: ${response.status} ${response.statusText}`.trim()
          );
          const retry_after = parseRetryAfter(response.headers.get("retry-after"));
          return retry_after === undefined ? result : { ...result, retry_after };
        }
        return await readImage(response, options.max_file_size);
      }
      return failure(502, "blocked_or_network", "The link redirects too many times");
    } catch (error) {
      return failureFromError(error);
    }
  };
}

/**
 * Reads the file while checking it, so a web page or an oversized file is
 * dropped early instead of being held in memory first.
 */
async function readImage(
  response: Awaited<ReturnType<typeof fetch>>,
  max_file_size: number
): Promise<ImageFetchResult> {
  const stated_size = Number(response.headers.get("content-length"));
  const too_large: ImageFetchFailure = {
    ...failure(
      413,
      "too_large",
      `Image file size exceeds ${Math.round(max_file_size / 1024 / 1024)}MB limit`
    ),
    // Reading stops at the limit, so only the site can tell us the full size.
    ...(stated_size > max_file_size ? { file_size: stated_size } : {}),
  };
  const header_type = response.headers.get("content-type") ?? "";
  let content_type = header_type.toLowerCase().startsWith("image/") ? header_type : null;

  if (content_type && stated_size > max_file_size) {
    await response.body?.cancel();
    return too_large;
  }

  const chunks: Buffer[] = [];
  let size = 0;
  const reader = response.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (value) {
      chunks.push(Buffer.from(value));
      size += value.byteLength;
    }
    if (!content_type && (done || size >= DETECTION_BYTES)) {
      content_type = detectImageType(Buffer.concat(chunks).subarray(0, DETECTION_BYTES));
      if (!content_type) {
        await reader.cancel();
        return /html/i.test(header_type)
          ? failure(400, "page_link", "This link opens a web page, not an image")
          : failure(400, "not_an_image", "URL does not point to a valid image");
      }
    }
    if (size > max_file_size) {
      await reader.cancel();
      return too_large;
    }
    if (done) break;
  }

  if (!content_type || size === 0) {
    return failure(400, "not_an_image", "URL does not point to a valid image");
  }
  return { ok: true, content_type, body: Buffer.concat(chunks) };
}
