const { test } = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const express = require("express");
const Stripe = require("stripe");
const { ObjectId } = require("mongodb");
const installShelters = require("../utils/shelters");
const { accessWorkspace, canManageListing } = require("../utils/shelterAccess");

test("shelter pilot activates only after an operator grant and expires", async (t) => {
  const ownerUid = "shelter-owner";
  const ownerEmail = "shelter@example.com";
  const id = new ObjectId();
  let workspace;
  const workspaces = {
    createIndex: async () => {},
    findOne: async (filter) => {
      if (!workspace) return null;
      if (filter.ownerUid === workspace.ownerUid || filter._id?.equals(workspace._id)) return workspace;
      return null;
    },
    updateOne: async (filter, update) => {
      if (filter.ownerUid === ownerUid) workspace = { _id: id, ownerUid, ...update.$set };
      if (filter._id?.equals(id) && !workspace.pilotRequestedAt) Object.assign(workspace, update.$set);
    },
  };
  const listings = {
    countDocuments: async (filter) => {
      assert.deepEqual(filter.workspaceId, id);
      return 2;
    },
    find: (filter, options) => {
      assert.deepEqual(filter, { workspaceId: id, status: "available" });
      assert.equal(options.projection.ownerEmail, undefined);
      return { sort: () => ({ limit: () => ({ toArray: async () => [{ petName: "Milo" }] }) }) };
    },
  };
  const app = express();
  await installShelters(app, {
    db: { collection: (name) => name === "shelterWorkspaces" ? workspaces : listings },
    firebaseAuth: {
      verifyIdToken: async (token) => ({
        uid: token === "other" ? "different-owner" : ownerUid,
        email: ownerEmail,
        email_verified: token !== "unverified",
      }),
    },
    clientUrl: "http://localhost:5173",
  });
  const server = app.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}/shelters`;
  const call = (path, token, method = "GET", data) => fetch(`${base}${path}`, {
    method,
    headers: {
      ...(token && { Authorization: `Bearer ${token}` }),
      ...(data && { "Content-Type": "application/json" }),
    },
    body: data && JSON.stringify(data),
  });
  assert.equal((await call("")).status, 401);
  assert.equal((await call("", "unverified")).status, 403);
  assert.equal((await call("", "owner", "PUT", { name: "Town Rescue", pro: true })).status, 204);
  assert.equal((await (await call("", "owner")).json()).workspace.pro, false);
  assert.equal((await (await call("", "other")).json()).workspace, null);
  assert.equal((await call("/pilot", "owner", "POST")).status, 204);
  assert.equal((await (await call("", "owner")).json()).workspace.pilotRequested, true);
  assert.equal((await call("/insights", "owner")).status, 403);
  assert.equal((await call(`/public/${id}`)).status, 404);

  workspace.manualProUntil = new Date(Date.now() + 60000);
  assert.equal((await (await call("/insights", "owner")).json()).pending, 2);
  assert.deepEqual((await (await call(`/public/${id}`)).json()).pets, [{ petName: "Milo" }]);
  assert.equal((await call("/insights", "other")).status, 404);
  workspace.manualProUntil = new Date(0);
  assert.equal((await call(`/public/${id}`)).status, 404);
  assert.equal((await call("/insights", "owner")).status, 403);
});

test("workspace access is UID-based and revoked staff cannot manage shelter pets", async () => {
  const id = new ObjectId();
  const workspace = { _id: id, ownerUid: "owner", staff: [{ uid: "staff" }, { uid: null }] };
  const collection = {
    findOne: async (query) => {
      assert(query._id.equals(id));
      const [owner, staff] = query.$or;
      const uid = staff["staff.uid"];
      assert.equal(uid, owner.ownerUid);
      return workspace.ownerUid === uid || workspace.staff.some((member) => member.uid === uid) ? workspace : null;
    },
  };
  const staff = { uid: "staff", email: "staff@example.com", emailVerified: true };
  const personalPet = { ownerEmail: "owner@example.com" };
  const shelterPet = { workspaceId: id, ...personalPet };
  assert.equal(await canManageListing(collection, shelterPet, staff), true);
  assert.equal(await canManageListing(collection, personalPet, staff), false);
  assert.equal(await accessWorkspace(collection, id, { ...staff, emailVerified: false }), null);
  assert.equal(await accessWorkspace(collection, id, { ...staff, uid: "unrelated" }), null);
  assert.equal(await canManageListing(collection, shelterPet, { ...staff, uid: "owner" }), true);
  workspace.staff = [];
  assert.equal(await canManageListing(collection, shelterPet, staff), false);
});

test("team routes bind an invite to a verified address and keep management with the owner", async (t) => {
  const id = new ObjectId();
  const identities = {
    owner: { uid: "owner", email: "owner@example.com", email_verified: true },
    staff: { uid: "staff", email: "staff@example.com", email_verified: true },
    outsider: { uid: "outsider", email: "outsider@example.com", email_verified: true },
    unverified: { uid: "unverified", email: "staff@example.com", email_verified: false },
  };
  const team = { _id: id, ownerUid: "owner", name: "Town Rescue", staff: [] };
  const workspaces = {
    createIndex: async () => {},
    findOne: async (query) => {
      const uid = query.ownerUid || query.$or?.[0].ownerUid;
      return uid === "owner" || (query._id?.equals(id) && team.staff.some((member) => member.uid === uid))
        ? team : null;
    },
    updateOne: async (query, update, options) => {
      assert(query._id.equals(id));
      if (query.ownerUid && query.ownerUid !== team.ownerUid) return { modifiedCount: 0, matchedCount: 0 };
      if (update.$push) {
        team.staff.push(update.$push.staff);
      } else if (update.$pull) {
        team.staff = team.staff.filter(({ email }) => email !== update.$pull.staff.email);
      } else {
        const email = query.staff.$elemMatch.email;
        assert.deepEqual(options.arrayFilters, [{ "invite.email": email, "invite.uid": null }]);
        const invite = team.staff.find((member) => member.email === email && member.uid === null);
        if (!invite) return { modifiedCount: 0 };
        invite.uid = update.$set["staff.$[invite].uid"];
      }
      return { modifiedCount: 1, matchedCount: 1 };
    },
  };
  const requests = {
    find: (filter) => {
      assert.deepEqual(filter, { workspaceId: id, status: "pending" });
      return { sort: () => ({ skip: () => ({ limit: () => ({ toArray: async () => [{ petName: "Milo" }] }) }) }) };
    },
  };
  const app = express();
  await installShelters(app, {
    db: { collection: (name) => name === "shelterWorkspaces" ? workspaces : requests },
    firebaseAuth: { verifyIdToken: async (token) => identities[token] },
    clientUrl: "http://localhost:5173",
  });
  const server = app.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}/shelters/teams/${id}`;
  const call = (path, token, method = "GET", data) => fetch(`${base}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: data && JSON.stringify(data),
  });
  assert.equal((await call("/invite", "owner", "POST", { email: "Staff@example.com" })).status, 204);
  assert.equal((await call("/accept", "outsider", "POST")).status, 404);
  assert.equal((await call("/accept", "unverified", "POST")).status, 403);
  assert.equal((await call("/inbox", "staff")).status, 404);
  assert.equal((await call("/accept", "staff", "POST")).status, 204);
  assert.deepEqual((await (await call("/inbox", "staff")).json()).requests, [{ petName: "Milo" }]);
  assert.equal((await call("/invite", "staff", "POST", { email: "guest@example.com" })).status, 409);
  assert.equal((await call("/staff", "owner", "DELETE", { email: "staff@example.com" })).status, 204);
  assert.equal((await call("/inbox", "staff")).status, 404);
});

test("Stripe webhook verifies the original body before the JSON parser", async (t) => {
  const secret = "whsec_test_shelter";
  const values = { STRIPE_SECRET_KEY: "sk_test_shelter", STRIPE_WEBHOOK_SECRET: secret, STRIPE_PRO_PRICE_ID: "price_test" };
  for (const [name, value] of Object.entries(values)) {
    const original = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (original === undefined) delete process.env[name];
      else process.env[name] = original;
    });
  }
  const app = express();
  await installShelters(app, {
    db: { collection: () => ({ createIndex: async () => {} }) },
    clientUrl: "http://localhost:5173",
  });
  app.use(express.json());
  const server = app.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const stripe = new Stripe(values.STRIPE_SECRET_KEY);
  const payload = JSON.stringify({ type: "customer.created", data: { object: {} } }, null, 2);
  const signature = stripe.webhooks.generateTestHeaderString({ payload, secret });
  const send = (body) => fetch(`http://127.0.0.1:${server.address().port}/billing/webhook`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Stripe-Signature": signature },
    body,
  });
  assert.equal((await send(payload)).status, 200);
  assert.equal((await send(payload.trim() + " ")).status, 400);
});
