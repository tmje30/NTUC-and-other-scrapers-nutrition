/**
 * `edgeDenyReason` — telling "the shop refused us" apart from "the shop hasn't got it".
 *
 * ⚠️ This exists because of nine silent days, not for completeness. Watsons sits behind
 * Akamai, and a deny is served AS A PAGE: the scraper loads it, finds no product cards,
 * and `vendor-scan` prints "no results" — word for word what it prints when a shop
 * genuinely does not stock the item. Counted in `vendor-sweep.log` on 2026-12-04, nine of
 * the previous fourteen daily runs had all 15 Watsons searches come back "no results"
 * while the other five had all 9 find products, and no day looked wrong in the log.
 * Measured 2026-12-04: the Watsons HOMEPAGE returned 403, `server=AkamaiGHost`, a
 * ~380-byte `errors.edgesuite.net` body, to curl and to a real headed Chrome alike — with
 * the call leaving this laptop from a London VPN exit, which is what Akamai was denying.
 *
 * The titles below are the real ones each product serves, not invented strings.
 */

import { describe, check } from "./harness.js";
import { edgeDenyReason } from "../core/browser-cdp.js";

describe("edge deny");

const denied = (title: string): boolean =>
	edgeDenyReason({ url: "https://www.watsons.com.sg/search?text=sensodyne", title }) !== null;

// The page the user saw on screen, 2026-12-04 — Akamai's own deny page.
check("Akamai's \"Access Denied\" is a deny", denied("Access Denied"));
// Akamai Bot Manager's interstitial, and Cloudflare's block page.
check("Bot Manager's interstitial is a deny", denied("Request unsuccessful. Incapsula incident ID"));
check("Cloudflare's block page is a deny", denied("Attention Required! | Cloudflare"));
check("case does not matter", denied("ACCESS DENIED"));
check("403 wording is a deny", denied("403 Forbidden"));

// ⚠️ The false positives are the dangerous half: a shop page whose TITLE happens to
// mention the words must not be reported as a block, or a real empty search gets blamed
// on the CDN and nobody looks at the search term. Anchored at the start for that reason.
check(
	"a real Watsons search page is not a deny",
	!denied("Search results for 'sensodyne' | Watsons Singapore"),
);
check(
	"a product whose name contains the words is not a deny",
	!denied("Forbidden Rice 1kg | Watsons Singapore"),
);
check("an empty title is not a deny", !denied(""));

// The message has to say what to do about it, since the scan log is the only place it
// ever appears — see the comment on `edgeDenyReason`.
const msg = edgeDenyReason({ url: "https://www.watsons.com.sg/", title: "Access Denied" }) ?? "";
check("the reason names the page it got instead", msg.includes("Access Denied"));
check("the reason gives the URL", msg.includes("https://www.watsons.com.sg/"));
check("the reason rules out 'item missing'", /NOT this item missing/.test(msg));
check("the reason says cookies cannot fix it", /cookies cannot fix/.test(msg));

// The scan prints this after `✗ failed:`, so it has to read as a sentence there.
const named = edgeDenyReason({ url: "https://www.watsons.com.sg/", title: "Access Denied" }, "Watsons") ?? "";
check("it opens with the shop's name", named.startsWith("Watsons refused us at the CDN edge"));
check("without a name it still reads", msg.startsWith("the site refused us"));
