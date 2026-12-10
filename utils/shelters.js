const express = require("express");
const Stripe = require("stripe");
const { ObjectId } = require("mongodb");
const { randomUUID } = require("node:crypto");
const { workspaceMembership, accessWorkspace } = require("./shelterAccess");
const { active, reviewing } = require("./adoptionRules");

const enabledStatuses = new Set(["active", "trialing"]);
const checkoutBlockedStatuses = new Set(["active", "trialing", "past_due", "unpaid", "incomplete", "paused"]);
const hasPro = (workspace, now = new Date()) =>
  enabledStatuses.has(workspace.stripeStatus) ||
  (workspace.manualProUntil instanceof Date && workspace.manualProUntil > now);

async function installShelters(app, { db, firebaseAuth, clientUrl, notifications }) {
  const workspaces = db.collection("shelterWorkspaces");
  const pets = db.collection("pets");
  const requests = db.collection("adoptionRequests");
  await workspaces.createIndex({ ownerUid: 1 }, { unique: true });
  await workspaces.createIndex({ stripeCustomer: 1 }, { unique: true, sparse: true });
  await workspaces.createIndex({ "staff.uid": 1 });
  await workspaces.createIndex({ "staff.email": 1 });

  const { STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, STRIPE_PRO_PRICE_ID } = process.env;
  const stripe = STRIPE_SECRET_KEY && STRIPE_WEBHOOK_SECRET && STRIPE_PRO_PRICE_ID
    ? new Stripe(STRIPE_SECRET_KEY, { timeout: 10000, maxNetworkRetries: 1 })
    : null;
  const dashboard = new URL("/dashboard/workspace", clientUrl).href;

  const matchingSubscriptions = async (customer) => {
    const matching = [];
    for await (const subscription of stripe.subscriptions.list({ customer, status: "all" })) {
      if (subscription.items.data.some(({ price }) => price.id === STRIPE_PRO_PRICE_ID)) {
        matching.push(subscription);
      }
    }
    return matching;
  };

  // Register before the app-wide JSON parser so Stripe can verify the original bytes.
  app.post("/billing/webhook", express.raw({ type: "application/json" }), async (req, res) => {
    if (!stripe) return res.sendStatus(503);
    let event;
    try {
      event = stripe.webhooks.constructEvent(req.body, req.get("stripe-signature"), STRIPE_WEBHOOK_SECRET);
    } catch {
      return res.sendStatus(400);
    }
    if (![
      "checkout.session.completed", "checkout.session.async_payment_succeeded",
      "customer.subscription.created", "customer.subscription.updated",
      "customer.subscription.deleted", "customer.subscription.paused", "customer.subscription.resumed",
    ].includes(event.type)) return res.sendStatus(200);

    const customer = event.data.object.customer;
    if (typeof customer !== "string") return res.sendStatus(200);
    const workspace = await workspaces.findOneAndUpdate(
      { stripeCustomer: customer },
      { $inc: { billingRevision: 1 } },
      { returnDocument: "after" },
    );
    if (!workspace) return res.sendStatus(200);

    const subscriptions = await matchingSubscriptions(customer);
    const current = subscriptions.find((item) => enabledStatuses.has(item.status)) ||
      subscriptions.find((item) => checkoutBlockedStatuses.has(item.status));
    await workspaces.updateOne(
      { _id: workspace._id, billingRevision: workspace.billingRevision },
      { $set: { stripeStatus: current?.status || "inactive" } },
    );
    return res.sendStatus(200);
  });

  const router = express.Router();
  router.use(express.json({ limit: "40kb" }));

  router.get("/public/:id", async (req, res) => {
    res.set("Cache-Control", "no-store");
    if (!ObjectId.isValid(req.params.id)) return res.sendStatus(404);
    const workspace = await workspaces.findOne({ _id: new ObjectId(req.params.id) });
    if (!workspace || !hasPro(workspace)) return res.sendStatus(404);
    const listings = await pets.find(
      { workspaceId: workspace._id, status: "available" },
      { projection: { petName: 1, species: 1, breed: 1, age: 1, gender: 1, imageUrl: 1, location: 1, adoptionFee: 1, status: 1 } },
    ).sort({ createdAt: -1 }).limit(24).toArray();
    return res.json({ name: workspace.name, description: workspace.description, nameBn: workspace.nameBn,
      descriptionBn: workspace.descriptionBn, pets: listings });
  });

  router.use(async (req, res, next) => {
    res.set("Cache-Control", "no-store");
    const token = req.get("authorization")?.match(/^Bearer (\S+)$/i)?.[1];
    if (!token) return res.sendStatus(401);
    let identity;
    try {
      identity = await firebaseAuth.verifyIdToken(token);
    } catch {
      return res.sendStatus(401);
    }
    if (!identity.email_verified || !identity.email) {
      return res.status(403).json({ message: "Verify your email to access your shelter workspace." });
    }
    req.shelterIdentity = identity;
    req.workspace = await workspaces.findOne({ ownerUid: identity.uid });
    return next();
  });

  router.get("/", (req, res) => {
    const workspace = req.workspace;
    res.json({
      checkoutEnabled: Boolean(stripe),
      workspace: workspace && {
        id: workspace._id, name: workspace.name, description: workspace.description,
        pro: hasPro(workspace), billingStatus: workspace.stripeStatus || "inactive",
        hasBillingAccount: Boolean(workspace.stripeCustomer),
        manualProUntil: workspace.manualProUntil,
        pilotRequested: Boolean(workspace.pilotRequestedAt),
        applicationForm: workspace.applicationForm,
        agreementTemplate: workspace.agreementTemplate,
        nameBn: workspace.nameBn, descriptionBn: workspace.descriptionBn,
      },
    });
  });

  router.get("/teams", async (req, res) => {
    const { uid, email } = req.shelterIdentity;
    const membership = workspaceMembership({ uid, emailVerified: true });
    const entries = await workspaces.find({
      $or: [...membership.$or, { staff: { $elemMatch: { email: email.toLowerCase(), uid: null } } }],
    }, { projection: { name: 1, ownerUid: 1, staff: 1 } }).sort({ name: 1 }).toArray();
    res.json(entries.map((entry) => ({
      id: entry._id,
      name: entry.name,
      role: entry.ownerUid === uid ? "owner" : entry.staff?.some((member) => member.uid === uid) ? "staff" : "invited",
      staff: entry.ownerUid === uid ? (entry.staff || []).map(({ email: memberEmail, uid: memberUid }) =>
        ({ email: memberEmail, active: Boolean(memberUid) })) : undefined,
    })));
  });

  router.post("/teams/:id/invite", async (req, res) => {
    const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
    if (!ObjectId.isValid(req.params.id) || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
        email === req.shelterIdentity.email.toLowerCase()) {
      return res.status(400).json({ message: "Enter a valid staff email address." });
    }
    const result = await workspaces.updateOne({
      _id: new ObjectId(req.params.id),
      ownerUid: req.shelterIdentity.uid,
      "staff.email": { $ne: email },
      "staff.24": { $exists: false },
    }, { $push: { staff: { email, uid: null, invitedAt: new Date() } } });
    if (!result.modifiedCount) return res.status(409).json({ message: "Invite unavailable. Check your access, team size, and existing invites." });
    await notifications?.add([{ email, title: "PawAdopt shelter invitation", message: "A shelter owner invited you to join their team.",
      path: "/dashboard/team" }]);
    return res.sendStatus(204);
  });

  router.post("/teams/:id/accept", async (req, res) => {
    if (!ObjectId.isValid(req.params.id)) return res.sendStatus(404);
    const { uid, email } = req.shelterIdentity;
    const result = await workspaces.updateOne({
      _id: new ObjectId(req.params.id),
      staff: { $elemMatch: { email: email.toLowerCase(), uid: null } },
      "staff.uid": { $ne: uid },
    }, { $set: { "staff.$[invite].uid": uid, "staff.$[invite].joinedAt": new Date() } }, {
      arrayFilters: [{ "invite.email": email.toLowerCase(), "invite.uid": null }],
    });
    return res.sendStatus(result.modifiedCount ? 204 : 404);
  });

  router.delete("/teams/:id/staff", async (req, res) => {
    if (!ObjectId.isValid(req.params.id) || typeof req.body?.email !== "string") return res.sendStatus(400);
    const result = await workspaces.updateOne(
      { _id: new ObjectId(req.params.id), ownerUid: req.shelterIdentity.uid },
      { $pull: { staff: { email: req.body.email.trim().toLowerCase() } } },
    );
    return res.sendStatus(result.matchedCount ? 204 : 404);
  });

  router.get("/teams/:id/inbox", async (req, res) => {
    const { uid } = req.shelterIdentity;
    const workspace = await accessWorkspace(workspaces, req.params.id, { uid, emailVerified: true });
    if (!workspace) return res.sendStatus(404);
    const status = req.query.status || "pending";
    if (![...reviewing, "active", "approved", "adopted", "rejected", "cancelled", "all"].includes(status)) return res.sendStatus(400);
    const page = Number(req.query.page || 1);
    if (!Number.isSafeInteger(page) || page < 1 || page > 10000) return res.sendStatus(400);
    const { application, q, assigned, due } = req.query;
    const filter = { workspaceId: workspace._id };
    if (application) {
      if (typeof application !== "string" || !ObjectId.isValid(application)) return res.sendStatus(400);
      filter._id = new ObjectId(application);
    } else {
      if (status !== "all" && !due) filter.status = status === "active" ? { $in: active } : status;
      if (q) {
        if (typeof q !== "string" || q.length > 100) return res.sendStatus(400);
        const literal = { $regex: q.replace(/[.*+?^$\{\}()|[\]\\]/g, "\\$&"), $options: "i" };
        filter.$or = [{ petName: literal }, { requesterName: literal }, { requesterEmail: literal }];
      }
      if (assigned && typeof assigned === "string") filter["assignee.uid"] = assigned === "unassigned" ? null : assigned;
      if (due === "check-in") {
        filter.checkIns = { $elemMatch: { concern: true, handledAt: null } };
      } else if (due === "unanswered") {
        filter.status = "pending";
        filter.firstResponseAt = null;
        filter.requestDate = { $lte: new Date(Date.now() - 172800000) };
      } else if (due) {
        if (!["today", "overdue"].includes(due)) return res.sendStatus(400);
        const now = new Date();
        const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dhaka", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
        const start = new Date(today + "T00:00:00+06:00");
        const end = new Date(start.getTime() + 86400000);
        filter.followUpAt = due === "overdue" ? { $lt: start } : { $gte: start, $lt: end };
      }
    }
    const results = await requests.find(filter).sort({ requestDate: -1, _id: -1 }).skip((page - 1) * 20).limit(21).toArray();
    const pro = hasPro(workspace);
    return res.json({ requests: results.slice(0, 20), hasMore: results.length > 20,
      pro, handoverTemplate: pro ? workspace.handoverTemplate : undefined, members: [
      { uid: workspace.ownerUid, email: workspace.ownerEmail },
      ...(workspace.staff || []).filter(({ uid }) => uid).map(({ uid, email }) => ({ uid, email })),
    ] });
  });

  router.put("/", async (req, res) => {
    const { name, description = "", nameBn = "", descriptionBn = "" } = req.body || {};
    if (typeof name !== "string" || name.trim().length < 2 || name.trim().length > 100 ||
        typeof description !== "string" || description.trim().length > 500 ||
        typeof nameBn !== "string" || nameBn.trim().length > 100 ||
        typeof descriptionBn !== "string" || descriptionBn.trim().length > 500) {
      return res.status(400).json({ message: "Enter a shelter name of 2–100 characters and a description of up to 500 characters." });
    }
    const { uid, email } = req.shelterIdentity;
    await workspaces.updateOne(
      { ownerUid: uid },
      { $set: { name: name.trim(), description: description.trim(), nameBn: nameBn.trim(), descriptionBn: descriptionBn.trim(), ownerEmail: email },
        $setOnInsert: { createdAt: new Date() } },
      { upsert: true },
    );
    return res.sendStatus(204);
  });

  router.use((req, res, next) => req.workspace
    ? next()
    : res.status(404).json({ message: "Create your shelter workspace first." }));

  router.post("/pilot", async (req, res) => {
    await workspaces.updateOne(
      { _id: req.workspace._id, pilotRequestedAt: { $exists: false } },
      { $set: { pilotRequestedAt: new Date() } },
    );
    res.sendStatus(204);
  });

  router.put("/agreement-template", async (req, res) => {
    const body = req.body?.text;
    if (typeof body !== "string" || body.length > 8000) return res.status(400).json({ message: "Enter up to 8,000 characters." });
    const template = body.trim() ? { text: body.trim(), version: randomUUID(), updatedAt: new Date() } : null;
    await workspaces.updateOne({ _id: req.workspace._id }, { $set: { agreementTemplate: template } });
    res.sendStatus(204);
  });
  router.put("/application-form", async (req, res) => {
    if (!hasPro(req.workspace)) return res.status(403).json({ message: "Shelter Pro is required." });
    const questions = req.body?.questions;
    if (!Array.isArray(questions) || questions.length > 8 || questions.some((item) =>
      typeof item?.label !== "string" || !item.label.trim() || item.label.trim().length > 200 || typeof item.required !== "boolean")) {
      return res.status(400).json({ message: "Enter up to eight questions, with at most 200 characters each." });
    }
    await workspaces.updateOne({ _id: req.workspace._id }, { $set: { applicationForm: {
      version: randomUUID(), questions: questions.map(({ label, required }) => ({ label: label.trim(), required })),
    } } });
    res.sendStatus(204);
  });

  router.get("/insights", async (req, res) => {
    if (!hasPro(req.workspace)) return res.status(403).json({ message: "Shelter Pro is required." });
    const workspaceId = req.workspace._id;
    const [available, adopted, pending, received] = await Promise.all([
      pets.countDocuments({ workspaceId, status: "available" }),
      pets.countDocuments({ workspaceId, status: "adopted" }),
      requests.countDocuments({ workspaceId, status: { $in: reviewing } }),
      requests.countDocuments({ workspaceId }),
    ]);
    const metrics = typeof requests.aggregate === "function" ? await requests.aggregate([
      { $match: { workspaceId } },
      { $group: {
        _id: null,
        firstResponseHours: { $avg: { $cond: ["$firstResponseAt", { $divide: [{ $subtract: ["$firstResponseAt", "$requestDate"] }, 3600000] }, null] } },
        oldestPending: { $max: { $cond: [{ $in: ["$status", reviewing] }, { $divide: [{ $subtract: [new Date(), "$requestDate"] }, 3600000] }, null] } },
        completedHandovers: { $sum: { $cond: ["$handoverAt", 1, 0] } },
      } },
      { $project: { _id: 0 } },
    ]).next() : null;
    return res.json({ available, adopted, pending, received, ...metrics });
  });

  router.post("/checkout", async (req, res) => {
    if (!stripe) return res.status(503).json({ message: "Online billing is unavailable. Request a Pro pilot." });
    const workspace = req.workspace;
    const lease = randomUUID();
    const locked = await workspaces.updateOne(
      { _id: workspace._id, $or: [{ checkoutLockUntil: { $exists: false } }, { checkoutLockUntil: { $lt: new Date() } }] },
      { $set: { checkoutLockUntil: new Date(Date.now() + 300000), checkoutLease: lease } },
    );
    if (!locked.modifiedCount) return res.status(409).json({ message: "Checkout is already starting. Try again shortly." });
    try {
      if (workspace.manualProUntil > new Date()) {
        return res.status(409).json({ message: "Your manual Pro access is already active." });
      }
      let customer = workspace.stripeCustomer;
      if (!customer) {
        const account = await stripe.customers.create(
          { metadata: { workspaceId: String(workspace._id) } },
          { idempotencyKey: `shelter-customer-${workspace._id}` },
        );
        customer = account.id;
        await workspaces.updateOne({ _id: workspace._id }, { $set: { stripeCustomer: customer } });
      }
      if ((await matchingSubscriptions(customer)).some(({ status }) => checkoutBlockedStatuses.has(status))) {
        return res.status(409).json({ message: "A subscription already exists. Open billing to manage it." });
      }
      const open = await stripe.checkout.sessions.list({ customer, status: "open", limit: 10 });
      const existing = open.data.find((item) => item.mode === "subscription" && item.url);
      if (existing) return res.json({ url: existing.url });
      const price = await stripe.prices.retrieve(STRIPE_PRO_PRICE_ID);
      if (!price.active || price.currency !== "usd" || price.unit_amount !== 1900 ||
          price.recurring?.interval !== "month" || price.recurring?.interval_count !== 1 ||
          price.recurring?.usage_type !== "licensed") {
        return res.status(503).json({ message: "Online billing is unavailable. Request a Pro pilot." });
      }
      const session = await stripe.checkout.sessions.create({
        customer, mode: "subscription", line_items: [{ price: price.id, quantity: 1 }],
        success_url: `${dashboard}?tab=billing&billing=returned`, cancel_url: `${dashboard}?tab=billing`,
      });
      return res.json({ url: session.url });
    } finally {
      await workspaces.updateOne({ _id: workspace._id, checkoutLease: lease },
        { $unset: { checkoutLockUntil: "", checkoutLease: "" } });
    }
  });

  router.post("/portal", async (req, res) => {
    if (!stripe || !req.workspace.stripeCustomer) return res.sendStatus(404);
    const session = await stripe.billingPortal.sessions.create({
      customer: req.workspace.stripeCustomer, return_url: `${dashboard}?tab=billing`,
    });
    return res.json({ url: session.url });
  });

  app.use("/shelters", router);
}

module.exports = installShelters;
module.exports.hasPro = hasPro;
