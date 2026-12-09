const express = require("express");
const { ObjectId } = require("mongodb");
const { z } = require("zod");

const kind = z.enum(["lost", "found", "rescue"]);
const text = (max) => z.string().trim().min(2).max(max);
const reportData = z.object({
  kind, title: text(120), district: text(60), area: text(100), description: text(1200),
  photo: z.string().trim().max(2048).refine((value) => !value || /^\/pet-photos\/[a-f0-9]{24}$/i.test(value) ||
    (URL.canParse(value) && new URL(value).protocol === "https:")),
});
const publicFields = { kind: 1, title: 1, district: 1, area: 1, description: 1, photo: 1, createdAt: 1 };

async function createCommunityRouter({ db, verifyToken, reviewers }) {
  const router = express.Router();
  const reports = db.collection("communityReports");
  const tips = db.collection("communityTips");
  await reports.createIndex({ state: 1, _id: -1 });
  await reports.createIndex({ state: 1, kind: 1, _id: -1 });
  await reports.createIndex({ ownerUid: 1, createdAt: -1 });
  await tips.createIndex({ reportId: 1, createdAt: -1 });
  await tips.createIndex({ reportId: 1, authorUid: 1 }, { unique: true });

  router.get("/", async (req, res) => {
    const query = z.object({ kind: kind.optional(), before: z.string().optional(), report: z.string().optional(),
      area: z.string().trim().max(80).optional() }).safeParse(req.query);
    if (!query.success) return res.sendStatus(400);
    const { kind: selected, before, report, area } = query.data;
    if ((before && !ObjectId.isValid(before)) || (report && !ObjectId.isValid(report))) return res.sendStatus(400);
    const literal = area && { $regex: area.replace(/[.*+?^$\{\}()|[\]\\]/g, "\\$&"), $options: "i" };
    const records = await reports.find({
      state: "published", ...(selected && { kind: selected }), ...(before && { _id: { $lt: new ObjectId(before) } }),
      ...(report && { _id: new ObjectId(report) }), ...(literal && { $or: [{ area: literal }, { district: literal }] }),
    }, { projection: publicFields }).sort({ _id: -1 }).limit(21).toArray();
    res.json({ reports: records.slice(0, 20), next: records.length > 20 ? records[19]._id : null,
      responder: process.env.COMMUNITY_RESPONDER_URL?.startsWith("https://") ? process.env.COMMUNITY_RESPONDER_URL : null });
  });

  router.use(verifyToken, (req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (!req.decoded.uid || !req.decoded.emailVerified) return res.status(403).json({ message: "A verified email is required." });
    return next();
  });

  router.get("/mine", async (req, res) => {
    const uid = req.decoded.uid;
    const [mine, queue] = await Promise.all([
      reports.find({ ownerUid: uid }, { projection: { ...publicFields, state: 1, reviewReason: 1 } }).sort({ createdAt: -1 }).limit(50).toArray(),
      reviewers.has(uid)
        ? reports.find({ state: "pending", ownerUid: { $ne: uid } }, { projection: publicFields }).sort({ createdAt: 1 }).limit(50).toArray()
        : [],
    ]);
    return res.json({ mine, queue });
  });

  router.post("/", async (req, res) => {
    const data = reportData.safeParse(req.body);
    if (!data.success) return res.status(400).json({ message: "Enter a report type, location, description, and optional HTTPS photo URL." });
    const result = await reports.insertOne({
      ...data.data, state: "pending", ownerUid: req.decoded.uid, createdAt: new Date(),
    });
    return res.status(201).json({ id: result.insertedId });
  });

  router.use("/:id", (req, res, next) => {
    if (!ObjectId.isValid(req.params.id)) return res.sendStatus(400);
    req.communityReportId = new ObjectId(req.params.id);
    return next();
  });

  router.patch("/:id/review", async (req, res) => {
    if (!reviewers.has(req.decoded.uid)) return res.sendStatus(403);
    const state = req.body?.state;
    if (!["published", "rejected"].includes(state)) return res.sendStatus(400);
    const reason = text(500).safeParse(req.body?.reason);
    if (state === "rejected" && !reason.success) return res.status(400).json({ message: "Enter a reason for the report owner." });
    const result = await reports.updateOne(
      { _id: req.communityReportId, state: "pending", ownerUid: { $ne: req.decoded.uid } },
      { $set: { state, reviewedAt: new Date(), reviewedBy: req.decoded.uid, ...(state === "rejected" && { reviewReason: reason.data }) } },
    );
    return res.sendStatus(result.modifiedCount ? 204 : 409);
  });

  router.patch("/:id/close", async (req, res) => {
    const result = await reports.updateOne(
      { _id: req.communityReportId, ownerUid: req.decoded.uid, state: { $in: ["pending", "published"] } },
      { $set: { state: "closed", closedAt: new Date() } },
    );
    return res.sendStatus(result.modifiedCount ? 204 : 404);
  });

  router.post("/:id/tips", async (req, res) => {
    const message = text(1000).safeParse(req.body?.message);
    if (!message.success) return res.status(400).json({ message: "Enter a message up to 1,000 characters." });
    const reportId = req.communityReportId;
    if (!(await reports.findOne({ _id: reportId, state: "published", ownerUid: { $ne: req.decoded.uid } }))) {
      return res.sendStatus(404);
    }
    try {
      await tips.insertOne({ reportId, authorUid: req.decoded.uid,
        contact: req.decoded.email, message: message.data, createdAt: new Date() });
      return res.sendStatus(201);
    } catch (error) {
      if (error.code === 11000) return res.status(409).json({ message: "You already submitted a tip for this report." });
      throw error;
    }
  });

  router.get("/:id/tips", async (req, res) => {
    const reportId = req.communityReportId;
    if (!(await reports.findOne({ _id: reportId, ownerUid: req.decoded.uid }))) return res.sendStatus(404);
    return res.json(await tips.find({ reportId }, { projection: { contact: 1, message: 1 } })
      .sort({ createdAt: -1 }).limit(100).toArray());
  });

  return router;
}

module.exports = createCommunityRouter;
