/**
 * Where this process appears to the shops it calls.
 *
 * ⚠️⚠️ **This file exists because "blocked" has meant the laptop's VPN three times, and
 * each time it was read as a shop changing its policy.** The record:
 *
 *   - 2026-07-30  "Incapsula has started challenging residential IPs" — almost certainly a
 *                 foreign VPN exit. It cost a whole browser-cookie-minting subsystem that
 *                 was never needed. See `0497625`.
 *   - 2026-08-12  Two of four Sheng Siong probe runs came back "blocked from Copenhagen",
 *                 once via the laptop's VPN and once via the phone hotspot's. See `669f99b`.
 *   - 2026-12-04  Watsons dark for nine of fourteen daily sweeps. The laptop was calling
 *                 from 173.239.201.141, London, AS212238 Datacamp. See `edgeDenyReason`.
 *
 * The measurement that would have caught all three took one HTTP call and already existed —
 * as a private function inside `vendor-probe.ts`, which only runs when a human already
 * suspects something. The daily sweep never asked. That is the whole reason this moved here.
 */

/** What the lookup service tells us. Separated from the verdict so the verdict is testable. */
export type EgressFacts = { ip: string; city: string; country: string; org: string };

/**
 * ⚠️ Match on what an ISP **calls itself**, not on a list of brand names.
 *
 * The first version of this checked for `"m1 "` and duly flagged `AS4773 MobileOne Ltd.
 * Mobile/Internet Service Provider Singapore` — the user's actual home connection — as a
 * datacenter. A false alarm here is the expensive direction: it tells you to distrust the
 * one result that is real.
 */
const ISP = /internet service provider|broadband|telecom|mobile|fibre|fiber|cable|singtel|starhub|mobileone|myrepublic|simba/i;
const HOSTING = /datacamp|cdn77|digitalocean|linode|ovh|hetzner|amazon|aws|google cloud|azure|vultr|m247|choopa|leaseweb|hosting|vpn/i;

/** The one-line "Calling from:" summary, plus whether the address looks hosted. */
export function classifyEgress(f: EgressFacts): { hosting: boolean; line: string } {
	const hosting = HOSTING.test(f.org) || !ISP.test(f.org);
	return {
		hosting,
		line:
			`${f.ip} · ${f.city || "?"}, ${f.country || "?"} · ${f.org}` +
			(hosting
				? "  ⚠️ looks like a DATACENTER/VPN address — some shops deny these outright, so a 403 here may say nothing about the shop"
				: "  ✓ residential/ISP address"),
	};
}

/**
 * Shops whose results are known to depend on the CALLER'S COUNTRY, with the measurement.
 *
 * ⚠️ Keyed on the route `option` exactly as `ROUTES` spells it, because that is what the
 * sweep has in hand. A shop missing from here is not "fine from anywhere" — it is a shop
 * nobody has measured from abroad, so it stays out of the alarm rather than being guessed at.
 *
 * ⚠️⚠️ **Being listed here is only half the question — the other half is who made the
 * call.** Carousell and (in the cloud) Sheng Siong are fetched by `ss-worker` from
 * Singapore however far away the runner is, so this process's address says nothing about
 * them. Callers pass the shops they dial THEMSELVES; `calledFromHere` in `vendor-scan.ts`
 * is what works that out, and skipping it is what produced the false alarm of 2026-12-04.
 */
export const COUNTRY_SENSITIVE: Record<string, string> = {
	/**
	 * ⚠⚠ **COUNTRY, and now measured four ways.** Akamai denies the address itself — a flat
	 * 403 with the `errors.edgesuite.net` body and no Bot Manager cookies ever set, so the
	 * client is never even scored. Four addresses:
	 *
	 *   2026-08-05  foreign datacenter          403
	 *   2026-08-11  SG datacenter (Datacamp)    200   ← recorded then as an open question
	 *   2026-12-04  foreign VPN (London)        403
	 *   2026-12-04  SG VPN (F.N.S. Holdings)    200   ← settles it: the variable is COUNTRY
	 *
	 * ⚠ **One exception, measured the same day: Cloudflare's own SIN colo gets 403.** A
	 * throwaway Worker confirmed to be running in Singapore (`req.cf.colo === "SIN"`) was
	 * denied on all three of robots.txt, `/` and `/search`. So "Singapore" is not sufficient
	 * on its own — Cloudflare's egress ranges are separately blocked, which is why the trick
	 * that rescued Sheng Siong cannot be reused here. A plain SG address, VPN exit or VPS,
	 * is what works.
	 */
	Watsons: "Akamai edge-denies foreign addresses outright (403 from errors.edgesuite.net, no Bot Manager cookies). A Singapore address gets 200 — except Cloudflare's own ranges, which are blocked separately. Measured 2026-08-05, 2026-08-11, and twice on 2026-12-04.",
	Carousell: "Cloudflare refuses non-SG callers and says so in the body. Measured 2026-12-04 — 3 failures in the same sweep as the Watsons deny.",
	"Sheng Siong": "Incapsula challenges foreign callers; it was never about residential vs datacenter. Measured 2026-08-11 across three addresses.",
};

