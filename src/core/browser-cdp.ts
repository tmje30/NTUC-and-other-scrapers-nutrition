/**
 * Drive the installed Chrome over CDP and evaluate JavaScript in a page.
 *
 * This is the generic version of what `incapsula.ts` does for one site. That module
 * exists to *mint a cookie* for Sheng Siong and then get out of the way; this one is
 * for shops whose content simply cannot be read without a browser at all:
 *
 *   - **rendering walls** — Guardian serves an identical 136,929-byte SPA shell for every
 *     URL, so there is nothing in the HTML to parse. No anti-bot, just no content.
 *   - **anti-bot walls** — Carousell's search refuses a bare fetch (Cloudflare) but renders
 *     normally in a real browser.
 *   - **auth walls** — Shopee redirects every anonymous request to
 *     `/verify/traffic/error?…&is_logged_in=false` ("Login Required"). Only a signed-in
 *     session gets through, which is what `persistProfile` is for.
 *
 * ⚠️ **This module never enters credentials.** For an auth-walled shop the user signs in
 * once, by hand, in the window this opens; the profile directory keeps that session for
 * later runs. Automating a login is out of scope on purpose — see the project rules.
 *
 * The three CDP traps from LEARNINGS (all hit in one evening on the Incapsula work) are
 * avoided here in the same ways:
 *   - the debug port is **never hardcoded** — a leftover Chrome would still hold it and
 *     `/json/list` would answer from the *stale* browser, so you would drive a window you
 *     never navigated;
 *   - killing the spawned pid does **not** kill Chrome (it re-parents), so we close over
 *     CDP first, then kill the tree, then sweep by the launch's own profile path;
 *   - a failure is remembered by the caller, never retried in a loop — one failing launch
 *     retried per search term is how 42 stray Chrome processes happened.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { mkdtempSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import WebSocket from "ws";
import { findChrome } from "./stores/incapsula.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A free TCP port, asked of the OS rather than guessed. See the trap note above. */
function freePort(): Promise<number> {
	return new Promise((res, rej) => {
		const srv = createServer();
		srv.on("error", rej);
		srv.listen(0, "127.0.0.1", () => {
			const port = (srv.address() as { port: number }).port;
			srv.close(() => res(port));
		});
	});
}

/** One CDP command on a socket, with its own timeout. */
function send(url: string, method: string, params: unknown = {}, timeoutMs = 45_000): Promise<any> {
	return new Promise((resolve_, reject) => {
		const ws = new WebSocket(url);
		const t = setTimeout(() => {
			ws.close();
			reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
		}, timeoutMs);
		ws.on("open", () => ws.send(JSON.stringify({ id: 1, method, params })));
		ws.on("message", (raw: WebSocket.RawData) => {
			const d = JSON.parse(raw.toString());
			if (d.id !== 1) return;
			clearTimeout(t);
			ws.close();
			d.error ? reject(new Error(`CDP ${method}: ${d.error.message}`)) : resolve_(d.result);
		});
		ws.on("error", (e: Error) => {
			clearTimeout(t);
			reject(e);
		});
	});
}

async function httpJson(url: string): Promise<any> {
	const res = await fetch(url);
	if (!res.ok) throw new Error(`${url} → HTTP ${res.status}`);
	return res.json();
}

export interface BrowserOptions {
	/**
	 * Keep the Chrome profile at this path instead of a throwaway temp dir, so a login
	 * survives between runs. Required for Shopee; pointless for Carousell and Guardian.
	 * Put it under `.sessions/` — that directory is gitignored precisely because what
	 * lands in it is a session credential.
	 */
	persistProfile?: string;
	/** Show the window. Headless is DETECTED by several of these sites — see incapsula.ts. */
	headed?: boolean;
	/** Milliseconds to let client-side rendering settle after load. */
	settleMs?: number;
	/**
	 * A JS expression polled until it returns truthy — read the page the moment it is
	 * ready instead of guessing how long it takes.
	 *
	 * ⚠️ **Some of these shops render, then WIPE.** Watsons was measured on 2026-08-11
	 * rendering 52 prices and 96 product links at 7–16 s, and **484 B of nothing at 22 s**:
	 * a bot check tears the results down after the fact. A fixed `settleMs` therefore has
	 * to thread a window with a failure at BOTH ends — too early is an empty shell, too
	 * late is an empty shell, and the two are indistinguishable in the output. That is
	 * exactly how this shop collected two independent "dead end, the product API never
	 * yields" verdicts while working the whole time.
	 *
	 * Polling removes the guess: as soon as products exist the page is read, so the wipe
	 * is never reached. `settleMs` becomes the give-up deadline rather than the plan.
	 */
	waitFor?: string;
	/** How often to test `waitFor`. */
	pollMs?: number;
}

