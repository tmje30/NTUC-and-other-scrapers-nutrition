/**
 * The address check that should have caught nine dark Watsons days.
 *
 * ⚠️ The two cases that matter most here are the ones that must STAY QUIET: the user's own
 * home connection (`AS4773 MobileOne Ltd. … Singapore`), which an earlier brand-name match
 * flagged as a datacenter, and a failed lookup. A false alarm tells the user to distrust the
 * one result that is real, and sends them to their VPN settings over a DNS blip.
 */
import { describe, check, eq } from "./harness.js";
import { classifyEgress, egressAlarm, egressNote, readEgress, COUNTRY_SENSITIVE } from "../core/egress.js";
import { calledFromHere, ROUTES } from "../core/vendor-scan.js";

describe("egress — the address a scan calls from");

const SG_HOME = { ip: "116.87.1.1", city: "Singapore", country: "SG", org: "AS4773 MobileOne Ltd. Mobile/Internet Service Provider Singapore" };
const LONDON_VPN = { ip: "173.239.201.141", city: "London", country: "GB", org: "AS212238 Datacamp Limited" };
const SG_CLOUD = { ip: "104.28.1.1", city: "Singapore", country: "SG", org: "AS13335 Cloudflare, Inc." };

// ── the one-line summary ────────────────────────────────────────────────────────────
check("the user's own home line is NOT called a datacenter", !classifyEgress(SG_HOME).hosting);
check("…and says so out loud", classifyEgress(SG_HOME).line.includes("residential/ISP"));
check("a VPN exit is flagged", classifyEgress(LONDON_VPN).hosting);
check("…and the line names the city and the org", /London, GB · AS212238 Datacamp/.test(classifyEgress(LONDON_VPN).line));
check("…and warns a 403 may say nothing about the shop", /may say nothing about the shop/.test(classifyEgress(LONDON_VPN).line));

// ── the alarm ───────────────────────────────────────────────────────────────────────
const scope = ["NTUC", "Watsons", "Carousell", "Guardian"];

check("a foreign address alarms when a country-sensitive shop is in scope", egressAlarm(LONDON_VPN, scope) !== null);
const alarm = egressAlarm(LONDON_VPN, scope) ?? "";
check("…naming the country it is actually calling from", alarm.includes("LONDON, GB"));
check("…and listing only the shops that care", alarm.includes("Watsons") && alarm.includes("Carousell") && !alarm.includes("Guardian"));
check("…and citing the measurement for each", alarm.includes("errors.edgesuite.net"));
check("…and telling the reader NOT to blame the search term", /search term being wrong/.test(alarm));

check("home is silent", egressAlarm(SG_HOME, scope) === null);
check("a SINGAPORE datacenter is silent too", egressAlarm(SG_CLOUD, scope) === null);
check("…which is the point: the SIN colo is a measured-good address", !/⚠️/.test(egressAlarm(SG_CLOUD, scope) ?? ""));
check("a failed lookup is NOT an alarm", egressAlarm(null, scope) === null);
check("abroad with no country-sensitive shop in scope is silent", egressAlarm(LONDON_VPN, ["NTUC", "Guardian"]) === null);

// ── the Telegram line ───────────────────────────────────────────────────────────────
const note = egressNote(LONDON_VPN, scope) ?? "";
check("the message says where it ran from", note.includes("London, GB"));
check("…frames the gap as unmeasured, not absent", note.includes("unmeasured"));
check("…and is one line, not the console block", !note.includes("\n"));
check("no message when the address is fine", egressNote(SG_HOME, scope) === null);

// ── the false alarm of 2026-12-04 ───────────────────────────────────────────────────
// ⚠️⚠️ The morning after the alarm shipped, the cloud sweep told the user their scan ran
// from Dulles Town Center and that Sheng Siong might be unmeasured — from a runner that
// sends Sheng Siong through `ss-worker` in Singapore and had not called it once. These
// pin the two halves of that fix: who is actually dialled, and what advice makes sense
// on a machine with no VPN.
const DULLES = { ip: "20.9.1.1", city: "Dulles Town Center", country: "US", org: "AS8075 Microsoft Corporation" };
check("the cloud sweep's own scope, minus the Worker-routed shops, is silent", egressAlarm(DULLES, ["NTUC", "Guardian", "My Protein"]) === null);
check("…and silent for the Telegram line too", egressNote(DULLES, ["NTUC", "Guardian", "My Protein"]) === null);
check("a shop this process really does dial still alarms from Dulles", egressAlarm(DULLES, ["Watsons"]) !== null);

