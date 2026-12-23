/**
 * Adult sites the proxy refuses to download from. Each entry also covers its
 * subdomains, so "example.com" blocks "cdn.example.com" too.
 *
 * Add a site here when it turns up in the logs. Leave out services that host
 * all kinds of images, such as Instagram, Discord or imgbox.com.
 */
const BLOCKED_SITES = new Set([
  // Video and gallery sites, with the separate domains that serve their images.
  "auntmia.com",
  "boobpedia.com",
  "boundhub.com",
  "coedcherry.com",
  "cum.st",
  "elitebabes.com",
  "erome.com",
  "eroprofile.com",
  "erosberry.com",
  "erothots.co",
  "gammacdn.com",
  "imagefap.com",
  "jjgirls.com",
  "motherless.com",
  "phncdn.com",
  "pics-x.com",
  "rdtcdn.com",
  "redgifs.com",
  "redtube.com",
  "sex.com",
  "spankbang.com",
  "sxypix.com",
  "xchina.co",
  "xhamster.com",
  "xhcdn.com",
  "xnxx-cdn.com",
  "xnxx.com",
  "xvideos-cdn.com",
  "xvideos.com",
  // Creator platforms, and sites that repost creators' paid photos.
  "bunkr.cr",
  "coomer.st",
  "coomer.su",
  "cuckcapital.cr",
  "fansly.com",
  "fap.onl",
  "fapello.com",
  "fapello.ru",
  "fapeza.com",
  "fapspace.li",
  "fetlife.com",
  "goonbox.cr",
  "kemono.cr",
  "kemono.su",
  "leakgallery.com",
  "onlyfans.com",
  "pawchive.pw",
  "picazor.com",
  "simpcity.cr",
  "simpcity.su",
  "terekspos.com",
  "thefap.net",
  "vipergirls.to",
  "viper.to",
  // Image hosts used mainly by the forums above.
  "imx.to",
  "vipr.im",
  // Drawn adult content.
  "e621.net",
  "ehgt.org",
  "gelbooru.com",
  "hath.network",
  "nozomi.la",
]);

const ADULT_ENDINGS = /\.(adult|porn|sex|xxx)$/;

// Only words that are safe anywhere in a name. The exceptions keep VaporNation
// and the French towns Pornic and Pornichet working. "xxx" is left out because
// of shops such as XXXLutz.
const ADULT_WORDS = /(?<!va)porn(?!ic)|hentai|rule34|nsfw/;

// DNS allows 253 characters, plus an optional final dot.
const MAX_HOST_LENGTH = 254;

/**
 * True when the proxy should not download from this host. Names too long to
 * exist are refused first, since matching a huge one would hold up the server.
 */
export function isBlockedSite(hostname: string): boolean {
  if (hostname.length > MAX_HOST_LENGTH) return true;

  // "example.com." with a final dot reaches the same site.
  const host = hostname.toLowerCase().replace(/\.+$/, "");
  if (ADULT_ENDINGS.test(host) || ADULT_WORDS.test(host)) return true;

  // Checks the name, then each parent: a.b.com, b.com, com.
  const labels = host.split(".");
  return labels.some((_, index) => BLOCKED_SITES.has(labels.slice(index).join(".")));
}
