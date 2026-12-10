const { ObjectId } = require("mongodb");

const normalize = (value) => String(value || "").normalize("NFKC").trim().toLowerCase().replace(/\s+/gu, " ").replace(/\s*,\s*/gu, ",");
const keys = (pet) => ({ speciesKey: normalize(pet.species), areaKey: normalize(pet.location) });

async function installSimilarPetAlerts(app, { db, client, verifyToken, notifications }) {
  const subscriptions = db.collection("similarPetAlerts");
  const alerts = db.collection("adoptionNotifications");
  await subscriptions.createIndex({ speciesKey: 1, areaKey: 1, uid: 1 }, { unique: true });
  await subscriptions.createIndex({ uid: 1 });
  await alerts.createIndex({ subscriptionId: 1 }, { sparse: true });
  app.use("/similar-alerts", verifyToken, (req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    return req.decoded.uid && req.decoded.emailVerified ? next() : res.sendStatus(403);
  });
  app.get("/similar-alerts", async (req, res) => {
    res.json(await subscriptions.find({ uid: req.decoded.uid }, { projection: { species: 1, location: 1 } }).sort({ _id: -1 }).toArray());
  });
  app.put("/similar-alerts/from-pet/:id", async (req, res) => {
    if (!ObjectId.isValid(req.params.id)) return res.sendStatus(400);
    const pet = await db.collection("pets").findOne({ _id: new ObjectId(req.params.id) });
    if (!pet) return res.sendStatus(404);
    const match = keys(pet);
    if (!match.areaKey || !match.speciesKey) return res.status(400).json({ message: "This listing needs a species and area for alerts." });
    const filter = { ...match, uid: req.decoded.uid };
    await subscriptions.updateOne(filter, { $set: { email: req.decoded.email.toLowerCase() },
      $setOnInsert: { species: pet.species, location: pet.location, createdAt: new Date() } }, { upsert: true });
    res.sendStatus(204);
  });
  app.delete("/similar-alerts/:id", async (req, res) => {
    if (!ObjectId.isValid(req.params.id)) return res.sendStatus(400);
    const subscriptionId = new ObjectId(req.params.id);
    await client.withSession((session) => session.withTransaction(async () => {
      const removed = await subscriptions.deleteOne({ _id: subscriptionId, uid: req.decoded.uid }, { session });
      if (removed.deletedCount) await alerts.updateMany({ subscriptionId, emailState: "queued" }, { $set: { cancelled: true } }, { session });
    }));
    res.sendStatus(204);
  });
  return async function notifyMatches(listings, session) {
    for (const pet of listings) {
      const match = keys(pet);
      if (!match.areaKey || !match.speciesKey) continue;
      // Serialize with unsubscribe so it can also cancel notifications queued during publication.
      const filter = { ...match, email: { $ne: pet.ownerEmail.toLowerCase() } };
      const updated = await subscriptions.updateMany(filter, { $set: { lastListing: pet._id } }, { session });
      if (!updated.matchedCount) continue;
      const matches = await subscriptions.find(filter, { session }).toArray();
      await notifications.add(matches.map((sub) => ({ email: sub.email, subscriptionId: sub._id,
        title: "New pet in " + pet.location, message: pet.petName + " matches your alert for " + sub.species + " in " + sub.location + ".",
        path: "/pets/" + pet._id, managePath: "/dashboard/notifications?unsubscribe=" + sub._id })), session);
    }
  };
}
module.exports = { installSimilarPetAlerts };
