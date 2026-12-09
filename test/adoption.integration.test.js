const { test } = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const { randomUUID } = require("node:crypto");
const { MongoClient, ObjectId } = require("mongodb");
const createApp = require("../index");
const { sendShelterReminders } = require("../utils/shelterReminders");

const uri = process.env.PAWADOPT_TEST_DB_URI;

test("shelter staff can approve exactly one applicant under concurrent decisions", {
  skip: uri ? false : "Set PAWADOPT_TEST_DB_URI to a disposable MongoDB replica set.",
}, async (t) => {
  const client = await new MongoClient(uri).connect();
  const dbName = "pawadopt_test_" + randomUUID().replaceAll("-", "");
  let listener;
  t.after(async () => {
    if (listener) await new Promise((resolve) => listener.close(resolve));
    await client.db(dbName).dropDatabase();
    await client.close();
  });
  const app = await createApp({
    dbName,
    client,
    allowedOrigins: ["http://localhost:5173"],
    firebaseAuth: {
      verifyIdToken: async (uid) => ({ uid, email: uid + "@example.com", email_verified: true }),
    },
  });
  listener = app.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const base = "http://127.0.0.1:" + listener.address().port;
  const call = (path, user, method = "GET", body) => fetch(base + path, {
    method,
    headers: {
      ...(user && { Authorization: "Bearer " + user }),
      ...(body && { "Content-Type": "application/json" }),
    },
    body: body && JSON.stringify(body),
  });

  assert.equal((await call("/shelters", "owner", "PUT", { name: "Town Rescue" })).status, 204);
  const { workspace } = await (await call("/shelters", "owner")).json();
  const team = "/shelters/teams/" + workspace.id;
  assert.equal((await call(team + "/invite", "owner", "POST", { email: "staff@example.com" })).status, 204);
  assert.equal((await call(team + "/accept", "staff", "POST")).status, 204);

  const response = await call("/pets", "owner", "POST", {
    petName: "Milo",
    species: "Dog",
    imageUrl: "https://example.com/milo.jpg",
  });
  assert.equal(response.status, 201);
  const { insertedId: petId } = await response.json();
  const petUrl = "/pets/" + petId;
  const apply = (user) => call("/adoption-requests", user, "POST", { petId, pickupDate: "2099-01-01" });
  assert.equal((await call(petUrl, "staff", "PATCH", { breed: "Mixed" })).status, 403);
  const applications = await Promise.all([apply("first"), apply("second"), apply("first")]);
  assert.deepEqual(applications.map(({ status }) => status).sort(), [201, 201, 409]);

  assert.equal((await call(petUrl + "/move-to-shelter", "owner", "POST", { workspaceId: workspace.id })).status, 204);
  assert.equal((await call(petUrl, "staff", "PATCH", { breed: "Mixed" })).status, 200);
  assert.equal((await call(team + "/inbox", "outsider")).status, 404);
  const { requests } = await (await call(team + "/inbox", "staff")).json();
  assert.equal(requests.length, 2);

  for (const [identity, expectedId] of [["first", requests.find((item) => item.requesterEmail === "first@example.com")._id],
    ["second", requests.find((item) => item.requesterEmail === "second@example.com")._id],
    ["outsider", undefined], ["owner", undefined], [undefined, undefined]]) {
    const detail = await call(petUrl, identity);
    assert.equal(detail.status, 200);
    const body = await detail.json();
    assert.equal(body.activeApplicationId, expectedId);
    assert.equal(body.canManage, identity === "owner");
  }

  const answers = await Promise.all(requests.map((item) =>
    call("/adoption-requests/" + item._id + "/approve", "staff", "PATCH")
  ));
  assert.deepEqual(answers.map(({ status }) => status).sort(), [204, 409]);
  const decided = await (await call(team + "/inbox?status=all", "staff")).json();
  assert.deepEqual(decided.requests.map(({ status }) => status).sort(), ["approved", "pending"]);
  const approved = decided.requests.find(({ status }) => status === "approved");
  assert.equal((await (await call(petUrl)).json()).status, "reserved");
  assert.equal((await call("/adoption-requests/" + approved._id + "/handover", "staff", "PATCH", {})).status, 400);
  assert.equal((await call("/adoption-requests/" + approved._id + "/note", "staff", "PATCH", { note: "Private assessment" })).status, 204);
  assert.equal((await call("/adoption-requests/" + approved._id + "/assign", "staff", "PATCH", { uid: "staff" })).status, 204);
  assert.equal((await call("/adoption-requests/" + approved._id + "/handover", "staff", "PATCH", {
    handoffConfirmed: true, careInstructionsShared: true,
    carePack: { instructions: "Keep fresh water available.", instructionsBn: "পরিষ্কার পানি রাখুন।" },
  })).status, 204);
  const adopter = approved.requesterEmail.split("@")[0];
  const carePath = "/adoption-requests/" + approved._id + "/care-pack";
  assert.equal((await call(carePath, "outsider")).status, 404);
  const { pack } = await (await call(carePath, adopter)).json();
  assert.equal(pack.instructionsBn, "পরিষ্কার পানি রাখুন।");
  assert.equal(pack.brand, "");
  assert.equal((await call(carePath + "/acknowledge", adopter, "POST", { version: pack.version })).status, 204);
  assert.ok((await (await call(carePath, "staff")).json()).pack.receivedAt);
  const [adopterRequest] = await (await call("/my-requests", adopter)).json();
  assert.equal(adopterRequest.status, "adopted");
  assert.equal(adopterRequest.privateNotes, undefined);
  assert.equal(adopterRequest.assignee, undefined);
  assert.equal(adopterRequest.carePack.instructions, undefined);
  assert.deepEqual(adopterRequest.checkIns.map(({ day }) => day), [7, 30]);
  assert.deepEqual(adopterRequest.timeline.map(({ status }) => status), ["pending", "approved", "adopted"]);
  assert((await (await call("/notifications", adopter)).json()).some(({ title }) => title.includes("Adopted")));
  const closed = await (await call(team + "/inbox?status=all", "staff")).json();
  assert.deepEqual(closed.requests.map(({ status }) => status).sort(), ["adopted", "rejected"]);
  assert.equal((await call("/adoption-requests/" + approved._id, approved.requesterEmail.split("@")[0], "DELETE")).status, 404);
  const publicPet = await (await call(petUrl)).json();
  assert.equal(publicPet.status, "adopted");
  assert.equal(publicPet.ownerEmail, undefined);
  const db = client.db(dbName);
  const requestId = new ObjectId(approved._id);
  const checkInPath = "/adoption-requests/" + approved._id + "/check-in/7";
  const concern = { concern: true, note: "Can you help with the food transition?" };
  assert.equal((await call(checkInPath, adopter, "POST", concern)).status, 409);
  await db.collection("adoptionRequests").updateOne({ _id: requestId, "checkIns.day": 7 },
    { $set: { "checkIns.$.dueAt": new Date(0) } });
  assert.equal((await call(checkInPath, "outsider", "POST", concern)).status, 409);
  assert.equal((await call(checkInPath, adopter, "POST", concern)).status, 204);
  assert.equal((await call(checkInPath, adopter, "POST", concern)).status, 409);
  const needsHelp = async () => (await (await call(team + "/inbox?due=check-in", "staff")).json()).requests;
  assert.equal((await needsHelp())[0]._id, approved._id);
  assert.equal((await call("/adoption-requests/" + approved._id + "/check-in-done", "staff", "PATCH", { day: 7 })).status, 204);
  assert.equal((await needsHelp()).length, 0);

  await client.db(dbName).collection("shelterWorkspaces").updateOne({ ownerUid: "owner" },
    { $set: { manualProUntil: new Date("2099-01-01") } });
  const template = { carePack: { instructions: "Keep fresh water available.", contact: "care@example.com" }, saveTemplate: true };
  assert.equal((await call(carePath, "staff", "PATCH", template)).status, 403);
  assert.equal((await call(carePath, "owner", "PATCH", template)).status, 204);
  const updatedPack = (await (await call(carePath, adopter)).json()).pack;
  assert.equal(updatedPack.brand, "Town Rescue");
  assert.equal(updatedPack.receivedAt, undefined);
  assert.equal((await call(carePath + "/acknowledge", adopter, "POST", { version: pack.version })).status, 409);
  assert.equal((await call("/shelters/application-form", "owner", "PUT", {
    questions: [{ label: "What is your experience with pets?", required: true }],
  })).status, 204);
  const tools = "/shelter-tools/" + workspace.id;
  const preview = await call(tools + "/import", "staff", "POST", {
    preview: true, csv: "petName,species,imageUrl\nNori,Cat,https://example.com/nori.jpg\nInvalid,Cat,not-a-url",
  });
  const validation = await preview.json();
  assert.equal(validation.valid, 1);
  assert.equal(validation.errors[0].row, 3);
  assert.equal(await client.db(dbName).collection("pets").countDocuments({ petName: "Nori" }), 0);
  assert.equal((await call(tools + "/import", "staff", "POST", { csv: "petName,species,imageUrl\nNori,Cat,https://example.com/nori.jpg" })).status, 201);
  const [nori] = (await (await call("/my-listings?workspaceId=" + workspace.id, "staff")).json()).filter(({ petName }) => petName === "Nori");
  const noriDetails = await (await call("/pets/" + nori._id)).json();
  const noriApplication = { petId: nori._id, pickupDate: "2099-01-01", formVersion: noriDetails.applicationForm.version };
  assert.equal((await call("/adoption-requests", "first", "POST", { ...noriApplication, answers: ["   "] })).status, 400);
  const noriRequest = await (await call("/adoption-requests", "first", "POST", { ...noriApplication, answers: ["Two years"] })).json();
  assert.equal((await call("/adoption-requests/" + noriRequest.insertedId + "/screen", "staff", "PATCH")).status, 204);
  assert.equal((await call("/adoption-requests/" + noriRequest.insertedId + "/interview", "staff", "PATCH", {
    at: "2098-12-31T11:00:00+06:00", location: "Shelter office",
  })).status, 204);
  assert.equal((await call("/adoption-requests/" + noriRequest.insertedId + "/reschedule", "first", "POST", {
    note: "Can we arrange a time in the afternoon?",
  })).status, 204);
  assert.equal((await call("/adoption-requests/" + noriRequest.insertedId + "/reschedule", "outsider", "POST", { note: "Different account" })).status, 409);
  const filtered = await (await call(team + "/inbox?status=all&q=nori", "staff")).json();
  assert.equal(filtered.requests.length, 1);
  assert.equal(filtered.requests[0].rescheduleRequest.note, "Can we arrange a time in the afternoon?");
  const exportResponse = await call(tools + "/export", "owner");
  assert.equal(exportResponse.status, 200);
  assert.match(await exportResponse.text(), /Nori/);
  assert.equal((await call(tools + "/export", "staff")).status, 403);
  assert.equal((await call(tools + "/foster", "staff", "POST", { caregiver: "Foster A", available: true })).status, 201);
  const { homes } = await (await call(tools + "/foster", "staff")).json();
  assert.equal((await call(tools + "/placements", "staff", "POST", { petId: nori._id, homeId: homes[0]._id })).status, 201);
  const { history } = await (await call(tools + "/foster", "owner")).json();
  assert.equal(history[0].pet, "Nori");
  const careUpdate = { vaccineDue: "2027-01-02", vetVisit: "2027-01-03", caregiverUpdate: "Eating normally." };
  assert.equal((await call(tools + "/placements/" + history[0]._id + "/care", "staff", "PATCH", careUpdate)).status, 204);
  const overdue = await db.collection("adoptionRequests").insertOne({
    workspaceId: new ObjectId(workspace.id), petName: "Nori", status: "pending", requestDate: new Date("2026-12-28T00:00:00Z"),
    assignee: { uid: "staff", email: "staff@example.com" },
  });
  const reminderTime = new Date("2027-01-02T04:00:00Z");
  await Promise.all([sendShelterReminders(db, reminderTime), sendShelterReminders(db, reminderTime)]);
  const automated = await db.collection("adoptionNotifications").find({ automationKey: { $exists: true } }).toArray();
  assert.equal(automated.length, 4);
  assert.equal(automated.find(({ automationKey }) => automationKey === "unanswered:" + overdue.insertedId).email, "staff@example.com");
  assert.equal(automated.find(({ automationKey }) => automationKey.startsWith("digest:")).email, "owner@example.com");
  assert.equal(automated.filter(({ automationKey }) => automationKey.startsWith("foster:")).length, 2);
  assert.equal((await call(tools + "/placements/" + history[0]._id + "/end", "staff", "PATCH")).status, 204);
  const pixels = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+XGZkAAAAASUVORK5CYII=", "base64");
  const upload = await fetch(base + "/pet-photos", {
    method: "POST", headers: { Authorization: "Bearer owner", "Content-Type": "image/png" }, body: pixels,
  });
  assert.equal(upload.status, 201);
  const photo = await call((await upload.json()).path);
  assert.equal(photo.headers.get("content-type"), "image/png");
  assert.deepEqual(Buffer.from(await photo.arrayBuffer()), pixels);
  assert.equal((await call(team + "/staff", "owner", "DELETE", { email: "staff@example.com" })).status, 204);
  assert.equal((await call(petUrl, "staff", "PATCH", { breed: "Changed" })).status, 403);
});
