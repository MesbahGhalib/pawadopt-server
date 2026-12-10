const express = require("express");
const { createHash } = require("node:crypto");
const { Binary, ObjectId } = require("mongodb");
const { z } = require("zod");
const { accessWorkspace } = require("./shelterAccess");
const { hasPro } = require("./shelters");

async function installFosterExpenses(app, router, { db, client, verifyToken, imageType }) {
  const claims = db.collection("fosterExpenses");
  const placements = db.collection("fosterPlacements");
  const shelters = db.collection("shelterWorkspaces");
  const projection = { receipt: 0, receiptHash: 0, submissionId: 0, uid: 0 };
  await claims.createIndex({ uid: 1, submissionId: 1 }, { unique: true });
  await claims.createIndex({ workspaceId: 1, createdAt: -1 });
  await placements.createIndex({ caregiverEmail: 1, active: 1 });
  const pro = (req, res, next) => hasPro(req.workspace) ? next() : res.status(403).json({ message: "Shelter Pro is required." });

  router.patch("/:workspaceId/placements/:id/expense-contact", pro, async (req, res) => {
    const input = req.body?.email;
    const email = z.union([z.email(), z.literal("")]).safeParse(typeof input === "string" ? input.trim().toLowerCase() : input);
    if (!ObjectId.isValid(req.params.id) || !email.success) return res.sendStatus(400);
    const result = await placements.updateOne({ _id: new ObjectId(req.params.id), workspaceId: req.workspace._id, active: true },
      email.data ? { $set: { caregiverEmail: email.data } } : { $unset: { caregiverEmail: "" } });
    res.sendStatus(result.matchedCount ? 204 : 404);
  });
  router.get("/:workspaceId/expenses", async (req, res) => {
    res.json(await claims.find({ workspaceId: req.workspace._id }, { projection }).sort({ createdAt: -1 }).toArray());
  });
  router.patch("/:workspaceId/expenses/:id", pro, async (req, res) => {
    const status = req.body?.status;
    if (!ObjectId.isValid(req.params.id) || !["approved", "reimbursed"].includes(status)) return res.sendStatus(400);
    const scope = { _id: new ObjectId(req.params.id), workspaceId: req.workspace._id };
    const result = await claims.updateOne({ ...scope, status: status === "approved" ? "submitted" : "approved" }, {
      $set: { status, [status + "By"]: req.decoded.email, [status + "At"]: new Date() },
    });
    if (result.matchedCount || await claims.countDocuments({ ...scope, status })) return res.sendStatus(204);
    return res.status(409).json({ message: "Refresh this claim and check its current status." });
  });

  app.use("/foster-expenses", verifyToken, (req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    return req.decoded.uid && req.decoded.emailVerified ? next() : res.sendStatus(403);
  });
  app.get("/foster-expenses", async (req, res) => {
    const assigned = await placements.find({ caregiverEmail: req.decoded.email.toLowerCase(), active: true },
      { projection: { pet: 1, workspaceId: 1 } }).toArray();
    const teams = await shelters.find({ _id: { $in: assigned.map((item) => item.workspaceId) } },
      { projection: { name: 1, stripeStatus: 1, manualProUntil: 1 } }).toArray();
    const names = new Map(teams.filter((team) => hasPro(team)).map((team) => [String(team._id), team.name]));
    res.json({ placements: assigned.filter((item) => names.has(String(item.workspaceId))).map((item) => ({
      _id: item._id, pet: item.pet, shelter: names.get(String(item.workspaceId)) })),
      claims: await claims.find({ uid: req.decoded.uid }, { projection }).sort({ createdAt: -1 }).toArray() });
  });
  app.get("/foster-expenses/:id/receipt", async (req, res) => {
    if (!ObjectId.isValid(req.params.id)) return res.sendStatus(400);
    const filter = { _id: new ObjectId(req.params.id) };
    const claim = await claims.findOne(filter, { projection: { uid: 1, workspaceId: 1 } });
    if (!claim || (claim.uid !== req.decoded.uid && !await accessWorkspace(shelters, claim.workspaceId, req.decoded))) return res.sendStatus(404);
    const file = await claims.findOne(filter, { projection: { receipt: 1, type: 1 } });
    res.set("X-Content-Type-Options", "nosniff").type(file.type).send(file.receipt.value());
  });
  app.post("/foster-expenses/:placementId", express.raw({ type: ["image/png", "image/jpeg", "image/webp"], limit: "2mb" }), async (req, res) => {
    const amountMinor = Number(req.query.amountMinor);
    const submissionId = req.get("Idempotency-Key");
    const type = imageType(req.body);
    if (!ObjectId.isValid(req.params.placementId) || !z.uuid().safeParse(submissionId).success ||
        !Number.isSafeInteger(amountMinor) || amountMinor < 1 || amountMinor > 100000000 ||
        !type || type !== req.get("Content-Type")) {
      return res.status(400).json({ message: "Choose a placement, enter up to ৳1,000,000 and attach a JPEG, PNG or WebP receipt up to 2 MB." });
    }
    const placementId = new ObjectId(req.params.placementId);
    const uid = req.decoded.uid;
    const receiptHash = createHash("sha256").update(req.body).digest("hex");
    const existing = () => claims.findOne({ uid, submissionId }, { projection: { amountMinor: 1, placementId: 1, receiptHash: 1 } });
    const replay = (prior) => prior.amountMinor === amountMinor && prior.placementId.equals(placementId) && prior.receiptHash === receiptHash
      ? res.status(200).json({ id: prior._id }) : res.status(409).json({ message: "This submission already contains a different receipt or amount." });
    const prior = await existing();
    if (prior) return replay(prior);
    try {
      const result = await client.withSession((session) => session.withTransaction(async () => {
        const now = new Date();
        const placement = await placements.findOneAndUpdate({ _id: placementId, caregiverEmail: req.decoded.email.toLowerCase(), active: true },
          { $set: { lastExpenseAt: now } }, { session });
        if (!placement) throw Object.assign(new Error("This placement is unavailable."), { status: 404 });
        const shelter = await shelters.findOne({ _id: placement.workspaceId }, { session });
        if (!shelter || !hasPro(shelter)) throw Object.assign(new Error("Shelter Pro is required."), { status: 403 });
        return claims.insertOne({ uid, submissionId, placementId, workspaceId: shelter._id, shelter: shelter.name,
          petId: placement.petId, pet: placement.pet, caregiver: req.decoded.email, amountMinor, currency: "BDT",
          createdAt: now, status: "submitted", receiptHash, type, receipt: new Binary(req.body) }, { session });
      }));
      return res.status(201).json({ id: result.insertedId });
    } catch (error) {
      if (error.code !== 11000) throw error;
      return replay(await existing());
    }
  });
}

module.exports = { installFosterExpenses };
