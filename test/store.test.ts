import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PENDING_AUTH_TTL_MS, pendingAuthIsLive, Store } from "../src/store.ts";

const session = (id: string, uid: string, hash: string) => ({
  session_id: id,
  aspsp: { name: "Test Bank", country: "DK" },
  psu_type: "personal",
  access: { valid_until: "2027-01-01T00:00:00Z" },
  accounts: [{ uid, name: "Everyday", currency: "DKK", identification_hash: hash }],
});

test("re-consent replaces the account uid but keeps label and watches", () => {
  const dir = mkdtempSync(join(tmpdir(), "bank-"));
  const s = new Store(join(dir, "store.json"));
  s.addSession(session("s1", "u1", "h1"));
  s.update((d) => void (d.accounts["u1"]!.label = "Main"));
  s.putWatch({ id: "w1", account: "u1", rule: { type: "balance_below", amount: 100 }, created: "2026-01-01", active: true, seen: [] });

  s.addSession(session("s2", "u2", "h1"));
  assert.deepEqual(Object.keys(s.data.accounts), ["u2"]);
  assert.equal(s.data.accounts["u2"]!.label, "Main");
  assert.equal(s.data.watches["w1"]!.account, "u2");
  assert.deepEqual(Object.keys(s.data.sessions), ["s2"], "session without accounts is dropped");

  const reloaded = new Store(join(dir, "store.json"));
  assert.equal(reloaded.accounts().length, 1);
  assert.equal(reloaded.watches().length, 1);
});

test("pending auth is single use", () => {
  const s = new Store(join(mkdtempSync(join(tmpdir(), "bank-")), "store.json"));
  s.addPendingAuth({ state: "st", bank: { name: "B", country: "DK" }, started: new Date().toISOString() });
  assert.equal(s.takePendingAuth("st")?.bank.name, "B");
  assert.equal(s.takePendingAuth("st"), undefined);
});

test("a pending auth stops being live once it is past the ttl", () => {
  const at = (ms: number) => ({ state: "st", bank: { name: "B", country: "DK" }, started: new Date(Date.now() - ms).toISOString() });
  assert.equal(pendingAuthIsLive(at(0)), true);
  assert.equal(pendingAuthIsLive(at(PENDING_AUTH_TTL_MS - 60_000)), true);
  assert.equal(pendingAuthIsLive(at(PENDING_AUTH_TTL_MS + 60_000)), false);
});

test("starting a login sweeps expired pending auths but keeps live ones", () => {
  const s = new Store(join(mkdtempSync(join(tmpdir(), "bank-")), "store.json"));
  const started = (ms: number) => new Date(Date.now() - ms).toISOString();
  s.addPendingAuth({ state: "stale", bank: { name: "B", country: "DK" }, started: started(PENDING_AUTH_TTL_MS + 60_000) });
  s.addPendingAuth({ state: "recent", bank: { name: "B", country: "DK" }, started: started(60_000) });
  s.addPendingAuth({ state: "new", bank: { name: "B", country: "DK" }, started: started(0) });
  assert.deepEqual(Object.keys(s.data.pending_auth).sort(), ["new", "recent"]);
});

const account = (uid: string, hash?: string, currency = "EUR") => ({ uid, name: uid, currency, identification_hash: hash as string });
const sessionWith = (id: string, accounts: ReturnType<typeof account>[]) => ({ ...session(id, "", ""), accounts });
const emptyStore = () => new Store(join(mkdtempSync(join(tmpdir(), "bank-")), "store.json"));
const watch = (id: string, uid: string) => ({ id, account: uid, rule: { type: "balance_below" as const, amount: 100 }, created: "2026-01-01", active: true, seen: [] });

test("accounts of one session that share an identification hash are all kept", () => {
  const s = emptyStore();
  s.addSession(sessionWith("s1", [account("u1", "h1"), account("u2", "h1", "USD"), account("u3", "h3")]));
  assert.deepEqual(Object.keys(s.data.accounts).sort(), ["u1", "u2", "u3"]);
});

test("accounts without an identification hash are never matched to each other", () => {
  const s = emptyStore();
  s.addSession(sessionWith("s1", [account("u1"), account("u2")]));
  s.update((d) => void (d.accounts["u1"]!.label = "Main"));
  s.addSession(sessionWith("s2", [account("u3"), account("u4")]));
  assert.deepEqual(Object.keys(s.data.accounts).sort(), ["u1", "u2", "u3", "u4"]);
  assert.equal(s.data.accounts["u1"]!.label, "Main");
  assert.equal(s.data.accounts["u3"]!.label, undefined);
});

