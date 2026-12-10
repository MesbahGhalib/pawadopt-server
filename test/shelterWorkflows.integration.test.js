const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { once } = require("node:events");
const { MongoClient, ObjectId } = require("mongodb");
const createApp = require("../index");

const uri = process.env.PAWADOPT_TEST_DB_URI;
test("shelter booking, agreements, listing alerts and foster expenses", { skip: !uri && "Set PAWADOPT_TEST_DB_URI to a disposable replica set." }, async (t) => {
  const client = await new MongoClient(uri).connect();
  const db = client.db("pawadopt_test_" + randomUUID().replaceAll("-", ""));
  const app = await createApp({ client, dbName: db.databaseName, allowedOrigins: ["http://localhost:5173"],
    firebaseAuth: { verifyIdToken: async (uid) => ({ uid, email: uid + "@example.com", email_verified: uid !== "unverified" }) } });
  const listener = app.listen(0, "127.0.0.1");
  t.after(async () => {
    await new Promise((resolve) => listener.close(resolve));
    await db.dropDatabase();
    await client.close();
  });
  await once(listener, "listening");
  const origin = "http://127.0.0.1:" + listener.address().port;
  const call = (path, uid, method = "GET", body) => fetch(origin + path, { method,
    headers: { Authorization: "Bearer " + uid, ...(body !== undefined && { "Content-Type": "application/json" }) },
    body: JSON.stringify(body) });
  async function expectStatus(response, status) {
    const actual = await response;
    if (actual.status !== status) assert.fail(actual.url + " returned " + actual.status + " (expected " + status + "): " + await actual.text());
    return actual;
  }
  await expectStatus(call("/shelters", "owner", "PUT", { name: "Town Rescue" }), 204);
  const { workspace } = await (await call("/shelters", "owner")).json();
  const tools = "/shelter-tools/" + workspace.id;
  const petInput = { workspaceId: workspace.id, petName: "Milo", species: "Cat", location: "Mirpur, Dhaka", imageUrl: "https://example.com/cat.jpg" };
  const { insertedId: petId } = await (await expectStatus(call("/pets", "owner", "POST", petInput), 201)).json();
  const apply = async (uid) => (await (await expectStatus(call("/adoption-requests", uid, "POST", { petId, pickupDate: "2099-01-01" }), 201)).json()).insertedId;
  const first = "/adoption-requests/" + await apply("adopter");
  const second = "/adoption-requests/" + await apply("second");
  const my = async (uid) => (await (await call("/my-requests", uid)).json())[0];

  await t.test("offer, reserve and release meeting times under competing bookings", async () => {
    const times = [1, 2, 3, 4, 5].map((days) => new Date(Date.now() + days * 86400000).toISOString());
    const offer = { times: times.slice(0, 3), location: "Shelter office" };
    await expectStatus(call(first + "/offer-meeting", "owner", "PATCH", { ...offer, times: [times[0], times[0], times[2]] }), 400);
    await expectStatus(call(first + "/offer-meeting", "owner", "PATCH", offer), 204);
    await expectStatus(call(second + "/offer-meeting", "owner", "PATCH", offer), 409);
    await expectStatus(call(second + "/interview", "owner", "PATCH", { at: times[1], location: "Office" }), 409);
    await expectStatus(call(first + "/screen", "owner", "PATCH"), 204);
    const before = await my("adopter");
    assert.equal(before.heldMeetingKeys, undefined);
    const select = (at, uid = "adopter", version = before.meetingOffer.version) => call(first + "/book-meeting", uid, "POST", { at, version });
    await expectStatus(select(times[1], "outsider"), 404);
    await expectStatus(select(times[1], "adopter", randomUUID()), 409);
    const attempts = await Promise.all([select(times[0]), select(times[1])]);
    assert.deepEqual(attempts.map(({ status }) => status).sort(), [204, 409]);
    const confirmed = await my("adopter");
    assert.equal(confirmed.meetingOffer, undefined);
    await expectStatus(select(confirmed.interview.at), 204);
    const free = times.slice(0, 3).find((time) => time !== confirmed.interview.at);
    await expectStatus(call(second + "/offer-meeting", "owner", "PATCH", { ...offer, times: [free, times[3], times[4]] }), 204);
    await expectStatus(call(second + "/interview", "owner", "PATCH", { at: confirmed.interview.at, location: "Shelter" }), 409);
    await expectStatus(call(second, "second", "DELETE"), 200);
    const secondDoc = await my("second");
    assert.equal(secondDoc.meetingOffer, undefined);
  });

  await t.test("both parties retain identical dated terms across template changes and retries", async () => {
    const template = "/shelters/agreement-template";
    const text = "Terms for Milo\nদত্তক নেওয়ার শর্ত";
    await expectStatus(call(template, "owner", "PUT", { text }), 204);
    await expectStatus(call(first + "/approve", "owner", "PATCH"), 204);
    const handover = () => call(first + "/handover", "owner", "PATCH", { handoffConfirmed: true, careInstructionsShared: true });
    await expectStatus(handover(), 409);
    const { agreement } = await my("adopter");
    assert.equal(agreement.text, text);
    await expectStatus(call(template, "owner", "PUT", { text: "New terms" }), 204);
    const accept = (uid, version = agreement.version) => call(first + "/accept-agreement", uid, "POST", { version, accept: true });
    await expectStatus(accept("outsider"), 409);
    await expectStatus(accept("adopter", randomUUID()), 409);
    await expectStatus(accept("adopter"), 204);
    const signed = (await my("adopter")).agreement;
    assert.equal(signed.acceptedBy, "adopter@example.com");
    assert.ok(signed.acceptedAt);
    await expectStatus(handover(), 204);
    await expectStatus(accept("adopter"), 204);
    await expectStatus(call(template, "owner", "PUT", { text: "" }), 204);
    const inbox = await (await call("/shelters/teams/" + workspace.id + "/inbox?status=adopted", "owner")).json();
    const staffCopy = inbox.requests[0].agreement;
    assert.equal(staffCopy.text, text);
    assert.equal(staffCopy.acceptedAt, signed.acceptedAt);
    assert.equal((await my("adopter")).agreement.version, staffCopy.version);
    assert.equal(await db.collection("adoptionNotifications").countDocuments({ title: "Adoption agreement accepted" }), 2);
  });

  await t.test("opt-in, normalized matching, both publication routes and authenticated unsubscribe", async () => {
    const sub = "/similar-alerts/from-pet/" + petId;
    await expectStatus(call(sub, "unverified", "PUT"), 403);
    await expectStatus(call(sub, "adopter", "PUT"), 204);
    await expectStatus(call(sub, "adopter", "PUT"), 204);
    const subscriptions = await (await call("/similar-alerts", "adopter")).json();
    assert.equal(subscriptions.length, 1);
    const unsubscribe = "/similar-alerts/" + subscriptions[0]._id;
    await expectStatus(call(unsubscribe, "outsider", "DELETE"), 204);
    const publish = (location) => call("/pets", "owner", "POST", { ...petInput, location });
    await expectStatus(publish("Sylhet"), 201);
    const published = await (await expectStatus(publish(" MIRPUR ,  Dhaka "), 201)).json();
    const csv = "petName,species,imageUrl,location\nKitten,cat,https://example.com/k.jpg,\"Mirpur, Dhaka\"";
    await expectStatus(call(tools + "/import", "owner", "POST", { csv, preview: true }), 200);
    await expectStatus(call(tools + "/import", "owner", "POST", { csv }), 201);
    const queued = () => db.collection("adoptionNotifications").find({ subscriptionId: new ObjectId(subscriptions[0]._id) }).toArray();
    const alerts = await queued();
    assert.equal(alerts.length, 2);
    assert.ok(alerts.some((job) => job.path === "/pets/" + published.insertedId));
    assert.ok(alerts.every((job) => job.email === "adopter@example.com" && job.managePath.endsWith(subscriptions[0]._id)));
    await expectStatus(call(unsubscribe, "adopter", "DELETE"), 204);
    await expectStatus(publish("Mirpur, Dhaka"), 201);
    assert.ok((await queued()).every((job) => job.cancelled));
    assert.equal((await (await call("/similar-alerts", "adopter")).json()).length, 0);
  });

  await t.test("only the assigned caregiver submits a private receipt and only the shelter can reimburse", async () => {
    const { insertedId: placementId } = await db.collection("fosterPlacements").insertOne({
      workspaceId: new ObjectId(workspace.id), active: true, petId: new ObjectId(), pet: "Pip", caregiver: "Foster" });
    const assign = () => call(tools + "/placements/" + placementId + "/expense-contact", "owner", "PATCH", { email: "Foster@example.com" });
    await expectStatus(assign(), 403);
    await db.collection("shelterWorkspaces").updateOne({ _id: new ObjectId(workspace.id) }, { $set: { stripeStatus: "active" } });
    await expectStatus(assign(), 204);
    assert.equal((await (await call("/foster-expenses", "foster")).json()).placements.length, 1);
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7mQAAAAASUVORK5CYII=", "base64");
    const key = randomUUID();
    const submit = (uid, minor = 28850, body = png) => fetch(origin + "/foster-expenses/" + placementId + "?amountMinor=" + minor, {
      method: "POST", headers: { Authorization: "Bearer " + uid, "Content-Type": "image/png", "Idempotency-Key": key }, body });
    await expectStatus(submit("outsider"), 404);
    await expectStatus(submit("foster", -5), 400);
    await expectStatus(submit("foster", 28850, Buffer.from("invalid")), 400);
    const { id } = await (await expectStatus(submit("foster"), 201)).json();
    await expectStatus(submit("foster"), 200);
    await expectStatus(submit("foster", 99), 409);
    const receipt = "/foster-expenses/" + id + "/receipt";
    await expectStatus(call(receipt, "outsider"), 404);
    for (const uid of ["foster", "owner"]) {
      const file = await expectStatus(call(receipt, uid), 200);
      assert.match(file.headers.get("Cache-Control"), /no-store/);
      assert.deepEqual(Buffer.from(await file.arrayBuffer()), png);
    }
    const update = (uid, status) => call(tools + "/expenses/" + id, uid, "PATCH", { status });
    await expectStatus(update("foster", "approved"), 404);
    await expectStatus(update("owner", "reimbursed"), 409);
    await expectStatus(update("owner", "approved"), 204);
    await expectStatus(update("owner", "reimbursed"), 204);
    const history = (await (await call("/foster-expenses", "foster")).json()).claims;
    assert.equal(history.length, 1);
    assert.equal(history[0].amountMinor, 28850);
    assert.equal(history[0].receipt, undefined);
    assert.equal(history[0].reimbursedBy, "owner@example.com");
  });
});
