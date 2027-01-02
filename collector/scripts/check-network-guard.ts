// The network guard, end to end but for adb: real selection, real journal, real
// rows, and a phone made of a few variables.
//
// It starts from the night this exists for: an explore job turned airplane mode
// on from the phone's own screen and left it on, and the jobs after it ran
// offline and failed as if their apps were broken.
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

const dir = mkdtempSync(path.join(tmpdir(), "fleet-guard-"));
const rows: Record<string, unknown>[] = [];
const calls: string[] = [];
let lockedBy: string | null = null;
const collector = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const b = body ? JSON.parse(body) as Record<string, unknown> : {};
    calls.push(req.url!);
    if (req.url === "/results") rows.push(b);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(req.url === "/locks/acquire" ? { granted: lockedBy ? [] : b.device_ids } : { ok: true }));
  });
});
await new Promise<void>((r) => collector.listen(0, "127.0.0.1", r));
process.env.FLEET_URL = `http://127.0.0.1:${(collector.address() as AddressInfo).port}`;
process.env.FLEET_STATE_DIR = dir;
delete process.env.FLEET_NETWORK_CHECK;

const { useAdbShell, withNetwork, restoreAttached } = await import("../src/network-shape.js");
const { needsNetwork, settleLeftBehind } = await import("../src/network-guard.js");
const { guarded, selectTargets, acquireLocks, releaseLocks } = await import("../src/attached.js");
const { NoTargetsError } = await import("../src/fleet-client.js");
type Job = Parameters<typeof selectTargets>[0];

let failures = 0;
const check = (name: string, cond: boolean, detail: unknown = "") => {
  if (cond) console.log(`  ok    ${name}`);
  else { failures++; console.error(`  FAIL  ${name}${detail === "" ? "" : ` — ${JSON.stringify(detail)}`}`); }
};

/** Behaves as an Android 9 phone was seen to: `wifi_on` is 2 or 3 in airplane mode, and every command exits 0. */
class Phone {
  airplane = false; wifi = true; data = false; dead = false;
  /** Nothing to connect to, whatever the switches say. */
  noRouter = false;
  /** Older than `cmd connectivity airplane-mode`. */
  old = false;
  /** Wi-Fi as it was when airplane mode came on, which is how it comes back. */
  private before = true;
  commands: string[] = [];
  setAirplane(on: boolean) {
    if (on === this.airplane) return;
    if (on) { this.before = this.wifi; this.wifi = false; } else this.wifi = this.before;
    this.airplane = on;
  }
  get online() { return !this.noRouter && (this.wifi || (this.data && !this.airplane)); }
  shell(args: string[]): string {
    if (this.dead) throw new Error("device offline");
    const c = args.join(" ");
    if (!/^settings get|^dumpsys/.test(c)) this.commands.push(c);
    if (c === "settings get global airplane_mode_on") return this.airplane ? "1\r\n" : "0\r\n";
    if (c === "settings get global wifi_on") return `${this.airplane ? (this.wifi ? 2 : 3) : (this.wifi ? 1 : 0)}\n`;
    if (c === "settings get global mobile_data") return this.data ? "1" : "0";
    if (c.startsWith("dumpsys connectivity")) return `Active default network: ${this.online ? 657 : "none"}\n`;
    if (c.startsWith("cmd connectivity airplane-mode ")) { if (!this.old) this.setAirplane(c.endsWith("enable")); return ""; }
    const svc = /^svc (wifi|data) (enable|disable)$/.exec(c);
    if (svc) { this[svc[1] as "wifi" | "data"] = svc[2] === "enable"; return ""; }
    throw new Error(`the fake phone has no ${c}`);
  }
}