test("renewing several accounts moves each label and watch to its own successor", () => {
  const s = emptyStore();
  s.addSession(sessionWith("s1", [account("u1", "h1"), account("u2", "h2")]));
  s.update((d) => {
    d.accounts["u1"]!.label = "Main";
    d.accounts["u2"]!.label = "Pocket";
  });
  s.putWatch(watch("w1", "u1"));
  s.putWatch(watch("w2", "u2"));
  s.addSession(sessionWith("s2", [account("u4", "h2"), account("u3", "h1")]));
  assert.deepEqual(Object.keys(s.data.accounts).sort(), ["u3", "u4"]);
  assert.equal(s.data.accounts["u3"]!.label, "Main");
  assert.equal(s.data.accounts["u4"]!.label, "Pocket");
  assert.equal(s.data.watches["w1"]!.account, "u3");
  assert.equal(s.data.watches["w2"]!.account, "u4");
});

test("a shared hash is told apart by currency when the consent is renewed", () => {
  const s = emptyStore();
  s.addSession(sessionWith("s1", [account("u1", "h1", "EUR"), account("u2", "h1", "USD")]));
  s.update((d) => void (d.accounts["u2"]!.label = "Dollars"));
  s.putWatch(watch("w1", "u2"));
  s.addSession(sessionWith("s2", [account("u3", "h1", "EUR"), account("u4", "h1", "USD")]));
  assert.deepEqual(Object.keys(s.data.accounts).sort(), ["u3", "u4"]);
  assert.equal(s.data.accounts["u3"]!.label, undefined);
  assert.equal(s.data.accounts["u4"]!.label, "Dollars");
  assert.equal(s.data.watches["w1"]!.account, "u4");
});

test("an ambiguous renewal replaces the old accounts without guessing labels or watches", () => {
  const s = emptyStore();
  s.addSession(sessionWith("s1", [account("u1", "h1"), account("u2", "h1")]));
  s.update((d) => void (d.accounts["u1"]!.label = "Main"));
  s.putWatch(watch("w1", "u1"));
  s.addSession(sessionWith("s2", [account("u3", "h1"), account("u4", "h1")]));
  assert.deepEqual(Object.keys(s.data.accounts).sort(), ["u3", "u4"]);
  assert.deepEqual(s.accounts().map((a) => a.label), [undefined, undefined]);
  assert.equal(s.data.watches["w1"]!.account, "u1");
  assert.deepEqual(Object.keys(s.data.sessions), ["s2"]);
});

test("a partial ambiguous renewal keeps the old accounts, labels and watches", () => {
  const s = emptyStore();
  s.addSession(sessionWith("s1", [account("u1", "h1"), account("u2", "h1")]));
  s.update((d) => void (d.accounts["u2"]!.label = "Pocket"));
  s.putWatch(watch("w1", "u2"));
  s.addSession(sessionWith("s2", [account("u3", "h1")]));
  assert.deepEqual(Object.keys(s.data.accounts).sort(), ["u1", "u2", "u3"]);
  assert.equal(s.data.accounts["u2"]!.label, "Pocket");
  assert.equal(s.data.accounts["u3"]!.label, undefined);
  assert.equal(s.data.watches["w1"]!.account, "u2");
});

test("an account that keeps its uid keeps its own label and never absorbs a sibling", () => {
  const s = emptyStore();
  s.addSession(sessionWith("s1", [account("u1", "h1"), account("u2", "h1")]));
  s.update((d) => {
    d.accounts["u1"]!.label = "One";
    d.accounts["u1"]!.last_polled = "2026-01-01T00:00:00Z";
    d.accounts["u2"]!.label = "Two";
  });
  s.putWatch(watch("w1", "u2"));
  s.addSession(sessionWith("s2", [account("u1", "h1")]));
  assert.equal(s.data.accounts["u1"]!.label, "One");
  assert.equal(s.data.accounts["u1"]!.last_polled, "2026-01-01T00:00:00Z");
  assert.equal(s.data.accounts["u1"]!.session_id, "s2");
  assert.equal(s.data.accounts["u2"]!.label, "Two");
  assert.equal(s.data.watches["w1"]!.account, "u2");
});
