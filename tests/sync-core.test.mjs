// Tests for the sync core: end-to-end encryption and the local/cloud merge.
// Run with: npm test
import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import {
  decryptJSON, deriveKey, encryptJSON, findDuplicates, fromB64, makeCheck, reconcile, toB64, verifyCheck,
} from "../js/sync-core.js";

const require = createRequire(import.meta.url);
const lock = require("../js/lock.js");

// Few iterations keep the tests fast; the app uses PBKDF2_ITERATIONS.
const key = (password, salt = new Uint8Array(16)) => deriveKey(password, salt, 1000);
const item = (id, over = {}) => ({ id, emoji: "", title: id, value: "", hidden: false, type: "text", holder: "", updatedAt: 1, ...over });
const normalize = (x) => ({ ...item(x.id), ...x });

test("base64 round-trips large buffers", () => {
  const bytes = crypto.getRandomValues(new Uint8Array(65_536));
  assert.deepEqual(fromB64(toB64(bytes)), bytes);
});

test("encrypt/decrypt round-trip, bound to its slot (AAD)", async () => {
  const k = await key("şifre parolası");
  const box = await encryptJSON(k, { title: "TC", value: "123" }, "uid/entry1");
  assert.deepEqual(await decryptJSON(k, box, "uid/entry1"), { title: "TC", value: "123" });
  // The same ciphertext copied into another entry must not decrypt.
  await assert.rejects(decryptJSON(k, box, "uid/entry2"));
});

test("the check value tells a right password from a wrong one", async () => {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const check = await makeCheck(await key("doğru", salt), "u1");
  assert.equal(await verifyCheck(await key("doğru", salt), check, "u1"), true);
  assert.equal(await verifyCheck(await key("yanlış", salt), check, "u1"), false);
  assert.equal(await verifyCheck(await key("doğru", salt), check, "u2"), false);
});

test("NFC: decomposed and composed forms derive the same key", async () => {
  const salt = new Uint8Array(16);
  const check = await makeCheck(await key("Gül", salt), "u"); // precomposed ü
  assert.equal(await verifyCheck(await key("Gül", salt), check, "u"), true); // u + combining diaeresis
});

test("reconcile: newer side wins, older local entries are pushed", () => {
  const local = [item("a", { value: "local", updatedAt: 5 }), item("b", { value: "old", updatedAt: 1 })];
  const remote = new Map([
    ["a", { updatedAt: 3, deleted: false, data: { title: "a", value: "cloud" } }],
    ["b", { updatedAt: 9, deleted: false, data: { title: "b", value: "new", pos: 1 } }],
  ]);
  const r = reconcile({ local, tombstones: {}, remote, firstLink: false, normalize });
  assert.deepEqual(r.items.map((i) => [i.id, i.value]), [["a", "local"], ["b", "new"]]);
  assert.deepEqual(r.push, ["a"]);
  assert.equal(r.changed, true);
});

test("reconcile: deletions travel both ways as tombstones", () => {
  // Deleted in the cloud after the local edit: removed here.
  let r = reconcile({
    local: [item("a", { updatedAt: 2 })], tombstones: {},
    remote: new Map([["a", { updatedAt: 4, deleted: true }]]), firstLink: false, normalize,
  });
  assert.deepEqual(r.items, []);
  assert.deepEqual(r.tombstones, { a: 4 });

  // Deleted here after the cloud copy: the tombstone is pushed, the entry stays gone.
  r = reconcile({
    local: [], tombstones: { a: 7 },
    remote: new Map([["a", { updatedAt: 3, deleted: false, data: { title: "a", value: "x" } }]]), firstLink: false, normalize,
  });
  assert.deepEqual(r.items, []);
  assert.deepEqual(r.push, ["a"]);
});

test("reconcile: on first link, empty starter entries give way to the account's list", () => {
  const keyOf = (title) => (title === "Ev adresi" || title === "Home address" ? "address" : null);
  const local = [
    item("starter", { title: "Ev adresi", value: "" }),
    item("custom", { title: "Bisiklet kilidi", value: "" }),
  ];
  const remote = new Map([["cloud", { updatedAt: 5, deleted: false, data: { title: "Home address", value: "Kadıköy", pos: 0 } }]]);
  const r = reconcile({ local, tombstones: {}, remote, firstLink: true, normalize, keyOf });
  assert.deepEqual(r.items.map((i) => i.id).sort(), ["cloud", "custom"]);
  assert.ok(!r.push.includes("starter"));
});

test("findDuplicates: empty copies of a filled field and exact repeats go, picked by id", () => {
  const items = [
    item("b", { title: "IBAN", value: "TR1" }),
    item("a", { title: "IBAN", value: "TR1" }),
    item("c", { title: "IBAN", value: "" }),
    item("d", { title: "IBAN", value: "TR2" }),
    item("e", { title: "Not", value: "" }),
    item("f", { title: "Not", value: "" }),
  ];
  const removed = findDuplicates(items, (t) => t);
  assert.deepEqual([...removed].sort(), ["b", "c", "f"]);
});

test("PIN lock: hashing, checking and the growing wait", async () => {
  const record = await lock.makeRecord("123456");
  assert.equal(await lock.checkPin(record, "123456"), true);
  assert.equal(await lock.checkPin(record, "654321"), false);
  assert.equal(lock.waitFor(4), 0);
  assert.equal(lock.waitFor(5), 30_000);
  assert.equal(lock.waitFor(6), 60_000);
  assert.equal(lock.waitFor(50), 15 * 60_000);
});