let phones: Record<string, Phone> = {};
useAdbShell(async (id, args) => {
  const p = phones[id];
  if (!p) throw new Error(`no device ${id}`);
  return p.shell(args);
});
const fresh = (...ids: string[]) => {
  phones = Object.fromEntries(ids.map((id) => [id, new Phone()]));
  rows.length = 0; calls.length = 0; lockedBy = null;
  rmSync(path.join(dir, "network-shape.json"), { force: true });
  return phones[ids[0]];
};
const targets = () => Object.keys(phones).map((id) => ({ id, platform: "android", kind: "device" as const, driver: "adb" }));
const job = (id: string, more: Partial<Job> = {}): Job => ({ job_id: id, workload: "explore", ...more });
const journal = () => {
  try { return JSON.parse(readFileSync(path.join(dir, "network-shape.json"), "utf8")) as { entries: object; jobs: Record<string, unknown> }; }
  catch { return { entries: {}, jobs: {} }; }
};
const ran: string[] = [];
/** A job as a handler runs one: choose, do something to the phone, finish or throw. */
const runJob = (j: Job, during: () => unknown = () => {}) => guarded(j, async () => {
  for (const t of await selectTargets(j, targets())) ran.push(`${j.job_id}:${t.id}`);
  await during();
});
const errorOf = (p: Promise<unknown>) => p.then(() => null, (e: Error) => e);

// --- after a job ------------------------------------------------------------
{
  const p = fresh("phone");
  await runJob(job("owed"), () => p.setAirplane(true));
  check("airplane mode left on by an explore job is turned off after it", !p.airplane && p.wifi && p.online, p);
  check("and nothing is left in the journal", Object.keys(journal().jobs).length === 0, journal());

  await runJob(job("wifi"), () => { p.wifi = false; });
  check("Wi-Fi left off by a job is turned on after it", p.wifi && p.online, p);

  const e = await errorOf(runJob(job("fails"), () => { p.setAirplane(true); throw new Error("the flow broke"); }));
  check("a job that fails is put back too, and its own error is what is reported", !p.airplane && p.online && e?.message === "the flow broke", e?.message);

  p.commands = [];
  await runJob(job("quiet"));
  check("a job that changed nothing has nothing done to its phone", p.commands.length === 0, p.commands);
}
{
  const p = fresh("phone");
  p.data = true; p.wifi = false;
  await runJob(job("data"), () => { p.wifi = true; });
  check("a phone kept on mobile data with Wi-Fi off goes back to that", !p.wifi && p.online, p);
}
{
  const p = fresh("phone");
  p.setAirplane(true); p.wifi = true;
  await runJob(job("kept"), () => p.setAirplane(false));
  check("a phone kept in airplane mode with Wi-Fi on is connected, and goes back to exactly that", p.airplane && p.wifi, p);
  p.commands = [];
  await restoreAttached(targets());
  check("and the startup sweep leaves it alone", p.airplane && p.wifi && p.commands.length === 0, p.commands);
}
{
  const p = fresh("phone");
  let atRelease = false;
  const j = job("exclusive", { targets: { exclusive: true } });
  await runJob(j, async () => {
    await acquireLocks(j.job_id, ["phone"]);
    p.setAirplane(true);
    await releaseLocks(j.job_id);
    atRelease = p.online;
  });
  check("an exclusive job's phone is back before its lock is given up", atRelease);

  lockedBy = "another";
  await runJob(job("denied", { targets: { exclusive: true } }), async () => {
    await acquireLocks("denied", ["phone"]);
    p.setAirplane(true); // the other job's doing
  });
  check("a phone the job was not given is not touched after it", p.airplane, p);
}

// --- an executor killed under a job ------------------------------------------
{
  const p = fresh("phone", "other");
  const j = job("killed");
  void guarded(j, async () => { await selectTargets(j, targets()); p.setAirplane(true); await new Promise(() => {}); });
  await new Promise((r) => setTimeout(r, 50));
  check("how the phone was connected is on disk while the job runs", "phone" in journal().jobs, journal());
  await restoreAttached(targets());
  await settleLeftBehind(targets());
  check("the next startup turns airplane mode off", !p.airplane && p.online, p);
  check("and clears the journal", Object.keys(journal().jobs).length === 0, journal());
}
{
  const p = fresh("phone");
  p.data = true; p.wifi = false;
  await runJob(job("gone"), () => { p.wifi = true; p.dead = true; });
  check("a phone that stopped answering stays journalled", "phone" in journal().jobs, journal());
  p.dead = false;
  await settleLeftBehind(targets());
  check("and is put back once it answers", !p.wifi && Object.keys(journal().jobs).length === 0, p);
}

