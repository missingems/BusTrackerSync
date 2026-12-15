const test = require("node:test");
const assert = require("node:assert/strict");
const { memoryRef } = require("./support/memory-ref");

test("nullFirst calls the update function with null before the stored value", async () => {
  const ref = memoryRef({ a: { n: 1 } }, { nullFirst: true });
  const seen = [];
  const result = await ref.child("a").transaction((current) => {
    seen.push(current);
    return current === null ? null : { n: current.n + 1 };
  });
  assert.deepEqual(seen, [null, { n: 1 }]);
  assert.equal(result.committed, true);
  assert.deepEqual(ref.data.a, { n: 2 });
});

test("nullFirst aborts when the update function gives up on null", async () => {
  const ref = memoryRef({ a: { n: 1 } }, { nullFirst: true });
  const result = await ref.child("a").transaction((current) => (current === null ? undefined : { n: 9 }));
  assert.equal(result.committed, false);
  assert.deepEqual(ref.data.a, { n: 1 });
});

test("nullFirst commits straight away when nothing is stored", async () => {
  const ref = memoryRef({}, { nullFirst: true });
  const seen = [];
  await ref.child("b").transaction((current) => { seen.push(current); return { n: 1 }; });
  assert.deepEqual(seen, [null]);
  assert.deepEqual(ref.data.b, { n: 1 });
});

test("without nullFirst the stored value comes first, and afterWrite runs after a commit", async () => {
  const ref = memoryRef({ a: { n: 1 } });
  const seen = [];
  const order = [];
  ref.afterWrite = async (id) => order.push(`after ${id}`);
  await ref.child("a").transaction((current) => { seen.push(current); order.push("update"); return { n: 2 }; });
  assert.deepEqual(seen, [{ n: 1 }]);
  assert.deepEqual(order, ["update", "after a"]);
  await ref.child("a").transaction(() => undefined);
  assert.deepEqual(order, ["update", "after a"]);
});
