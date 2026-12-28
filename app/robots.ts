import type { MetadataRoute } from "next";
import { SITE } from "@/lib/seo";

// Public safety information: search engines and answer engines are welcome, by name (one exception: BLOCKED below), so a
// crawler's own rules (and a host's default "block AI bots" switches) have an explicit yes to read.
// Search/answer crawlers fetch pages to quote them; training crawlers are allowed too because
// the point of the site is that the numbers and the 117 emergency line reach as many people as possible.
const BOTS = [
  // Search and answer engines
  "Googlebot", "Google-Extended", "GoogleOther", "Bingbot", "Applebot", "Applebot-Extended", "DuckDuckBot", "DuckAssistBot", "YandexBot", "Slurp",
  // OpenAI
  "GPTBot", "OAI-SearchBot", "ChatGPT-User",
  // Anthropic
  "ClaudeBot", "Claude-User", "Claude-SearchBot", "anthropic-ai",
  // Perplexity, Mistral, Cohere, You.com, Meta, Amazon, Common Crawl, Diffbot
  "PerplexityBot", "Perplexity-User", "MistralAI-User", "cohere-ai", "YouBot", "Meta-ExternalAgent", "Meta-ExternalFetcher", "FacebookBot", "Amazonbot", "CCBot", "Diffbot",
];

// The one exception (owner decision, 28 Dec 2026): Exa's index crawler made about 5,200 of the site's 22,000 requests in 12 hours, 0.1% of
// them from the CDN cache, so nearly every one was a paid render. Exa says it obeys robots.txt (https://crawler.exa.ai/).
// ExaUser, which fetches one page when a person's question needs it, is not listed and stays welcome. To undo: delete this and its rule below.
const BLOCKED = ["ExaSearchBot", "ExaSearchBot-Images"];

// Crawl budget (28 Oct 2026): keep crawlers on the pages people search for. Skipped: news-site embeds (noindex anyway),
// the lab, the MCP endpoint and internal API routes. Still open: the public data feeds that llms.txt points answer engines
// to, and the share pictures (link previews on X and others read them). Longest match wins, so these Allows beat /api/.
const DISALLOW = ["/api/", "/embed/", "/lab/", "/si/lab/", "/ta/lab/", "/mcp"];
const ALLOW = ["/", "/api/levels", "/api/reservoirs", "/api/canals", "/api/rain-map", "/api/health", "/api/story/"];

export default function robots(): MetadataRoute.Robots {
  return {
    rules: [
      { userAgent: BOTS, allow: ALLOW, disallow: DISALLOW },
      { userAgent: "*", allow: ALLOW, disallow: DISALLOW },
      { userAgent: BLOCKED, disallow: "/" },
    ],
    sitemap: `${SITE}/sitemap.xml`,
    host: SITE,
  };
}
