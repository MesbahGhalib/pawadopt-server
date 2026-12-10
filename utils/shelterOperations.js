const express = require("express");
const { Binary, ObjectId } = require("mongodb");
const { parse, stringify } = require("./shelterCsv");
const { z } = require("zod");
const { accessWorkspace } = require("./shelterAccess");
const { hasPro } = require("./shelters");
const { installFosterExpenses } = require("./fosterExpenses");

const foster = z.object({ caregiver: z.string().trim().min(2).max(100), available: z.boolean(), notes: z.string().trim().max(500).default("") });
const optionalDate = z.union([z.iso.date(), z.literal("")]);
const fosterCare = z.object({
  vaccineDue: optionalDate, vetVisit: optionalDate, caregiverUpdate: z.string().trim().max(1000),
});
const id = (value) => typeof value === "string" && ObjectId.isValid(value) ? new ObjectId(value) : null;

function imageType(buffer) {
  if (!Buffer.isBuffer(buffer)) return null;
  if (buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (buffer.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) return "image/jpeg";
  if (buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  return null;
}

async function installShelterOperations(app, { db, client, verifyToken, cleanPetData, notifyMatches }) {
  const photos = db.collection("petPhotos");
  const pets = db.collection("pets");
  const workspaces = db.collection("shelterWorkspaces");
  const requests = db.collection("adoptionRequests");
  const fosterHomes = db.collection("fosterHomes");
  const placements = db.collection("fosterPlacements");
  await photos.createIndex({ uid: 1, createdAt: -1 });
  await fosterHomes.createIndex({ workspaceId: 1, caregiver: 1 });
  await placements.createIndex({ workspaceId: 1, startedAt: -1 });
  await placements.createIndex({ petId: 1 }, { unique: true, partialFilterExpression: { active: true } });

  app.get("/pet-photos/:id", async (req, res) => {
    const photoId = id(req.params.id);
    const photo = photoId && await photos.findOne({ _id: photoId });
    if (!photo) return res.sendStatus(404);
    return res.type(photo.type).set("X-Content-Type-Options", "nosniff")
      .set("Cache-Control", "public, max-age=86400").send(photo.bytes.value());
  });
  app.post("/pet-photos", verifyToken, express.raw({ type: ["image/png", "image/jpeg", "image/webp"], limit: "2mb" }), async (req, res) => {
    if (!req.decoded.uid || !req.decoded.emailVerified) return res.status(403).json({ message: "Use a verified email account to upload pet photos." });
    const type = imageType(req.body);
    if (!type || type !== req.get("Content-Type")) return res.status(400).json({ message: "Upload a JPEG, PNG or WebP image under 2 MB." });
    const today = new Date(Date.now() - 86400000);
    if (await photos.countDocuments({ uid: req.decoded.uid, createdAt: { $gt: today } }) >= 20) {
      return res.status(429).json({ message: "Daily photo upload limit reached." });
    }
    const result = await photos.insertOne({ uid: req.decoded.uid, createdAt: new Date(), type, bytes: new Binary(req.body) });
    return res.status(201).json({ path: "/pet-photos/" + result.insertedId });
  });

  const router = express.Router();
  router.use("/:workspaceId", verifyToken, async (req, res, next) => {
    const workspace = await accessWorkspace(workspaces, req.params.workspaceId, req.decoded);
    if (!workspace) return res.sendStatus(404);
    req.workspace = workspace;
    res.set("Cache-Control", "no-store");
    return next();
  });
  router.post("/:workspaceId/import", async (req, res) => {
    const csv = req.body?.csv;
    if (typeof csv !== "string" || csv.length > 80000) return res.status(400).json({ message: "Upload a CSV under 80 KB." });
    let records;
    try {
      records = parse(csv);
    } catch {
      return res.status(400).json({ message: "Could not read this CSV." });
    }
    if (!records.length || records.length > 100) return res.status(400).json({ message: "Import between 1 and 100 pets per CSV." });
    const errors = [];
    const now = new Date();
    const listings = records.map((record, index) => {
      try {
        const data = cleanPetData(record);
        if (!data.petName || !data.species || !data.imageUrl) throw new Error("petName, species and imageUrl are required.");
        return { ...data, workspaceId: req.workspace._id, ownerEmail: req.decoded.email, ownerName: req.workspace.name,
          status: "available", createdAt: now, updatedAt: now };
      } catch (error) {
        errors.push({ row: index + 2, message: error.message });
        return null;
      }
    });
    if (req.body.preview === true) return res.json({
      total: records.length, valid: records.length - errors.length, errors,
      sample: listings.filter(Boolean).slice(0, 10).map(({ petName, species }) => ({ petName, species })),
    });
    if (errors.length) return res.status(400).json({ message: errors.slice(0, 5).map(({ row, message }) => "Row " + row + ": " + message).join(" ") });
    await client.withSession((session) => session.withTransaction(async () => {
      await pets.insertMany(listings, { session });
      await notifyMatches(listings, session);
    }));
    return res.status(201).json({ imported: listings.length });
  });
  router.get("/:workspaceId/export", async (req, res) => {
    if (req.workspace.ownerUid !== req.decoded.uid || !hasPro(req.workspace)) return res.sendStatus(403);
    const data = await requests.find({ workspaceId: req.workspace._id }, { projection: {
      petName: 1, status: 1, requestDate: 1, firstResponseAt: 1, handoverAt: 1,
    } }).sort({ requestDate: -1 }).limit(5000).toArray();
    return res.type("text/csv").attachment("pawadopt-applications.csv")
      .send(stringify(["Pet", "Status", "Submitted", "First response", "Completed handover"], data.map((item) =>
        [item.petName, item.status, item.requestDate?.toISOString(), item.firstResponseAt?.toISOString(), item.handoverAt?.toISOString()])));
  });
  router.get("/:workspaceId/foster", async (req, res) => {
    const workspaceId = req.workspace._id;
    const [homes, history, availablePets] = await Promise.all([
      fosterHomes.find({ workspaceId }).sort({ caregiver: 1 }).limit(100).toArray(),
      placements.find({ workspaceId }).sort({ startedAt: -1 }).limit(100).toArray(),
      pets.find({ workspaceId, status: "available" }, { projection: { petName: 1 } }).sort({ petName: 1 }).limit(200).toArray(),
    ]);
    return res.json({ homes, history, availablePets, pro: hasPro(req.workspace) });
  });
  router.post("/:workspaceId/foster", async (req, res) => {
    const parsed = foster.safeParse(req.body);
    if (!parsed.success) return res.sendStatus(400);
    await fosterHomes.insertOne({ workspaceId: req.workspace._id, ...parsed.data });
    return res.sendStatus(201);
  });
  router.patch("/:workspaceId/foster/:homeId", async (req, res) => {
    const homeId = id(req.params.homeId);
    if (!homeId || typeof req.body?.available !== "boolean") return res.sendStatus(400);
    const result = await fosterHomes.updateOne({ _id: homeId, workspaceId: req.workspace._id }, { $set: { available: req.body.available } });
    return res.sendStatus(result.matchedCount ? 204 : 404);
  });
  router.post("/:workspaceId/placements", async (req, res) => {
    const petId = id(req.body?.petId);
    const homeId = id(req.body?.homeId);
    if (!petId || !homeId) return res.sendStatus(400);
    const workspaceId = req.workspace._id;
    const [pet, home] = await Promise.all([
      pets.findOne({ _id: petId, workspaceId, status: "available" }),
      fosterHomes.findOne({ _id: homeId, workspaceId, available: true }),
    ]);
    if (!pet || !home) return res.status(409).json({ message: "Pet or foster home is unavailable." });
    try {
      await placements.insertOne({ workspaceId, petId, homeId, pet: pet.petName, caregiver: home.caregiver, active: true, startedAt: new Date() });
    } catch (error) {
      if (error.code === 11000) return res.status(409).json({ message: "This pet already has an active foster placement." });
      throw error;
    }
    return res.sendStatus(201);
  });
  router.patch("/:workspaceId/placements/:placementId/end", async (req, res) => {
    const placementId = id(req.params.placementId);
    if (!placementId) return res.sendStatus(400);
    const result = await placements.updateOne({ _id: placementId, workspaceId: req.workspace._id, active: true },
      { $set: { active: false, endedAt: new Date() } });
    return res.sendStatus(result.modifiedCount ? 204 : 404);
  });
  router.patch("/:workspaceId/placements/:placementId/care", async (req, res) => {
    if (!hasPro(req.workspace)) return res.status(403).json({ message: "Shelter Pro is required." });
    const placementId = id(req.params.placementId);
    const parsed = fosterCare.safeParse(req.body);
    if (!placementId || !parsed.success) return res.status(400).json({ message: "Enter valid dates and an update of up to 1,000 characters." });
    const result = await placements.updateOne({ _id: placementId, workspaceId: req.workspace._id, active: true },
      { $set: { ...parsed.data, careUpdatedAt: new Date() } });
    return res.sendStatus(result.matchedCount ? 204 : 404);
  });
  await installFosterExpenses(app, router, { db, client, verifyToken, imageType });
  app.use("/shelter-tools", router);
}

module.exports = installShelterOperations;
