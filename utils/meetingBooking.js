const { randomUUID } = require("node:crypto");
const { ObjectId } = require("mongodb");
const { z } = require("zod");
const { reviewing } = require("./adoptionRules");

const offerSchema = z.object({
  times: z.array(z.iso.datetime({ offset: true })).length(3),
  location: z.string().trim().min(1).max(250),
});
const fail = (status, message) => Object.assign(new Error(message), { status });
const slotKey = (workspaceId, date) => workspaceId + "/" + date.toISOString();

async function checkExistingMeetings(requests, request, times, session) {
  const collision = await requests.findOne({
    _id: { $ne: request._id }, workspaceId: request.workspaceId, status: "interview", "interview.at": { $in: times },
  }, { session, projection: { _id: 1 } });
  if (collision) throw fail(409, "One of those times is already booked.");
}

async function offerMeeting({ requests, request, input, session, notifications, now, path }) {
  if (!request.workspaceId || !reviewing.includes(request.status)) throw fail(409, "Only open shelter applications can receive an invitation.");
  const parsed = offerSchema.safeParse(input);
  if (!parsed.success) throw fail(400, "Offer three meeting times and a location.");
  const times = parsed.data.times.map((at) => new Date(at));
  if (times.some((at) => at <= now) || new Set(times.map(Number)).size !== 3) throw fail(400, "Choose three distinct future times.");
  await checkExistingMeetings(requests, request, times, session);
  const held = times.map((at) => slotKey(request.workspaceId, at));
  if (request.status === "interview" && request.interview?.at) held.push(slotKey(request.workspaceId, request.interview.at));
  await requests.updateOne({ _id: request._id }, { $set: {
    meetingOffer: { version: randomUUID(), times, location: parsed.data.location, offeredAt: now },
    firstResponseAt: request.firstResponseAt || now, heldMeetingKeys: [...new Set(held)],
  } }, { session });
  await notifications.add([{ email: request.requesterEmail, title: "Choose a meet & greet time",
    message: "The shelter offered three times to meet " + request.petName + ".", path }], session);
}

function interviewReminder(request, interview, path, now) {
  return { email: request.requesterEmail, title: "Meet & greet reminder",
    message: "Your meet & greet for " + request.petName + " is coming up.", path,
    reminderFor: request._id, reminderKind: "interview",
    deliverAt: new Date(Math.max(now.getTime(), interview.at.getTime() - 86400000)), expiresAt: interview.at };
}

function installMeetingBooking(app, { client, requests, verifyToken, notifications, requestUrl, staffUrl }) {
  app.post("/adoption-requests/:id/book-meeting", verifyToken, async (req, res) => {
    if (!req.decoded.emailVerified || !req.decoded.uid) return res.sendStatus(403);
    if (!ObjectId.isValid(req.params.id) || !z.uuid().safeParse(req.body?.version).success ||
        !z.iso.datetime({ offset: true }).safeParse(req.body?.at).success) return res.sendStatus(400);
    const id = new ObjectId(req.params.id);
    await client.withSession((session) => session.withTransaction(async () => {
      const request = await requests.findOne({ _id: id, requesterEmail: req.decoded.email }, { session });
      if (!request) throw fail(404, "Application unavailable.");
      const at = new Date(req.body.at);
      if (request.status === "interview" && request.interview?.offerVersion === req.body.version &&
          Number(request.interview.at) === Number(at)) return;
      const offer = request.meetingOffer;
      const now = new Date();
      if (!reviewing.includes(request.status) || !offer || offer.version !== req.body.version || at <= now ||
          !offer.times.some((time) => Number(time) === Number(at))) throw fail(409, "This invitation changed or expired. Refresh your application.");
      const interview = { at, location: offer.location, offerVersion: offer.version, offeredAt: offer.offeredAt, confirmedAt: now };
      await requests.updateOne({ _id: id }, { $set: { status: "interview", interview, heldMeetingKeys: [slotKey(request.workspaceId, at)] },
        $unset: { meetingOffer: "", rescheduleRequest: "" }, $push: { timeline: { status: "interview", at: now, interview } } }, { session });
      await notifications.cancelReminder(id, session);
      await notifications.add([
        { email: request.requesterEmail, title: "Meet & greet confirmed", message: "Your selected meeting time is confirmed.", path: requestUrl(id) },
        { email: request.assignee?.email || request.ownerEmail, title: "Meet & greet booked", message: "An adopter booked a meeting for " + request.petName + ".", path: staffUrl(request) },
        interviewReminder(request, interview, requestUrl(id), now),
      ], session);
    }));
    return res.sendStatus(204);
  });
}

module.exports = { offerMeeting, installMeetingBooking, slotKey, checkExistingMeetings, interviewReminder };
