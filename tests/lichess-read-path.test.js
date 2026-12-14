"use strict";
// Lichess read-path regression tests (v11.9.2) — guard the bugs that made
// LIVE games (12-char GameFullId URLs) impossible to drive while vs-computer
// games (8-char URLs) worked fine:
//
//   1. lichess routes a player's game page through the 12-char FullId, but
//      /game/export/ only matches \w{8} — the export request must ALWAYS
//      carry the first 8 chars of the page id.
//   2. player round sockets live at /play/{gameId}{playerId}/v6 — there is
//      no "/socket" suffix (the old matcher only ever hit the fallback).
//   3. a failed export must bootstrap from the board DOM instead of leaving
//      the adapter (status/fen/color) empty forever.
//
//   node tests/lichess-read-path.test.js

const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { extractBalanced } = require("./lib/extract");

const src = fs.readFileSync(path.join(__dirname, "..", "chess-ai-bot.user.js"), "utf8");

let failures = 0;
function check(name, got, want) {
    if (got === want) console.log("  PASS  " + name);
    else {
        failures++;
        console.error(
            "  FAIL  " + name + "\n        got:  " + JSON.stringify(got) + "\n        want: " + JSON.stringify(want),
        );
    }
}

// ── Evaluate the real Lichess object literal in a sandbox ─────────────────
const anchor = src.indexOf("const Lichess = {");
if (anchor === -1) {
    console.error("FAIL  could not find the Lichess object");
    process.exit(1);
}
const brace = src.indexOf("{", anchor);
const sandbox = {
    location: { pathname: "/" },
    document: { querySelector: () => null },
    console: console,
    checkAndAnalyze: () => {
        sandbox.__analyzed = true;
    },
};
let Lichess;
try {
    Lichess = vm.runInNewContext("(" + extractBalanced(src, brace) + ")", sandbox);
} catch (e) {
    console.error("FAIL  could not evaluate the Lichess object:", e.message);
    process.exit(1);
}

// ── gameIdFromUrl(): every page-URL form, 8- and 12-char ids ──────────────
const urlCases = [
    ["/game/r97K4Zr3I6i0", "r97K4Zr3I6i0", "live game page (12-char FullId)"],
    ["/game/r97K4Zr3I6i0/white", "r97K4Zr3I6i0", "live game page with color segment"],
    ["/game/r97K4Zr3I6i0/black", "r97K4Zr3I6i0", "live game page, black orientation"],
    ["/game/kH1p9xPN", "kH1p9xPN", "legacy 8-char game page"],
    ["/game/kH1p9xPN/white", "kH1p9xPN", "legacy 8-char (vs-computer) with color segment"],
    ["/W7RWWLKAYslD", "W7RWWLKAYslD", "12-char root URL"],
    ["/kH1p9xPN", "kH1p9xPN", "8-char root URL"],
    ["/game/r97K4Zr3I6i0/analysis", null, "analysis sub-page is not a game"],
    ["/analysis", null, "lichess analysis page (8-char route word, manipulable board)"],
    ["/training", null, "puzzle page (8-char route word, manipulable board)"],
    ["/practice", null, "practice page (8-char route word, manipulable board)"],
    ["/tournament", null, "tournament listing (10-char route word)"],
];
for (const [pathname, want, label] of urlCases) {
    sandbox.location.pathname = pathname;
    check("gameIdFromUrl: " + label, Lichess.gameIdFromUrl(), want);
}