// --- before a job -------------------------------------------------------------
{
  const p = fresh("phone");
  p.setAirplane(true);
  let during = false;
  await runJob(job("next"), () => { during = p.online; });
  check("a job that finds its phone in airplane mode runs on it connected", during && ran.includes("next:phone"));
  check("which is how it is left", p.online && !p.airplane, p);
  check("without a row about it", rows.length === 0, rows);

  p.wifi = false;
  await runJob(job("next2"), () => { during = p.online; });
  check("the same for Wi-Fi switched off", during && p.online);
}
{
  const p = fresh("old", "fine");
  p.old = true; p.setAirplane(true);
  await runJob(job("mixed"));
  check("a phone that cannot be repaired is left out and the others run", ran.includes("mixed:fine") && !ran.includes("mixed:old"), ran);
  check("its row is a skip that names airplane mode", rows.length === 1 && rows[0].device_id === "old" && rows[0].ok === true &&
    /^skipped: the phone has no network: airplane mode would not turn off/.test(String(rows[0].error)), rows);
}
{
  const p = fresh("phone");
  p.noRouter = true;
  const e = await errorOf(runJob(job("nowhere")));
  check("with no phone left the job is skipped with the reason, not failed and not run",
    e instanceof NoTargetsError && /phone: the phone has no network: it was connected to nothing/.test(e.message) && !ran.includes("nowhere:phone"), e?.message);
}
{
  const p = fresh("phone");
  p.setAirplane(true);
  lockedBy = "another";
  p.commands = [];
  await runJob(job("locked", { targets: { exclusive: true } }));
  check("a phone another job holds is not repaired under it", p.airplane && p.commands.length === 0 && ran.includes("locked:phone"), p.commands);
  lockedBy = null;
  await runJob(job("unlocked", { targets: { exclusive: true } }));
  check("an exclusive job takes the lock before it repairs", p.online && calls.includes("/locks/acquire"), calls);
}
{
  const p = fresh("phone");
  await selectTargets(job("question"), targets());
  check("choosing devices outside a running job touches nothing", Object.keys(journal().jobs).length === 0 && p.commands.length === 0);
  p.dead = true;
  await runJob(job("unplugged"));
  check("a phone adb cannot reach is left for the workload to explain", ran.includes("unplugged:phone") && rows.length === 0, rows);
}

// --- jobs that ask to be offline ------------------------------------------------
{
  const p = fresh("phone");
  p.setAirplane(true);
  p.commands = [];
  const j = job("offline", { params: { network: "offline" } });
  await runJob(j);
  check("a job that asks for offline is not stopped or repaired", ran.includes("offline:phone") && p.airplane && p.commands.length === 0, p.commands);

  p.setAirplane(false); p.wifi = true;
  let inside = true;
  await runJob(j, () => withNetwork(j, targets()[0], async () => { inside = p.online; p.setAirplane(true); }));
  check("its profile still takes the phone offline", !inside);
  check("and it ends connected, though the job turned airplane mode on as well", p.online && !p.airplane, p);

  const needs = (params: Record<string, unknown>) => needsNetwork({ job_id: "x", params });
  check("a plain job needs the network", needs({}) && needs({ network: "3g" }) && needs({ conditions: ["baseline"] }));
  check("offline-after-30s starts online, so it does too", needs({ network: "offline-after-30s" }));
  check("only-offline explore conditions do not, mixed ones do",
    !needs({ conditions: ["network:offline"] }) && needs({ conditions: ["network:offline", "dark"] }));
  process.env.FLEET_NETWORK_CHECK = "off";
  check("FLEET_NETWORK_CHECK=off is for a lab with no network", !needs({}));
  delete process.env.FLEET_NETWORK_CHECK;
}

useAdbShell(null);
collector.close();
rmSync(dir, { recursive: true, force: true });
console.log(failures ? `\n${failures} failure(s)` : "\nnetwork guard: all ok");
process.exit(failures ? 1 : 0);
