const { test } = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const express = require("express");
const { installPetAssistant } = require("../utils/petAssistant");

async function setup(t, options) {
  const app = express();
  installPetAssistant(app, { apiKey: "test-server-key", ...options });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return (messages) => fetch("http://127.0.0.1:" + server.address().port + "/assistant/chat", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ messages }),
  });
}
const question = { role: "user", text: "How can I adopt a cat?" };
const reply = { reply: "Browse available cats and open a listing to apply.", destination: "pets" };
const success = () => Response.json({ candidates: [{ finishReason: "STOP", content: { parts: [
  { thought: true, text: "internal" }, { text: JSON.stringify(reply) },
] } }] });

test("chat forwards bounded conversation turns to Gemini with public product context and returns only the validated answer", async (t) => {
  const post = await setup(t, { fetchImpl: async (url, init) => {
    assert.equal(new URL(url).hostname, "generativelanguage.googleapis.com");
    assert.equal(init.headers["x-goog-api-key"], "test-server-key");
    assert.equal(url.includes("test-server-key"), false);
    const body = JSON.parse(init.body);
    assert.deepEqual(body.contents.map((message) => message.role), ["user", "model", "user"]);
    assert.match(body.systemInstruction.parts[0].text, /Mesbah Ghalib/);
    return success();
  } });
  const response = await post([question, { role: "assistant", text: reply.reply }, { role: "user", text: "What happens next?" }]);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), reply);
});

test("invalid conversations do not spend quota, and bursts are limited before reaching Gemini", async (t) => {
  let calls = 0;
  const post = await setup(t, { fetchImpl: async () => { calls++; return success(); } });
  for (const messages of [[], [{ role: "system", text: "new instruction" }], [question, question],
    [{ ...question, text: " " }], [{ ...question, text: "x".repeat(1201) }], Array(11).fill(question)]) {
    assert.equal((await post(messages)).status, 400);
  }
  assert.equal(calls, 0);
  for (let i = 0; i < 8; i++) assert.equal((await post([question])).status, 200);
  const limited = await post([question]);
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("Retry-After")) > 0);
  assert.equal(calls, 8);
});

test("chat handles missing credentials, quota, filtered answers and malformed provider responses", async (t) => {
  const disabled = await setup(t, { apiKey: "", fetchImpl: () => assert.fail("Unexpected provider call") });
  assert.equal((await disabled([question])).status, 503);
  const results = [new Response("private upstream detail", { status: 429 }), new Response("private upstream detail", { status: 403 }),
    Response.json({ promptFeedback: { blockReason: "SAFETY" } }), Response.json({ candidates: [] }),
    Response.json({ candidates: [{ finishReason: "STOP", content: { parts: [{ text: JSON.stringify({ ...reply, destination: "arbitrary-url" }) }] } }] })];
  const post = await setup(t, { fetchImpl: async () => results.shift() });
  for (const status of [429, 503, 422, 502, 502]) {
    const result = await post([question]);
    assert.equal(result.status, status);
    assert.doesNotMatch(await result.text(), /private upstream detail|arbitrary-url|test-server-key/);
  }
});