// ── export must use the 8-char id, never the raw page id ──────────────────
check(
    "export request truncates to the 8-char game id",
    /const exportId = id\.slice\(0, 8\);/.test(src) &&
        /PAGE\.fetch\(`\/game\/export\/\$\{exportId\}\?moves=true`/.test(src),
    true,
);
check("export request never sends the raw page id", /PAGE\.fetch\(`\/game\/export\/\$\{id\}/.test(src), false);

// ── failed export must bootstrap from the DOM, never wedge ────────────────
check(
    "async poll failure bootstraps from the DOM",
    /this\._bootstrapFromDOM\(\);\s*\n\s*finish\(3000\);/.test(src),
    true,
);
check(
    "synchronous fetch throw also bootstraps",
    src.includes("} catch (e) { this._bootstrapFromDOM(); finish(3000); }"),
    true,
);

// ── _bootstrapFromDOM(): behavioural test on a mocked chessground board ───
// Board state: after 1.e4 (white pawn e2→e4, last-move squares e2 + e4).
const SQ = 10; // 80px board / 8
const BACK = ["rook", "knight", "bishop", "queen", "king", "bishop", "knight", "rook"];
function mkPiece(cls, file, rank) {
    return {
        className: cls,
        getAttribute: (name) =>
            name === "style" ? "transform: translate(" + file * SQ + "px, " + (8 - rank) * SQ + "px);" : null,
    };
}
const pieces = [];
for (let f = 0; f < 8; f++) {
    pieces.push(mkPiece("white " + BACK[f], f, 1));
    if (f !== 4) pieces.push(mkPiece("white pawn", f, 2));
    pieces.push(mkPiece("black " + BACK[f], f, 8));
    pieces.push(mkPiece("black pawn", f, 7));
}
pieces.push(mkPiece("white pawn", 4, 4));
const lastMoves = [mkPiece("square last-move", 4, 2), mkPiece("square last-move", 4, 4)];
function mockDoc(manipulable) {
    const board = {
        querySelectorAll: (sel) => (sel === "piece" ? pieces : sel === "square.last-move" ? lastMoves : []),
        getBoundingClientRect: () => ({ width: 8 * SQ }),
    };
    const wrap = { className: "cg-wrap orientation-white" + (manipulable ? " manipulable" : "") };
    return {
        querySelector: (sel) => {
            if (sel === ".cg-wrap.manipulable") return manipulable ? wrap : null;
            if (sel === ".cg-wrap") return wrap;
            if (sel === "cg-board") return board;
            return null;
        },
    };
}

sandbox.document = mockDoc(true);
sandbox.__analyzed = false;
const built = Lichess._bootstrapFromDOM();
check(
    "bootstrap builds the FEN from the DOM",
    Lichess._fen,
    "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1",
);
check("bootstrap marks the game started", Lichess._status, "started");
check("bootstrap resolves our color from board orientation", Lichess._myColor, "white");
check("bootstrap kicks analysis", sandbox.__analyzed, true);
check("bootstrap reports success", built, true);

// Spectators (no manipulable board) must never be driven.
Lichess._fen = null;
Lichess._status = "loading";
Lichess._myColor = null;
sandbox.__analyzed = false;
sandbox.document = mockDoc(false);
check("spectator bootstrap is a no-op", Lichess._bootstrapFromDOM(), false);
check("spectator keeps status untouched", Lichess._status, "loading");
check("spectator keeps FEN empty", Lichess._fen, null);
check("spectator never kicks analysis", sandbox.__analyzed, false);

// ── sendMove(): match /play/{gameId}{playerId}/v6 by id, 8- or 12-char ───
function mkSock(url) {
    return {
        url,
        readyState: 1,
        sent: null,
        send(d) {
            this.sent = d;
        },
    };
}
function resetSend(id, socks) {
    Lichess._gameId = id;
    Lichess._socks = socks;
    Lichess._sentUci = "";
    Lichess._sentAt = 0;
    Lichess._ack = 90000;
}

const s12 = mkSock("wss://socket.lichess.org/play/r97K4Zr3I6i0/v6");
resetSend("r97K4Zr3I6i0", [s12]);
check("sendMove finds the live-game socket (full 12-char id)", Lichess.sendMove("e2e4"), true);
check("sendMove payload is the exact site frame", s12.sent, JSON.stringify({ t: "move", d: { u: "e2e4", a: 90001 } }));

const s8 = mkSock("wss://socket.lichess.org/play/kH1p9xPNab12/v6");
resetSend("kH1p9xPN", [s8]);
check("sendMove matches an 8-char page id (vs-computer games)", Lichess.sendMove("d2d4"), true);

resetSend("r97K4Zr3I6i0", []);
check("sendMove reports failure when no socket is captured", Lichess.sendMove("e2e4"), false);
check('no legacy "/socket" suffix matcher remains', /\+ "\/socket"/.test(src), false);

// ── socket capture (the 11.9.2 "no round socket captured yet" bug) ────────
// The probes only ADD to the shared registry; _socks must be re-synced from
// it (init used to be the only sync point — i.e. before the round socket had
// sent its first keepalive ping — so sendMove never found a socket).
class FakeWS {
    constructor(url) {
        this.url = url;
        this.readyState = 1;
        this.sent = [];
    }
    send(d) {
        this.sent.push(d);
    }
}
sandbox.PAGE = { WebSocket: FakeWS };
Lichess._socks = [];

// (1) A socket that already existed BEFORE the patch (the real-world case:
// the site creates it during page boot, the bot loads at document-idle).
const pre = new FakeWS("wss://socket.lichess.org/play/FY4ABNVTMub4/v6");
Lichess.patchSockets(); // probes installed; registry still empty
pre.send("p"); // lichess keepalive ping → send probe captures it
resetSend("FY4ABNVTMub4", Lichess._socks);
check("pre-existing round socket captured by the ping probe", sandbox.PAGE.__sfLichSocks.includes(pre), true);
check("capture is adopted on the next sendMove (no init re-run)", Lichess.sendMove("e2e4"), true);
check(
    "captured socket received the move frame",
    pre.sent.includes(JSON.stringify({ t: "move", d: { u: "e2e4", a: 90001 } })),
    true,
);

// (2) Sockets created AFTER the patch are captured at construction.
const constructed = new sandbox.PAGE.WebSocket("wss://socket.lichess.org/play/NEWGAME1234/v6");
check("constructor proxy registers new sockets immediately", sandbox.PAGE.__sfLichSocks.includes(constructed), true);
check("constructor proxy still returns a real WebSocket (instanceof holds)", constructed instanceof FakeWS, true);

// (3) Spectator (/watch/) sockets must never be adopted or driven.
const watcher = new sandbox.PAGE.WebSocket("wss://socket.lichess.org/watch/FY4ABNVT/white/v6");
Lichess._socks = [];
Lichess._syncSockets();
check("spectator /watch/ socket is never adopted", Lichess._socks.includes(watcher), false);
check("round socket is adopted by _syncSockets", Lichess._socks.includes(pre), true);

// (4) Patching is idempotent (sibling instances / repeated calls).
const wrapped = sandbox.PAGE.WebSocket;
Lichess.patchSockets();
check("patchSockets is idempotent (no double-wrapping)", sandbox.PAGE.WebSocket === wrapped, true);

// (5) Self-healing capture: if another script replaces PAGE.WebSocket AFTER
// the patch (a lichess analyzer extension, a stale instance), the next sync
// must re-wrap the replacement — this exact blind spot once lasted a whole
// game ("round socket not captured yet" with a healthy socket).
class HijackWS {
    constructor(url) {
        this.url = url;
        this.readyState = 1;
        this.sent = [];
    }
    send(d) {
        this.sent.push(d);
    }
}
sandbox.PAGE.WebSocket = HijackWS;
Lichess._socks = [];
Lichess._syncSockets();
check("hijacked constructor is re-wrapped on the next sync", sandbox.PAGE.WebSocket !== HijackWS, true);
check(
    "the re-wrap is a real proxy (construct still yields the socket)",
    (() => {
        try {
            return new HijackWS("wss://socket.lichess.org/play/X/v6") instanceof HijackWS;
        } catch (e) {
            return false;
        }
    })(),
    true,
);
const healed = new sandbox.PAGE.WebSocket("wss://socket.lichess.org/play/HEAL1234abcd/v6");
check("sockets built through the healed constructor are registered", sandbox.PAGE.__sfLichSocks.includes(healed), true);
resetSend("HEAL1234abcd", [healed]);
check("sendMove works again after the self-heal", Lichess.sendMove("d2d4"), true);

// (6) Pre-existing hijack sockets: the send probe is re-armed on the CURRENT
// prototype too, so a socket that escaped the constructor stays capturable.
const rogue = new HijackWS("wss://socket.lichess.org/play/ROGUE5678efgh/v6");
sandbox.PAGE.__sfLichSocks.length = 0; // pretend it was never registered
rogue.send("p"); // its next ping must register it
check("a rogue socket is captured by the re-armed send probe", sandbox.PAGE.__sfLichSocks.includes(rogue), true);
resetSend("ROGUE5678efgh", [rogue]);
check("sendMove reaches the rogue socket after capture", Lichess.sendMove("e2e4"), true);

check("capture instruments self-verify every sync", src.includes("PAGE.__sfProxySf11 !== cur"), true);
check("capture diagnostics are emitted after repeated misses", src.includes("capture diagnostics — ctorProxy="), true);

check(
    "poll ticks re-sync sockets from the registry",
    /this\._syncSockets\(\);   \/\/ the round socket may have been captured/.test(src),
    true,
);
check(
    "sendMove re-syncs sockets before searching",
    /this\._syncSockets\(\);   \/\/ adopt anything captured since the last tick/.test(src),
    true,
);
check(
    "engine load defers on WASM-blocked lichess pages (CSP gate)",
    src.includes("this page's CSP blocks WASM (no unsafe-eval)") &&
        /cspMeta && !\/unsafe-eval\/\.test\(cspMeta\.content\)/.test(src),
    true,
);
check(
    "per-info UI work is throttled (8Hz panel/overlay refresh)",
    src.includes("state._lastInfoUiAt") && src.includes("if (uiDue) updateUI();"),
    true,
);

// ── background-tab immunity (v11.9.4) ─────────────────────────────────────
// Hidden tabs get their MAIN-THREAD timers clamped (down to once/minute under
// intensive throttling) — the poll chain, auto-move, glance delay and send
// retries must all run on worker timers, or alt-tabbing stalls the bot.
check(
    "poll chain uses a background-safe timer",
    src.includes("this._pollTimer = BgTimers.setTimeout(() => this._poll(), ms);"),
    true,
);
check(
    "auto-move + glance delay + send retry use background-safe timers",
    src.includes("state.pendingAutoMoveTimeout = BgTimers.setTimeout(") &&
        src.includes("state.pendingAnalysis = BgTimers.setTimeout(") &&
        /BgTimers\.setTimeout\(\(\) => \{ try \{ playMove\(move, analyzedFEN\); \} catch \(e\) \{ \} \}, 1200\);/.test(
            src,
        ),
    true,
);
check(
    "BgTimers declares a plain-setTimeout fallback",
    src.includes("const BgTimers = (() => {") && src.includes("repeat ? setInterval(fn, ms) : setTimeout(fn, ms)"),
    true,
);
check(
    "visibility return kicks the pipeline immediately",
    src.includes('document.addEventListener("visibilitychange"') &&
        /if \(document\.visibilityState !== "visible"\) return;/.test(src),
    true,
);
check(
    "background suppresses humanizer delays (glance + book)",
    /const glanceMs = \(settings\.bulletMode \|\| document\.hidden\) \? 0 : getRandomInt\(400, 1200\);/.test(src) &&
        src.includes("if (document.hidden) bookDelay = 0;"),
    true,
);

// ── analysis watchdog (v11.9.4): never wedge until a manual Analyze click ──
check(
    "engine output recency is tracked for the watchdog",
    src.includes("state.lastEngineOutputAt = performance.now();"),
    true,
);
check(
    "watchdog resets a silent search and restarts a dead worker",
    src.includes("analysis watchdog: no engine output for") && src.includes("analysis watchdog: engine silent for"),
    true,
);
check(
    "move frames re-open the analyze dedupe unconditionally",
    src.includes('try { state.lastSanitizedBoardFEN = ""; } catch (e) { }'),
    true,
);
check(
    "playMove retries lichess sends while the socket is pending",
    /state\._lichessSendRetries/.test(src) &&
        /setTimeout\(\(\) => \{ try \{ playMove\(move, analyzedFEN\); \} catch \(e\) \{ \} \}, 1200\);/.test(src),
    true,
);

console.log(
    "\n" + (failures ? failures + " lichess read-path check(s) FAILED" : "All lichess read-path checks passed"),
);
process.exit(failures ? 1 : 0);