/**
 * Where to send someone who has just been told the address is wrong.
 *
 * ⚠️ **"Check whether a VPN is on" is nonsense on a CI runner**, which has no VPN and
 * cannot be moved to Singapore. Told that on 2026-12-04, the only honest advice is to
 * route the shop through `ss-worker` or leave it to the laptop sweep.
 */
function whatToDo(onCI = process.env.GITHUB_ACTIONS === "true"): string {
	return onCI
		? "This is a CI runner — there is no VPN here to switch. The shop needs a Singapore transport (ss-worker) or the laptop's sweep."
		: "Check whether a VPN is on; that has been the cause three times (2026-07-30, 2026-08-12, 2026-12-04).";
}

/**
 * The loud block the sweep prints when the address will cost it shops.
 *
 * Returns `null` when there is nothing to say, so the caller can `if (alarm)` without
 * deciding anything itself.
 *
 * ⚠️ **Fires on the COUNTRY, not on `hosting`.** A Singapore datacenter is fine for Sheng
 * Siong — that is measured, and it is what put its scan on Cloudflare's SIN colo. Warning
 * about hosting would cry wolf at the one cloud address known to work.
 */
export function egressAlarm(
	facts: EgressFacts | null,
	shopsInScope: string[],
	onCI = process.env.GITHUB_ACTIONS === "true",
): string | null {
	// ⚠️ A failed lookup is NOT an alarm. The shops may be perfectly reachable; all we lost
	// is the ability to say where from. Saying "wrong country" on no evidence would send the
	// user to their VPN settings over a DNS blip.
	if (!facts) return null;
	if ((facts.country || "").toUpperCase() === "SG") return null;

	const affected = shopsInScope.filter((s) => s in COUNTRY_SENSITIVE);
	if (!affected.length) return null;

	const where = `${facts.city || "?"}, ${facts.country || "?"} (${facts.org || "?"})`;
	return [
		"",
		"⚠️".repeat(39),
		`⚠️  THIS SCAN IS CALLING FROM ${where.toUpperCase()}, NOT SINGAPORE.`,
		"⚠️",
		`⚠️  ${affected.length} shop(s) in scope are known to answer differently by country:`,
		...affected.map((s) => `⚠️    • ${s} — ${COUNTRY_SENSITIVE[s]}`),
		"⚠️",
		"⚠️  Expect those shops to come back empty or denied, and do NOT read that as the",
		"⚠️  shop changing, the item being out of stock, or the search term being wrong.",
		`⚠️  ${whatToDo(onCI)}`,
		"⚠️".repeat(39),
		"",
	].join("\n");
}

/** One line for the Telegram summary, or `null` when the address is fine or unknown. */
export function egressNote(
	facts: EgressFacts | null,
	shopsInScope: string[],
	onCI = process.env.GITHUB_ACTIONS === "true",
): string | null {
	if (!egressAlarm(facts, shopsInScope, onCI)) return null;
	const affected = shopsInScope.filter((s) => s in COUNTRY_SENSITIVE);
	return (
		`⚠️ <b>This scan ran from ${facts!.city || "?"}, ${facts!.country || "?"}, not Singapore.</b> ` +
		`${affected.length === 1 ? `${affected[0]} answers` : `${affected.join(", ")} answer`} by country, ` +
		`so treat anything missing from them as unmeasured rather than absent. ${whatToDo(onCI)}`
	);
}

/**
 * Ask where we are calling from. Never throws and never blocks a scan for long: a scan with
 * an unknown address is still worth running, so every failure path returns `null`.
 */
export async function readEgress(fetchImpl: typeof fetch = fetch): Promise<EgressFacts | null> {
	try {
		const ctl = new AbortController();
		const t = setTimeout(() => ctl.abort(), 8000);
		const res = await fetchImpl("https://ipinfo.io/json", { signal: ctl.signal });
		clearTimeout(t);
		if (!res.ok) return null;
		const d = (await res.json()) as Record<string, unknown>;
		if (!d || typeof d.ip !== "string") return null;
		return {
			ip: d.ip,
			city: String(d.city ?? ""),
			country: String(d.country ?? ""),
			org: String(d.org ?? ""),
		};
	} catch {
		return null;
	}
}
