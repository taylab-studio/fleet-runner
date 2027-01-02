/**
 * No job starts on a phone that is offline by accident, and none leaves one so.
 *
 * network-shape.ts puts back what its own profiles change. It cannot know about
 * a change it did not make: an explore job asked to try an app in airplane mode
 * turned it on from the phone's own screen, said it had turned it off again, and
 * the phone sat offline for six and a half hours while other jobs ran on it and
 * failed as if their apps were broken.
 *
 * So every host job, not only the ones that shape the network:
 *
 *   - `admit`, before it runs: a phone with no network is repaired, and one that
 *     cannot be is left out with the reason. Then how it is connected is written
 *     to network-shape's journal.
 *   - `settle`, after it, however it ended: airplane mode and Wi-Fi go back to
 *     what was written. `settleLeftBehind` does it at startup for a job whose
 *     executor was killed under it.
 *
 * Neither ever takes a phone off the network: one that was offline when a job
 * that wants it offline began is left as that job leaves it.
 */
import { log } from "./fleet-client.js";
import {
  type Baseline, type ShapeTarget, androidRestore, baselines, becomes, hasNetwork, overTcp,
  parseNetworkProfile, readRadios, setAirplane, setWifi,
} from "./network-shape.js";

type GuardJob = { job_id: string; params?: Record<string, unknown> };

export type Refused<T> = { target: T; reason: string };

const offlineFromTheStart = (profile: string): boolean => {
  try {
    const p = parseNetworkProfile(profile);
    return p.kind === "offline" && p.delayS === 0;
  } catch {
    return false; // whoever applies the profile says what is wrong with it
  }
};

/**
 * Does this job need the phone connected when it starts? Every job does, except
 * one that asks for `offline`: `offline-after-<n>s` starts online, and so does an
 * explore job with any condition besides `network:offline`.
 */
export function needsNetwork(job: GuardJob): boolean {
  if (process.env.FLEET_NETWORK_CHECK === "off") return false;
  const { network, conditions } = job.params ?? {};
  if (typeof network === "string") return !offlineFromTheStart(network);
  if (Array.isArray(conditions) && conditions.length > 0) {
    return !conditions.every((c) => typeof c === "string" && c.startsWith("network:") && offlineFromTheStart(c.slice(8)));
  }
  return true;
}

/** Connected, or not saying: a phone that does not say is not held to be offline. */
const comesOnline = (id: string) => becomes(async () => (await hasNetwork(id)) !== false, true, 30);

/** Put a phone back on the network. Null when it is, or why it is not. */
async function repair(t: ShapeTarget): Promise<string | null> {
  const found = await readRadios(t.id);
  const was = found.airplane ? "airplane mode was on" : found.wifi === false ? "Wi-Fi was off" : "it was connected to nothing";
  let online: boolean;
  try {
    await androidRestore(t);
    online = await comesOnline(t.id);
    // Airplane mode with Wi-Fi on is a way to keep a phone, until it does not connect.
    if (!online && (await readRadios(t.id)).airplane) {
      await setAirplane(t.id, false);
      online = await comesOnline(t.id);
    }
  } catch (e) {
    return (e as Error).message;
  }
  if (online) {
    log(`network: ${t.id} was offline before this job (${was}); put back on the network`);
    return null;
  }
  return `${was}, and with airplane mode off and Wi-Fi on it still connects to nothing`;
}

/**
 * Which of these a job may run on, each one's connection written down.
 *
 * `claim` takes the job's lock on a phone before it is repaired, and says
 * whether it got it; changing the radios under another job is the thing this
 * module exists to stop. A phone it did not get passes through untouched: the
 * workload finds it locked and says so itself.
 */
export async function admit<T extends ShapeTarget>(
  job: GuardJob, targets: T[], claim: (id: string) => Promise<boolean> = async () => true,
): Promise<{ ready: T[]; refused: Refused<T>[] }> {
  const ready: T[] = [];
  const refused: Refused<T>[] = [];
  for (const t of targets) {
    if (t.platform !== "android") { ready.push(t); continue; }
    let online = await hasNetwork(t.id);
    if (online === false && needsNetwork(job)) {
      if (!(await claim(t.id))) { ready.push(t); continue; }
      const why = await repair(t);
      if (why) {
        refused.push({ target: t, reason: `skipped: the phone has no network: ${why}`.slice(0, 480) });
        log(`job ${job.job_id}: leaving out ${t.id}, which has no network: ${why}`);
        continue;
      }
      online = true;
    }
    ready.push(t);
    // A second look by the same job must not take its own doing for what it found.
    if (baselines.all()[t.id]?.job_id === job.job_id) continue;
    const now = await readRadios(t.id);
    // Nothing read: adb cannot reach it, and the workload will say so better.
    if (online !== false && (now.airplane !== null || now.wifi !== null)) {
      baselines.put(t.id, { job_id: job.job_id, at: new Date().toISOString(), ...now });
    } else baselines.drop(t.id);
  }
  return { ready, refused };
}

/** A phone this job asked for and did not get is another job's to put back. */
export function forget(jobId: string, ids: string[]) {
  const all = baselines.all();
  for (const id of ids) if (all[id]?.job_id === jobId) baselines.drop(id);
}

async function putBack(id: string, was: Baseline): Promise<string[]> {
  const changed: string[] = [];
  const now = await readRadios(id);
  if (now.airplane === null && now.wifi === null) throw new Error("the phone does not answer");
  const word = (on: boolean) => (on ? "on" : "off");
  if (was.airplane !== null && now.airplane !== was.airplane && !(was.airplane && overTcp(id))) {
    await setAirplane(id, was.airplane);
    changed.push(`airplane mode ${word(was.airplane)}`);
    // Airplane mode moves Wi-Fi with it, and on the way back Wi-Fi follows a moment later.
    await becomes(async () => (await readRadios(id)).wifi, was.wifi, 4);
  }
  const wifi = (await readRadios(id)).wifi;
  if (was.wifi !== null && wifi !== was.wifi && !(was.wifi === false && overTcp(id))) {
    await setWifi(id, was.wifi);
    changed.push(`Wi-Fi ${word(was.wifi)}`);
  }
  // The switches are back before the connection is: an S8+ took several seconds to join its Wi-Fi again.
  if (changed.length > 0 && !(await comesOnline(id))) log(`network: ${id} has its switches back and has not connected yet`);
  return changed;
}

async function settleEach(mine: [string, Baseline][]): Promise<string[]> {
  const repaired: string[] = [];
  for (const [id, was] of mine) {
    try {
      const changed = await putBack(id, was);
      baselines.drop(id);
      if (changed.length === 0) continue;
      repaired.push(id);
      log(`network: job ${was.job_id} left ${id} changed; put back: ${changed.join(", ")}`);
    } catch (e) {
      // The journal keeps it, for the next startup; the next job repairs it or refuses.
      log(`network: ${id} could not be put back after job ${was.job_id}: ${(e as Error).message}`);
    }
  }
  return repaired;
}

/** After a job, whatever became of it. Does nothing the second time. Never throws. */
export async function settle(jobId: string): Promise<string[]> {
  return settleEach(Object.entries(baselines.all()).filter(([, b]) => b.job_id === jobId));
}

/** At startup: the phones of a job that never got to `settle`. */
export async function settleLeftBehind(targets: ShapeTarget[]): Promise<string[]> {
  return settleEach(Object.entries(baselines.all()).filter(([id]) => targets.some((t) => t.id === id)));
}
