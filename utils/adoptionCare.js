const { randomUUID } = require("node:crypto");
const { ObjectId } = require("mongodb");
const { z } = require("zod");
const { hasPro } = require("./shelters");
const { canManageListing } = require("./shelterAccess");

const care = z.object({
  instructions: z.string().trim().min(1).max(2500),
  instructionsBn: z.string().trim().max(2500).default(""),
  healthNotes: z.string().trim().max(1000).default(""),
  contact: z.string().trim().max(250).default(""),
});
const response = z.object({ concern: z.boolean(), note: z.string().trim().max(1000).default("") })
  .refine(({ concern, note }) => !concern || note.length > 0);
const fail = (status, message) => Object.assign(new Error(message), { status });
const packUrl = (id) => "/dashboard/care-pack/" + id;
const checkInSchedule = (now) => [7, 30].map((day) => ({ day, dueAt: new Date(now.getTime() + day * 86400000) }));

async function buildCarePack(input, { request, pet, actor, workspaces, now, session }) {
  const parsed = care.safeParse(input?.carePack);
  if (!parsed.success) throw fail(400, "Enter care instructions and keep each field within its limit.");
  const workspace = pet.workspaceId && await workspaces.findOne({ _id: pet.workspaceId }, { session });
  const pro = workspace && hasPro(workspace, now);
  if (input.saveTemplate === true) {
    if (!pro || workspace.ownerUid !== actor.uid) throw fail(403, "Only the Pro workspace owner can save a template.");
    const { instructions, instructionsBn, contact } = parsed.data;
    await workspaces.updateOne({ _id: workspace._id },
      { $set: { handoverTemplate: { instructions, instructionsBn, contact } } }, { session });
  }
  return {
    ...parsed.data, version: randomUUID(), sentAt: now, handedOverAt: request.handoverAt || now,
    vaccinationStatus: pet.vaccinationStatus || "",
    brand: pro ? workspace.name : "", brandBn: pro ? workspace.nameBn : "",
  };
}

function installAdoptionCare(app, { requests, pets, workspaces, verifyToken, client, notifications, staffUrl }) {
  const own = (req) => ({ _id: new ObjectId(req.params.id), requesterEmail: req.decoded.email, status: "adopted" });
  const verified = (req, res, next) =>
    ObjectId.isValid(req.params.id) && req.decoded.emailVerified ? next() : res.sendStatus(404);
  app.get("/adoption-requests/:id/care-pack", verifyToken, verified, async (req, res) => {
    const request = await requests.findOne({ _id: new ObjectId(req.params.id), status: "adopted", carePack: { $exists: true } });
    if (!request) return res.sendStatus(404);
    const adopter = request.requesterEmail === req.decoded.email;
    if (!adopter) {
      const pet = await pets.findOne({ _id: new ObjectId(request.petId) });
      if (!await canManageListing(workspaces, pet, req.decoded)) return res.sendStatus(404);
    }
    return res.set("Cache-Control", "no-store").json({ petName: request.petName, adopter, pack: request.carePack });
  });
  app.post("/adoption-requests/:id/care-pack/acknowledge", verifyToken, verified, async (req, res) => {
    if (!z.uuid().safeParse(req.body?.version).success) return res.sendStatus(400);
    const filter = { ...own(req), "carePack.version": req.body.version };
    const result = await requests.updateOne({ ...filter, "carePack.receivedAt": null },
      { $set: { "carePack.receivedAt": new Date() } });
    if (result.matchedCount || await requests.countDocuments(filter)) return res.sendStatus(204);
    return res.sendStatus(409);
  });
  app.post("/adoption-requests/:id/check-in/:day", verifyToken, verified, async (req, res) => {
    const day = Number(req.params.day);
    const parsed = response.safeParse(req.body);
    if (![7, 30].includes(day) || !parsed.success) return res.status(400).json({ message: "Include a note if you need help." });
    const now = new Date();
    await client.withSession((session) => session.withTransaction(async () => {
      const request = await requests.findOneAndUpdate({
        ...own(req), checkIns: { $elemMatch: { day, dueAt: { $lte: now }, submittedAt: null } },
      }, { $set: { "checkIns.$.concern": parsed.data.concern, "checkIns.$.note": parsed.data.note,
        "checkIns.$.submittedAt": now } }, { session, returnDocument: "after" });
      if (!request) throw fail(409, "This check-in is unavailable or was already submitted.");
      if (parsed.data.concern) {
        const workspace = await workspaces.findOne({ _id: request.workspaceId }, { session });
        const recipient = workspace?.staff?.find(({ uid }) => uid && uid === request.assignee?.uid)?.email || workspace?.ownerEmail;
        if (recipient) await notifications.add([{
          email: recipient, title: "Adopter requested a follow-up",
          message: `The adopter of ${request.petName} requested help at their day-${day} check-in.`,
          path: staffUrl(request),
        }], session);
      }
    }));
    return res.sendStatus(204);
  });
}

module.exports = { buildCarePack, checkInSchedule, installAdoptionCare, packUrl };