export interface PageResult {
	/** Where we ended up — a redirect to a login/verify page is the interesting case. */
	url: string;
	title: string;
	/** Whatever the caller's expression returned, JSON round-tripped. */
	value: unknown;
}

/**
 * Is this page an Akamai/CDN **edge deny** rather than the site itself?
 *
 * ⚠️⚠️ **An edge deny arrives as a page, so a scraper reads it as an empty shop.**
 * Measured 2026-12-04: `https://www.watsons.com.sg/` and `/search?text=sensodyne` both
 * returned HTTP 403, ~380 bytes, `server=AkamaiGHost`, body "Access Denied … you don't
 * have permission to access … on this server" with an `errors.edgesuite.net` reference —
 * the HOMEPAGE as well as the search, to plain curl and to a real headed Chrome alike.
 * Nothing on that page matches a product selector, so the extractor returns `[]` and the
 * scan prints "no results" — the same words it prints for a shop that genuinely does not
 * stock the item.
 *
 * ⚠️⚠️ **That ambiguity hid nine dark days out of fourteen.** Counted from
 * `~/shengsiong-runner/vendor-sweep.log` on 2026-12-04: Watsons alternates between all
 * 15 of its searches returning "no results" (11-21, 11-22, 11-25, 11-27, 11-28, 11-29,
 * 12-01, 12-03, 12-04) and all 9 of them finding products (11-23, 11-24, 11-26, 11-30,
 * 12-02). Every dark day looked exactly like five rows whose shop was out of stock, and
 * nothing in the log or the morning digest said otherwise.
 *
 * ⚠️ **On 12-04 the observed cause was this laptop's own egress, not Watsons.**
 * `npm run vendor-probe -- --only watsons` reported the call leaving from
 * 173.239.201.141 · London, GB · AS212238 Datacamp Limited — a datacenter/VPN range,
 * which Akamai denies outright, and which Carousell refuses on country as well (3 of its
 * searches failed in the same run). A VPN left on is therefore the FIRST thing to check,
 * and `vendor-probe` is what prints the address. That it also explains the earlier dark
 * days is an inference — only 12-04 was measured.
 *
 * The deny page's `<title>` is the signal, and it is already in `PageResult` — no extra
 * round trip. Callers that get `[]` should ask this before reporting an empty search,
 * and THROW on a non-null answer so the scan prints `✗ failed:` instead.
 *
 * ⚠️ An address-based deny is not a bot score: a headed window, a warmed profile or
 * cookies cannot talk it round (the same conclusion `vendor-probe.ts` reached for
 * FairPrice). Only the address changes the answer.
 */
export function edgeDenyReason(
	res: { url: string; title: string },
	/** The shop's name, so the thrown message reads as a sentence in the scan log. */
	shop = "the site",
): string | null {
	const title = (res.title || "").trim();
	/**
	 * ⚠️ **Anchored at BOTH ends, and a test is why.** The first version of this matched
	 * any title STARTING with the deny words, which reported a shop page for black rice —
	 * `"Forbidden Rice 1kg | Watsons Singapore"` — as a CDN block. That is the expensive
	 * direction to be wrong in: a false deny blames the network for an empty search and
	 * nobody looks at the search term. Each pattern below is the whole title the product
	 * actually serves, with only the part it appends left open.
	 */
	const DENY_TITLES = [
		/^access denied$/i, // Akamai's edge deny — what Watsons serves, verbatim
		/^(\d{3} )?forbidden$/i, // a bare origin or CDN 403 page
		/^request unsuccessful\./i, // Imperva/Incapsula, which appends an incident id
		/^attention required! \|/i, // Cloudflare's block page
	];
	if (!DENY_TITLES.some((re) => re.test(title))) return null;
	return (
		`${shop} refused us at the CDN edge — it served "${title}" instead of the page ` +
		`(${res.url}). This is NOT an empty search result and NOT this item missing: the ` +
		`address is blocked, so every page of the site answers the same way. CHECK FIRST ` +
		`WHETHER A VPN IS ON — Akamai denies datacenter ranges outright, and on 2026-12-04 ` +
		`this was a London VPN exit on the scanning laptop. \`npm run vendor-probe -- ` +
		`"anything" --only watsons\` prints the address the call leaves from. A headed ` +
		`window and cookies cannot fix an address-based deny; only the address can.`
	);
}

/**
 * Open `url` in a real Chrome and evaluate `expression` in the page.
 *
 * `expression` is a STRING evaluated in the page context — it closes over nothing from
 * here, exactly like the `world: "MAIN"` injection in the Chrome extension. Return a
 * JSON-serialisable value from it.
 */