check("on CI the advice does not send anyone to a VPN switch that is not there", !/Check whether a VPN is on/.test(egressAlarm(DULLES, ["Watsons"], true) ?? "x"));
check("…it points at the Singapore transport instead", /ss-worker/.test(egressAlarm(DULLES, ["Watsons"], true) ?? ""));
check("off CI the VPN is still the first thing to check", /Check whether a VPN is on/.test(egressAlarm(LONDON_VPN, ["Watsons"], false) ?? ""));

eq("one shop reads as singular", /Watsons answers by country/.test(egressNote(DULLES, ["Watsons"], false) ?? ""), true);
eq("two shops read as plural", /Watsons, Carousell answer by country/.test(egressNote(DULLES, ["Watsons", "Carousell"], false) ?? ""), true);

// ── who this process actually dials ─────────────────────────────────────────────────
// ⚠️ The filter that keeps the alarm honest. Carousell is NEVER ours — it goes through
// `ss-worker` whatever the env — and Sheng Siong is ours only on `SHENGSIONG_LIVE=1`.
const ALL = ROUTES.map((r) => r.option);
const withEnv = (env: Record<string, string | undefined>, fn: () => void) => {
	const before = { ...process.env };
	Object.assign(process.env, env);
	try { fn(); } finally { for (const k of Object.keys(env)) { if (before[k] === undefined) delete process.env[k]; else process.env[k] = before[k]; } }
};

withEnv({ SHENGSIONG_VIA_WORKER: "1", SHENGSIONG_LIVE: undefined }, () => {
	const ours = calledFromHere(ALL);
	check("the cloud sweep does not claim Sheng Siong as its own call", !ours.includes("Sheng Siong"));
	check("…nor Carousell, ever", !ours.includes("Carousell"));
	check("…but Watsons and NTUC are ours", ours.includes("Watsons") && ours.includes("NTUC"));
	check("…so a US runner says nothing at all about the cloud shops", egressAlarm(DULLES, calledFromHere(["NTUC", "Sheng Siong", "Guardian", "My Protein", "Carousell"])) === null);
});

withEnv({ SHENGSIONG_VIA_WORKER: undefined, SHENGSIONG_LIVE: "1" }, () => {
	check("on the live DDP path Sheng Siong IS our own call", calledFromHere(ALL).includes("Sheng Siong"));
});

withEnv({ SHENGSIONG_VIA_WORKER: undefined, SHENGSIONG_LIVE: undefined }, () => {
	check("reading the committed file is not our call either", !calledFromHere(ALL).includes("Sheng Siong"));
});

// ── the table itself ────────────────────────────────────────────────────────────────
check("every country-sensitive shop carries its evidence", Object.values(COUNTRY_SENSITIVE).every((w) => /Measured \d{4}-\d{2}-\d{2}/.test(w)));
check("the three measured shops are listed", ["Watsons", "Carousell", "Sheng Siong"].every((s) => s in COUNTRY_SENSITIVE));

// ── the lookup ──────────────────────────────────────────────────────────────────────
// ⚠️ A stub, because a test must not depend on the network — and because the shape of a
// bad response is the part worth pinning. A scan with an unknown address still runs.
await (async () => {
	const ok = await readEgress((async () => new Response(JSON.stringify({ ip: "1.2.3.4", city: "Singapore", country: "SG", org: "AS1 X" }), { status: 200 })) as unknown as typeof fetch);
	eq("a good response is parsed", ok?.country, "SG");

	const dead = await readEgress((async () => { throw new Error("ENOTFOUND"); }) as unknown as typeof fetch);
	check("a thrown lookup yields null, not a crash", dead === null);

	const http500 = await readEgress((async () => new Response("nope", { status: 500 })) as unknown as typeof fetch);
	check("a 500 yields null", http500 === null);

	const junk = await readEgress((async () => new Response(JSON.stringify({ hello: "world" }), { status: 200 })) as unknown as typeof fetch);
	check("a response with no ip yields null", junk === null);
})();
