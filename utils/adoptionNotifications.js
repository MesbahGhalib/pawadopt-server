const { ObjectId } = require("mongodb");

async function installNotifications(app, { db, verifyToken }) {
  const collection = db.collection("adoptionNotifications");
  await collection.createIndex({ email: 1, deliverAt: -1 });
  await collection.createIndex({ emailState: 1, deliverAt: 1, retryAt: 1 });
  await collection.createIndex({ automationKey: 1 }, { unique: true, sparse: true });
  const emailFilter = (req) => ({ email: req.decoded.email.toLowerCase() });
  const verified = (req, res, next) => req.decoded.emailVerified ? next() : res.sendStatus(403);
  app.get("/notifications", verifyToken, verified, async (req, res) => {
    const now = new Date();
    const filter = { ...emailFilter(req), deliverAt: { $lte: now }, cancelled: { $ne: true },
      $or: [{ expiresAt: { $exists: false } }, { expiresAt: { $gt: now } }] };
    res.set("Cache-Control", "no-store");
    res.json(await collection.find(filter, { projection: { title: 1, message: 1, path: 1, deliverAt: 1, readAt: 1 } })
      .sort({ deliverAt: -1 }).limit(50).toArray());
  });
  app.patch("/notifications/:id/read", verifyToken, verified, async (req, res) => {
    if (!ObjectId.isValid(req.params.id)) return res.sendStatus(400);
    await collection.updateOne({ _id: new ObjectId(req.params.id), ...emailFilter(req) }, { $set: { readAt: new Date() } });
    res.sendStatus(204);
  });
  return {
    add: (items, session) => items.length ? collection.insertMany(items.map((item) => ({
      ...item, email: item.email.toLowerCase(), deliverAt: item.deliverAt || new Date(), emailState: "queued", attempts: 0,
    })), { session }) : Promise.resolve(),
    cancelReminder: (requestId, session, kind = "interview") => collection.updateMany({
      reminderFor: requestId, reminderKind: kind, deliverAt: { $gt: new Date() }, emailState: "queued",
    }, { $set: { cancelled: true } }, { session }),
  };
}

async function enqueueOnce(collection, automationKey, email, title, message, path, now) {
  try {
    await collection.updateOne({ automationKey }, { $setOnInsert: {
      email: email.toLowerCase(), title, message, path, deliverAt: now, emailState: "queued", attempts: 0,
    } }, { upsert: true });
  } catch (error) {
    if (error.code !== 11000) throw error;
  }
}

function startEmailWorker(db, frontend) {
  const { RESEND_API_KEY, NOTIFICATION_FROM } = process.env;
  if (!RESEND_API_KEY || !NOTIFICATION_FROM) return;
  const collection = db.collection("adoptionNotifications");
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      for (let index = 0; index < 15; index++) {
        const now = new Date();
        const job = await collection.findOneAndUpdate({
          emailState: "queued", cancelled: { $ne: true }, deliverAt: { $lte: now },
          $and: [
            { $or: [{ retryAt: { $exists: false } }, { retryAt: { $lte: now } }] },
            { $or: [{ expiresAt: { $exists: false } }, { expiresAt: { $gt: now } }] },
          ],
        }, { $set: { retryAt: new Date(now.getTime() + 300000) }, $inc: { attempts: 1 } }, { returnDocument: "after" });
        if (!job) break;
        try {
          const result = await fetch("https://api.resend.com/emails", {
            method: "POST", signal: AbortSignal.timeout(15000),
            headers: { Authorization: "Bearer " + RESEND_API_KEY, "Content-Type": "application/json", "Idempotency-Key": String(job._id) },
            body: JSON.stringify({
              from: NOTIFICATION_FROM, to: [job.email], subject: job.title,
              text: job.message + "\n\n" + new URL(job.path, frontend).href +
                (job.managePath ? "\n\nManage or unsubscribe from this alert: " + new URL(job.managePath, frontend).href : ""),
            }),
          });
          if (!result.ok) throw new Error("Email provider returned HTTP " + result.status);
          await collection.updateOne({ _id: job._id }, { $set: { emailState: "sent" } });
        } catch (error) {
          console.error("Adoption notification email delivery failed:", error.message);
          if (job.attempts >= 4) await collection.updateOne({ _id: job._id }, { $set: { emailState: "failed" } });
        }
      }
    } catch (error) {
      console.error("Adoption notification worker failed:", error.message);
    } finally {
      running = false;
    }
  };
  setInterval(tick, 30000).unref();
}

module.exports = { installNotifications, startEmailWorker, enqueueOnce };