export async function evaluateInPage(
	url: string,
	expression: string,
	opts: BrowserOptions = {},
): Promise<PageResult> {
	const chrome = findChrome();
	if (!chrome) throw new Error("no Chrome found (set CHROME_PATH)");

	const port = await freePort();
	let profile: string;
	if (opts.persistProfile) {
		profile = resolve(opts.persistProfile);
		if (!existsSync(profile)) mkdirSync(profile, { recursive: true });
	} else {
		profile = mkdtempSync(join(tmpdir(), "probe-"));
	}

	/**
	 * ⚠️ **Headed does not have to mean "on the user's screen", and this is the whole
	 * point of the flags below.** Watsons and iHerb detect `--headless=new`, so those
	 * shops must run a real headed Chrome — but the window was pinned to `0,0`, which
	 * is the most visible corner of the desktop. Once the sweep runs unattended every
	 * morning that is a window appearing over whatever the user is doing.
	 *
	 * Off-screen keeps a genuinely headed browser and moves the window out of sight.
	 *
	 * ⚠️ **EXCEPT when a profile is persisted**, which is the `--login` tier: there the
	 * user signs in BY HAND in this window, so hiding it makes the feature impossible.
	 * That is the only caller that sets `persistProfile` (`vendor-probe.ts:595`).
	 */
	const hideWindow = opts.headed === true && !opts.persistProfile;

	const args = [
		`--remote-debugging-port=${port}`,
		`--user-data-dir=${profile}`,
		"--no-first-run",
		"--no-default-browser-check",
		"--disable-features=Translate",
		"--window-size=1280,900",
		hideWindow ? "--window-position=-32000,-32000" : "--window-position=0,0",
		/**
		 * ⚠️ **These three are NOT optional once the window is off-screen, and Watsons is
		 * why.** Chrome throttles timers and rendering in windows it believes are
		 * occluded or backgrounded. Watsons depends on a timing window that fails at
		 * BOTH ends — nothing at 4 s, 52 prices at 7–16 s, wiped to 484 B at 22 s — so
		 * a throttled renderer can miss it entirely and return the empty shell, which
		 * is indistinguishable from bot detection and is exactly how that shop already
		 * collected two false "dead end" verdicts.
		 *
		 * Harmless when the window is visible or headless, so they are set unconditionally
		 * rather than paired with `hideWindow` — a flag that only applies in one mode is
		 * a flag someone will forget to carry when the modes change.
		 */
		"--disable-backgrounding-occluded-windows",
		"--disable-renderer-backgrounding",
		"--disable-background-timer-throttling",
	];
	if (!opts.headed) args.push("--headless=new");

	let proc: ChildProcess | undefined;
	let browserWs: string | null = null;
	try {
		proc = spawn(chrome, args, { stdio: "ignore", detached: false });

		// Poll for the debugger rather than sleeping a fixed time — a cold profile is slow.
		let version: any = null;
		for (let i = 0; i < 60; i++) {
			try {
				version = await httpJson(`http://127.0.0.1:${port}/json/version`);
				break;
			} catch {
				await sleep(250);
			}
		}
		if (!version) throw new Error("Chrome never opened its debugger port");
		browserWs = version.webSocketDebuggerUrl ?? null;

		const target = await send(browserWs!, "Target.createTarget", { url: "about:blank" });
		const targets: any[] = await httpJson(`http://127.0.0.1:${port}/json/list`);
		const page = targets.find((t) => t.id === target.targetId);
		if (!page?.webSocketDebuggerUrl) throw new Error("could not attach to the new tab");
		const ws = page.webSocketDebuggerUrl;

		await send(ws, "Page.enable");
		await send(ws, "Page.navigate", { url });

		const read = async (expr: string) =>
			(await send(ws, "Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true }))
				?.result?.value;

		const deadline = opts.settleMs ?? 6000;
		if (opts.waitFor) {
			// Poll to the deadline, then read regardless — a timeout still returns whatever
			// is on the page, because "we waited and it never appeared" is a RESULT the
			// caller needs to see and diagnose, not an exception to swallow.
			const poll = opts.pollMs ?? 500;
			const until = Date.now() + deadline;
			while (Date.now() < until) {
				try {
					if (await read(opts.waitFor)) break;
				} catch {
					// A page mid-navigation throws; that is not a failure, just "not yet".
				}
				await sleep(poll);
			}
		} else {
			await sleep(deadline);
		}

		return {
			url: String(await read("location.href")),
			title: String(await read("document.title")),
			value: await read(expression),
		};
	} finally {
		// Close over CDP FIRST — killing the pid alone leaves a re-parented browser running.
		try {
			if (browserWs) await send(browserWs, "Browser.close", {}, 8000);
		} catch {
			/* already gone */
		}
		try {
			proc?.kill();
		} catch {
			/* already gone */
		}
	}
}
