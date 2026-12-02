// Strength sheet smoke test. Needs node 22+ and google-chrome, nothing else:
//   node test_strength.mjs [screenshot.png]
// Serves the repo, drives index.html in headless Chrome over the DevTools
// protocol, and fails loudly if the set log, rest timer or fight-round
// handoff breaks.
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const root = dirname(fileURLToPath(import.meta.url));
const port = 8200 + Math.floor(Math.random() * 500);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const server = spawn("python3", ["-m", "http.server", String(port), "--bind", "127.0.0.1"], { cwd: root, stdio: "ignore" });
const chrome = spawn("google-chrome", ["--headless=new", "--remote-debugging-port=0", "--no-first-run",
  "--autoplay-policy=no-user-gesture-required", `--user-data-dir=${mkdtempSync(join(tmpdir(), "cf-"))}`, "about:blank"],
  { stdio: ["ignore", "ignore", "pipe"] });
const stop = () => { server.kill(); chrome.kill(); };
process.on("exit", stop);

const wsBase = await new Promise((res, rej) => {
  let buf = "";
  chrome.stderr.on("data", d => { buf += d; const m = buf.match(/ws:\/\/[^\s]+/); if (m) res(m[0]); });
  setTimeout(() => rej(new Error("chrome did not start")), 15000);
});
const devPort = new URL(wsBase).port;
const target = (await (await fetch(`http://127.0.0.1:${devPort}/json`)).json()).find(t => t.type === "page");
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise(r => ws.addEventListener("open", r));
let seq = 0; const waiting = new Map(), errors = [];
ws.addEventListener("message", e => {
  const m = JSON.parse(e.data);
  if (m.id && waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); }
  if (m.method === "Runtime.exceptionThrown") errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
});
const cdp = (method, params = {}) => new Promise(r => { const id = ++seq; waiting.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
const js = async expr => {
  const r = await cdp("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.result.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || expr);
  return r.result.result.value;
};
const load = async () => {
  await cdp("Page.navigate", { url: `http://127.0.0.1:${port}/index.html` });
  for (let i = 0; i < 50 && !(await js(`!!document.querySelector("#workoutGrid [data-sc]")`).catch(() => false)); i++) await sleep(100);
  // a movable clock: the app reads Date.now() for every timer
  await js(`(()=>{ const real=Date.now.bind(Date); let off=0; Date.now=()=>real()+off; window.adv=s=>{off+=s*1000}; })()`);
};
const openSheet = () => js(`document.querySelector("#workoutGrid [data-sc]").click()`);
const type = (sel, v) => js(`(()=>{ const el=document.querySelector('${sel}'); el.value='${v}'; el.dispatchEvent(new Event("input",{bubbles:true})); })()`);
const text = sel => js(`document.querySelector('${sel}').textContent`);
const stats = () => js(`JSON.parse(localStorage.getItem("coachfred.stats"))`);

await cdp("Runtime.enable"); await cdp("Page.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: 375, height: 760, deviceScaleFactor: 2, mobile: true });
await load();
// skip the first-run sound check and tour
await js(`localStorage.setItem("coachfred.audioOk","1"); localStorage.setItem("coachfred.tutSeen","1")`);
await load();

// the sheet opens with the whole plan: 8 lifts x 3 rounds + 4 lifts x 2 rounds, 2 boxes a set
await openSheet();
assert.equal(await js(`document.getElementById("scSheet").classList.contains("open")`), true);
assert.equal(await js(`document.querySelectorAll("#scBody [data-ex]").length`), 64);
assert.equal(await js(`document.querySelector('[data-ex="goblet"][data-k="w"]').value`), "20");
assert.equal(await js(`document.getElementById("scBody").scrollWidth <= document.getElementById("scBody").clientWidth`), true, "no sideways scroll at phone width");

// log a set, tick the round: 60-90s rest window, then the bar clears itself
await type('[data-ex="goblet"][data-i="0"][data-k="w"]', "22.5");
await js(`document.querySelector('[data-tick="0.0"][data-i="0"]').click()`);
assert.equal(await text("#scBarClock"), "1:30");
assert.equal(await text("#scBarLbl"), "Rest");
if (process.argv[2]) {
  await js(`document.querySelector(".sc-pair").scrollIntoView()`); await sleep(500);   // let the sheet finish sliding up
  writeFileSync(process.argv[2], Buffer.from((await cdp("Page.captureScreenshot", { format: "png" })).result.data, "base64"));
}
await js(`adv(61)`); await sleep(400);
assert.equal(await text("#scBarLbl"), "Go when ready");
await js(`adv(30)`); await sleep(400);
assert.equal(await js(`document.getElementById("scBar").classList.contains("show")`), false);

// a reload mid-session keeps the draft
await load();
assert.match(await text("#workoutGrid [data-sc] .sub"), /in progress/);
await openSheet();
assert.equal(await js(`document.querySelector('[data-ex="goblet"][data-i="0"][data-k="w"]').value`), "22.5");
assert.equal(await js(`document.querySelector('[data-tick="0.0"][data-i="0"]').classList.contains("done")`), true);
assert.equal(await js(`document.querySelector('[data-ex="goblet"][data-i="0"][data-k="w"]').classList.contains("done")`), true);

// missing kit: the slot swaps to its stand-in lift, which logs under its own id
assert.equal(await js(`document.querySelector('[data-ex="pulldown"][data-k="w"]').value`), "", "no first guess for the cable stack");
await js(`document.querySelector('[data-swap="pulldown"]').click()`);
assert.equal(await js(`document.querySelector('[data-ex="pullover"][data-k="w"]').value`), "14");
assert.equal(await js(`!!document.querySelector('[data-ex="pulldown"]')`), false);
assert.match(await text('[data-swap="pulldown"]'), /Back to Lat pulldown/);
await js(`document.querySelector('[data-tick="0.1"][data-i="0"]').click(); document.getElementById("scBarSkip").click()`);

// finish: the ticked round is logged for both lifts, and seeds next time's boxes
await js(`document.querySelector('[data-act="finish"]').click()`);
assert.match(await text("#scStatus"), /Logged 6 sets/);
let s = await stats();
assert.deepEqual(s.lifts[0].sets, { pushpress: [[14, 6]], goblet: [[22.5, 8]], row: [[20, 8]], rdl: [[20, 8]], bench: [[16, 10]], pullover: [[14, 10]] });
assert.equal(s.history[0].lift.sets, 6);
assert.equal(s.sessions, 1);
assert.equal(await js(`document.querySelector('[data-ex="goblet"][data-i="2"][data-k="w"]').value`), "22.5");
assert.match(await text("#scBody"), /last \(Today[^)]*\): 22\.5 kg × 8/);
assert.equal(await js(`!!document.querySelector('[data-ex="pulldown"]')`), true, "the swap is per session");
assert.equal(await js(`localStorage.getItem("coachfred.sc")`), "");

// nothing ticked: refuse to log an empty session
await js(`document.querySelector('[data-act="finish"]').click()`);
assert.match(await text("#scStatus"), /Tick off a round first/);

// fight rounds run on the real round timer with the circuit on screen, then hand back
await js(`document.querySelector('[data-act="fight"]').click()`); await sleep(300);
assert.equal(await js(`document.getElementById("scSheet").classList.contains("open")`), false);
assert.equal(await text("#stateLabel"), "Get ready");
await js(`adv(11)`); await sleep(500);
assert.equal(await text("#stateLabel"), "Round 1");
assert.match(await text("#comboNames"), /10 swings/);
assert.equal(await text("#roundTotal"), "03");
for (let i = 0; i < 5; i++) { await js(`document.getElementById("skipBtn").click()`); await sleep(100); }
assert.equal(await js(`document.getElementById("summary").classList.contains("show")`), true);
await js(`document.getElementById("sumDone").click()`);
assert.equal(await js(`document.getElementById("scSheet").classList.contains("open")`), true, "summary Done returns to the strength sheet");

// conditioning scores alone make a loggable session, and don't count the day twice
await type('[data-cond="r0"]', "4"); await type('[data-cond="r1"]', "3.5");
await js(`document.querySelector('[data-act="finish"]').click()`);
s = await stats();
assert.deepEqual(s.lifts[0].cond, { kind: "kb", sw: 20, sq: 12, r: [4, 3.5] });
assert.equal(s.lifts.length, 2);
assert.equal(s.sessions, 2);   // one lift session + the fight rounds themselves
assert.match(await text("#scBody details"), /Fight rounds: 4, 3\.5 cycles/);

// a mangled imported log must not break the sheet or inject markup
await js(`(()=>{ const st=JSON.parse(localStorage.getItem("coachfred.stats")); st.lifts.unshift({t:"x", sets:{goblet:[null,["<img src=x onerror=window.pwned=1>","2"]]}, cond:{r:"<b>"}}); localStorage.setItem("coachfred.stats", JSON.stringify(st)); })()`);
await load(); await openSheet();
assert.equal(await js(`document.querySelectorAll("#scBody [data-ex]").length`), 64);
assert.equal(await js(`!!window.pwned || !!document.querySelector("#scBody img")`), false);

assert.deepEqual(errors, [], "no page errors");
console.log("strength sheet: ok");
ws.close(); stop(); process.exit(0);
