const { test } = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const { randomUUID } = require("node:crypto");
const { MongoClient } = require("mongodb");
const createApp = require("../index");

const uri = process.env.PAWADOPT_TEST_DB_URI;
test("marketplace requests and community reports are moderated and enforce ownership", {
  skip: uri ? false : "Set PAWADOPT_TEST_DB_URI to a disposable MongoDB replica set.",
}, async (t) => {
  const client = await new MongoClient(uri).connect();
  const dbName = "pawadopt_test_" + randomUUID().replaceAll("-", "");
  const previousReviewers = process.env.MARKETPLACE_REVIEWER_UIDS;
  process.env.MARKETPLACE_REVIEWER_UIDS = "reviewer";
  let listener;
  t.after(async () => {
    if (previousReviewers === undefined) delete process.env.MARKETPLACE_REVIEWER_UIDS;
    else process.env.MARKETPLACE_REVIEWER_UIDS = previousReviewers;
    if (listener) await new Promise((resolve) => listener.close(resolve));
    await client.db(dbName).dropDatabase();
    await client.close();
  });
  const app = await createApp({
    dbName, client, allowedOrigins: ["http://localhost:5173"],
    firebaseAuth: { verifyIdToken: async (uid) => ({ uid, email: uid + "@example.com", email_verified: uid !== "unverified" }) },
  });
  listener = app.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const base = "http://127.0.0.1:" + listener.address().port;
  const request = (path, user, method = "GET", body) => fetch(base + path, {
    method,
    headers: {
      ...(user && { Authorization: "Bearer " + user }),
      ...(body && { "Content-Type": "application/json" }),
    },
    body: body && JSON.stringify(body),
  });
  const call = (path, user, method, body) => request("/marketplace" + path, user, method, body);

  const offer = { title: "Overnight cat boarding", business: "Town Pets", category: "boarding", district: "Dhaka",
    area: "Mirpur", description: "Private cat boarding, per night.", priceBdt: 850,
    availableDates: ["2099-01-01", "2099-01-06", "2099-01-09"] };
  assert.equal((await call("/offers", "unverified", "POST", offer)).status, 403);
  const created = await call("/offers", "provider", "POST", offer);
  assert.equal(created.status, 201);
  const { id } = await created.json();
  assert.equal((await (await call("/catalog")).json()).offers.length, 0);
  assert.equal((await call("/review", "provider")).status, 403);
  assert.equal((await call("/review/" + id, "reviewer", "PATCH", { decision: "publish", revision: 1 })).status, 204);

  const catalog = await (await call("/catalog?district=dHAKA")).json();
  assert.equal(catalog.offers.length, 1);
  assert.equal(catalog.offers[0].providerEmail, undefined);
  assert.equal((await call("/catalog?page=0")).status, 400);

  const createRequest = (body) => call("/offers/" + id + "/requests", "customer", "POST", body);
  assert.equal((await createRequest({ day: "2099-01-01" })).status, 400);
  assert.equal((await createRequest({ day: "2099-02-30", endDay: "2099-03-01" })).status, 400);
  for (const day of ["2099-01-02", "2099-01-03", "2099-01-04"]) {
    assert.equal((await createRequest({ day, endDay: "2099-01-07" })).status, 409);
  }
  const bookings = await Promise.all([
    createRequest({ day: "2099-01-01", endDay: "2099-01-03" }),
    createRequest({ day: "2099-01-01", endDay: "2099-01-03" }),
  ]);
  assert.deepEqual(bookings.map(({ status }) => status).sort(), [201, 409]);
  const { id: bookingId } = await bookings.find(({ status }) => status === 201).json();
  const booking = "/requests/" + bookingId;
  assert.equal((await call(booking + "/confirm", "outsider", "PATCH")).status, 404);
  assert.equal((await call(booking + "/confirm", "customer", "PATCH")).status, 404);
  const terms = { quoteBdt: 1700, time: "12:30", nextStep: "Bring your carrier to reception" };
  assert.equal((await call(booking + "/confirm", "provider", "PATCH", terms)).status, 204);
  for (const day of ["2099-01-02", "2099-01-03", "2099-01-04"]) {
    assert.equal((await call(booking + "/reschedule", "customer", "PATCH", { day })).status, 409);
  }
  assert.equal((await call(booking + "/reschedule", "customer", "PATCH", { day: "2099-01-09" })).status, 204);
  assert.equal((await call("/offers/" + id, "provider", "PUT", { ...offer, availableDates: ["2099-01-01", "2099-01-06"] })).status, 204);
  assert.equal((await call(booking + "/confirm", "provider", "PATCH", terms)).status, 409);
  assert.equal((await (await call("/me", "customer")).json()).sent[0].day, "2099-01-01");
  assert.equal((await call("/offers/" + id, "provider", "PUT", offer)).status, 204);
  assert.equal((await call(booking + "/confirm", "provider", "PATCH", terms)).status, 204);
  assert.equal((await call(booking + "/reschedule", "customer", "PATCH", { day: "2099-01-06" })).status, 204);
  assert.equal((await call(booking + "/confirm", "provider", "PATCH", terms)).status, 204);
  const rescheduled = (await (await call("/me", "customer")).json()).sent[0];
  assert.equal(rescheduled.day, "2099-01-06");
  assert.equal(rescheduled.endDay, "2099-01-08");
  assert.equal(rescheduled.confirmation.quoteBdt, 1700);
  assert.equal((await call(booking + "/cancel", "customer", "PATCH")).status, 409);
  assert.equal((await call(booking + "/complete", "provider", "PATCH")).status, 204);
  assert.equal((await (await call("/me", "customer")).json()).sent[0].status, "completed");
  assert.equal((await (await call("/me", "outsider")).json()).incoming.length, 0);

  const edited = { ...offer, title: "Cat food", category: "supplies", priceBdt: 500, stock: 2 };
  assert.equal((await call("/offers/" + id, "provider", "PUT", edited)).status, 204);
  assert.equal((await call("/review/" + id, "reviewer", "PATCH", { decision: "publish", revision: 1 })).status, 409);
  assert.equal((await call("/review/" + id, "reviewer", "PATCH", { decision: "publish", revision: 4 })).status, 204);
  assert.equal((await createRequest({ day: "2099-01-01" })).status, 400);
  const buyer = await createRequest({ quantity: 2 });
  const otherBuyer = await call("/offers/" + id + "/requests", "buyer-two", "POST", { quantity: 2 });
  assert.equal(buyer.status, 201);
  assert.equal(otherBuyer.status, 201);
  const orderIds = [(await buyer.json()).id, (await otherBuyer.json()).id];
  const confirmations = await Promise.all(orderIds.map((orderId) => call("/requests/" + orderId + "/confirm", "provider", "PATCH")));
  assert.deepEqual(confirmations.map(({ status }) => status).sort(), [204, 409]);
  assert.equal((await (await call("/catalog")).json()).offers[0].stock, 0);
  const winner = confirmations.findIndex(({ status }) => status === 204);
  assert.equal((await call("/offers/" + id, "provider", "PUT", { ...edited, stock: undefined })).status, 409);
  assert.equal((await call("/offers/" + id, "provider", "PUT", offer)).status, 409);
  assert.equal((await call("/requests/" + orderIds[winner] + "/withdraw-confirmed",
    winner === 0 ? "customer" : "buyer-two", "PATCH")).status, 204);
  assert.equal((await (await call("/catalog")).json()).offers[0].stock, 2);
  assert.equal((await call("/offers/" + id + "/pause", "provider", "POST")).status, 204);
  assert.equal((await createRequest({ quantity: 1 })).status, 404);

  const posted = await request("/community-reports", "reporter", "POST", {
    kind: "lost", title: "Lost cat", district: "Dhaka", area: "Mirpur", description: "Grey cat with white paws", photo: "",
  });
  assert.equal(posted.status, 201);
  const { id: reportId } = await posted.json();
  const report = "/community-reports/" + reportId;
  assert.equal((await (await request("/community-reports")).json()).reports.length, 0);
  assert.equal((await request(report + "/review", "reporter", "PATCH", { state: "published" })).status, 403);
  assert.equal((await request(report + "/review", "reviewer", "PATCH", { state: "published" })).status, 204);
  const [publicReport] = (await (await request("/community-reports?kind=lost")).json()).reports;
  assert.equal(publicReport.title, "Lost cat");
  assert.equal(publicReport.ownerUid, undefined);
  assert.equal((await request(report + "/tips", "customer", "POST", { message: "Saw a matching cat nearby." })).status, 201);
  assert.equal((await request(report + "/tips", "outsider")).status, 404);
  const [tip] = await (await request(report + "/tips", "reporter")).json();
  assert.equal(tip.contact, "customer@example.com");
  assert.equal((await request(report + "/close", "reporter", "PATCH")).status, 204);
  assert.equal((await (await request("/community-reports")).json()).reports.length, 0);
});
