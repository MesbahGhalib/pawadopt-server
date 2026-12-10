const { ObjectId } = require("mongodb");
const { z } = require("zod");
const { canManageListing } = require("./shelterAccess");
const { reviewing, isReviewAction, reviewTransition } = require("./adoptionRules");
const { buildCarePack, checkInSchedule, installAdoptionCare, packUrl } = require("./adoptionCare");
const { offerMeeting, installMeetingBooking, slotKey, checkExistingMeetings, interviewReminder } = require("./meetingBooking");

const titles = { pending: "Submitted", screening: "Screening", interview: "Meet & greet",
  approved: "Approved", adopted: "Adopted", rejected: "Rejected", cancelled: "Withdrawn" };
const text = (max) => z.string().trim().min(1).max(max);
const interview = z.object({ at: z.iso.datetime({ offset: true }), location: text(250) });
const checklist = z.object({ handoffConfirmed: z.literal(true), careInstructionsShared: z.literal(true) });
const fail = (status, message) => Object.assign(new Error(message), { status });

function installAdoptionWorkflow(app, { client, db, verifyToken, notifications }) {
  const requests = db.collection("adoptionRequests");
  const pets = db.collection("pets");
  const workspaces = db.collection("shelterWorkspaces");

  async function loadManaged(id, identity, session) {
    const options = { session };
    const request = await requests.findOne({ _id: id }, options);
    if (!request) throw fail(404, "Application not found.");
    const pet = await pets.findOne({ _id: new ObjectId(request.petId) }, options);
    if (!pet) throw fail(404, "Pet listing not found.");
    if (!await canManageListing(workspaces, pet, identity, options)) throw fail(403, "You cannot manage this application.");
    return { request, pet };
  }

  const requestUrl = (id) => "/dashboard/my-requests?application=" + id;
  const staffUrl = (request) => request.workspaceId
    ? "/dashboard/team?workspace=" + request.workspaceId + "&application=" + request._id
    : "/dashboard/my-listings";
  installAdoptionCare(app, { requests, pets, workspaces, verifyToken, client, notifications, staffUrl });
  installMeetingBooking(app, { client, requests, verifyToken, notifications, requestUrl, staffUrl });

  app.post("/adoption-requests/:id/accept-agreement", verifyToken, async (req, res) => {
    if (!req.decoded.emailVerified || !req.decoded.uid) return res.sendStatus(403);
    if (!ObjectId.isValid(req.params.id) || !z.uuid().safeParse(req.body?.version).success || req.body?.accept !== true) return res.sendStatus(400);
    const filter = { _id: new ObjectId(req.params.id), requesterEmail: req.decoded.email, "agreement.version": req.body.version };
    await client.withSession((session) => session.withTransaction(async () => {
      const request = await requests.findOneAndUpdate({ ...filter, status: "approved", "agreement.acceptedAt": null }, {
        $set: { "agreement.acceptedAt": new Date(), "agreement.acceptedBy": req.decoded.email, "agreement.acceptedUid": req.decoded.uid },
      }, { session });
      if (!request) {
        if (await requests.countDocuments({ ...filter, "agreement.acceptedUid": req.decoded.uid }, { session })) return;
        throw fail(409, "This agreement is unavailable. Refresh your application.");
      }
      const notice = { title: "Adoption agreement accepted", message: "The dated agreement for " + request.petName + " is ready to download." };
      await notifications.add([{ ...notice, email: request.requesterEmail, path: requestUrl(request._id) },
        { ...notice, email: request.assignee?.email || request.ownerEmail, path: staffUrl(request) }], session);
    }));
    return res.sendStatus(204);
  });

  app.post("/adoption-requests/:id/reschedule", verifyToken, async (req, res) => {
    const note = text(500).safeParse(req.body?.note);
    if (!ObjectId.isValid(req.params.id) || !note.success) return res.status(400).json({ message: "Include a rescheduling note." });
    const id = new ObjectId(req.params.id);
    await client.withSession((session) => session.withTransaction(async () => {
      const result = await requests.findOneAndUpdate(
        { _id: id, requesterEmail: req.decoded.email, status: "interview", "rescheduleRequest.at": { $exists: false } },
        { $set: { rescheduleRequest: { note: note.data, at: new Date() } } }, { session },
      );
      if (!result) throw fail(409, "No scheduled interview is available for a new reschedule request.");
      await notifications.add([{
        email: result.assignee?.email || result.ownerEmail, title: "Meet & greet reschedule requested",
        message: "An adopter requested a new meeting time for " + result.petName + ".", path: staffUrl(result),
      }], session);
    }));
    return res.sendStatus(204);
  });

  app.patch("/adoption-requests/:id/:action", verifyToken, async (req, res, next) => {
    const { id, action } = req.params;
    if (!isReviewAction(action) && !["assign", "note", "follow-up", "follow-up-done", "care-pack", "check-in-done", "offer-meeting"].includes(action)) return next();
    if (!ObjectId.isValid(id)) return res.sendStatus(400);
    const requestId = new ObjectId(id);
    await client.withSession((session) => session.withTransaction(async () => {
      const { request, pet } = await loadManaged(requestId, req.decoded, session);
      const now = new Date();
      const packContext = { request, pet, actor: req.decoded, workspaces, now, session };
      if (action === "offer-meeting") {
        await offerMeeting({ requests, request, input: req.body, session, notifications, now, path: requestUrl(requestId) });
        return;
      }
      if (action === "care-pack") {
        if (request.status !== "adopted") throw fail(409, "Complete the handover before sending the care pack.");
        const carePack = await buildCarePack(req.body, packContext);
        await requests.updateOne({ _id: requestId }, { $set: { carePack } }, { session });
        await notifications.add([{
          email: request.requesterEmail, title: "Your adoption care pack",
          message: "The shelter shared care instructions for " + request.petName + ".", path: packUrl(requestId),
        }], session);
        return;
      }
      if (action === "check-in-done") {
        const day = req.body?.day;
        if (![7, 30].includes(day)) throw fail(400, "Choose a check-in.");
        const result = await requests.updateOne({
          _id: requestId, checkIns: { $elemMatch: { day, concern: true, handledAt: null } },
        }, { $set: { "checkIns.$.handledAt": now } }, { session });
        if (!result.matchedCount) throw fail(409, "This check-in has already been handled.");
        return;
      }
      if (action === "follow-up-done") {
        if (!request.followUpAt) throw fail(409, "No follow-up is scheduled.");
        await requests.updateOne({ _id: requestId }, { $unset: { followUpAt: "" }, $set: { followedUpAt: now } }, { session });
        await notifications.cancelReminder(requestId, session, "follow-up");
        return;
      }
      if (action === "note") {
        const parsed = text(1500).safeParse(req.body?.note);
        if (!parsed.success) throw fail(400, "Write a note of up to 1,500 characters.");
        await requests.updateOne({ _id: requestId }, { $push: { privateNotes: {
          $each: [{ text: parsed.data, author: req.decoded.email, at: now }], $slice: -100,
        } } }, { session });
        return;
      }
      if (action === "assign") {
        if (!pet.workspaceId) throw fail(409, "Move this listing to a shelter before assigning staff.");
        const workspace = await workspaces.findOne({ _id: pet.workspaceId }, { session });
        const assigneeUid = req.body?.uid;
        const assigneeEmail = workspace.ownerUid === assigneeUid ? workspace.ownerEmail
          : workspace.staff?.find(({ uid }) => Boolean(uid) && uid === assigneeUid)?.email;
        if (assigneeUid !== null && !assigneeEmail) throw fail(400, "Choose an active member of this shelter.");
        await requests.updateOne({ _id: requestId }, { $set: {
          assignee: assigneeEmail ? { uid: assigneeUid, email: assigneeEmail } : null,
        } }, { session });
        return;
      }
      if (action === "follow-up") {
        if (request.status !== "adopted" && !(request.status === "approved" && pet.status === "adopted")) {
          throw fail(409, "A follow-up can be scheduled after handover.");
        }
        const at = new Date(req.body?.at ?? "");
        if (!Number.isFinite(at.getTime()) || at <= now) throw fail(400, "Choose a future follow-up time.");
        await requests.updateOne({ _id: requestId }, { $set: { followUpAt: at } }, { session });
        await notifications.cancelReminder(requestId, session, "follow-up");
        await notifications.add([{
          email: request.assignee?.email || req.decoded.email, title: "Post-adoption follow-up due",
          message: "Follow up on the adoption of " + request.petName + ".", path: staffUrl(request),
          reminderFor: requestId, reminderKind: "follow-up", deliverAt: at,
        }], session);
        return;
      }
      const transition = reviewTransition(action, request.status);
      if (!transition) throw fail(409, "This application has already moved to another stage.");
      const { status } = transition;
      const changes = { status, ...(request.firstResponseAt ? {} : { firstResponseAt: now }) };
      if (action === "reject") {
        const reason = text(500).safeParse(req.body?.reason);
        if (!reason.success) throw fail(400, "Enter a short reason to share with the adopter.");
        changes.decisionReason = reason.data;
        changes.decidedAt = now;
      }
      if (action === "interview") {
        const parsed = interview.safeParse(req.body);
        if (!parsed.success || new Date(parsed.data.at) <= now) throw fail(400, "Enter a future interview date and meeting location.");
        changes.interview = { at: new Date(parsed.data.at), location: parsed.data.location };
        if (request.workspaceId) {
          await checkExistingMeetings(requests, request, [changes.interview.at], session);
          changes.heldMeetingKeys = [slotKey(request.workspaceId, changes.interview.at)];
        }
      }
      if (transition.pet === "reserve") {
        const reserved = await pets.updateOne({ _id: pet._id, status: "available" },
          { $set: { status: "reserved", reservedRequestId: requestId, updatedAt: now } }, { session });
        if (!reserved.modifiedCount) throw fail(409, "Another application already has this pet reserved.");
        changes.decidedAt = now;
        const shelter = request.workspaceId && await workspaces.findOne({ _id: request.workspaceId }, { session });
        if (shelter?.agreementTemplate) changes.agreement = {
          ...shelter.agreementTemplate, issuedAt: now, shelter: shelter.name, petName: request.petName,
        };
      }
      if (transition.pet === "release") {
        const released = await pets.updateOne({ _id: pet._id, status: "reserved", reservedRequestId: requestId },
          { $set: { status: "available", updatedAt: now }, $unset: { reservedRequestId: "" } }, { session });
        if (!released.modifiedCount) throw fail(409, "This adoption can no longer be withdrawn.");
      }
      if (transition.pet === "handover") {
        if (request.agreement && !request.agreement.acceptedAt) throw fail(409, "The adopter must accept the agreement before handover.");
        if (!checklist.safeParse(req.body).success) throw fail(400, "Confirm the handover and care instructions.");
        const placed = await pets.updateOne({ _id: pet._id, status: "reserved", reservedRequestId: requestId },
          { $set: { status: "adopted", updatedAt: now }, $unset: { reservedRequestId: "" } }, { session });
        if (!placed.modifiedCount) throw fail(409, "No active reservation was found.");
        changes.handoverAt = now;
        changes.checklist = { handoffConfirmed: true, careInstructionsShared: true };
        if (req.body.carePack !== undefined) changes.carePack = await buildCarePack(req.body, packContext);
        if (request.workspaceId) {
          changes.checkIns = checkInSchedule(now);
          await notifications.add(changes.checkIns.map(({ day, dueAt }) => ({
            email: request.requesterEmail, title: "Adoption check-in / দত্তক নেওয়ার পর খোঁজখবর",
            message: `How is ${request.petName} doing after ${day} days? / পোষ্যটি কেমন আছে জানাতে ফর্মটি পূরণ করুন।`,
            path: requestUrl(requestId), deliverAt: dueAt,
          })), session);
        }
        const remaining = { petId: request.petId, _id: { $ne: requestId }, status: { $in: reviewing } };
        const others = await requests.find(remaining, { session, projection: { requesterEmail: 1 } }).toArray();
        await requests.updateMany(remaining, {
          $set: { status: "rejected", decidedAt: now },
          $unset: { heldMeetingKeys: "", meetingOffer: "" },
          $push: { timeline: { status: "rejected", at: now } },
        }, { session });
        await notifications.add(others.map(({ requesterEmail, _id }) => ({
          email: requesterEmail, title: "Adoption application closed", message: "The pet has been adopted.",
          path: requestUrl(_id),
        })), session);
        for (const other of others) await notifications.cancelReminder(other._id, session);
      }
      await requests.updateOne({ _id: requestId, status: request.status }, {
        $set: changes,
        $unset: { rescheduleRequest: "", ...(action !== "screen" && { meetingOffer: "" }),
          ...(action !== "screen" && !changes.heldMeetingKeys && { heldMeetingKeys: "" }) },
        $push: { timeline: { status, at: now, ...(changes.interview && { interview: changes.interview }) } },
      }, { session });
      await notifications.cancelReminder(requestId, session);
      await notifications.add([{
        email: request.requesterEmail, title: "Adoption update: " + titles[status],
        message: changes.carePack ? "Your adoption care pack is ready for " + request.petName + "." : "Your application for " + request.petName + " was updated.",
        path: changes.carePack ? packUrl(requestId) : requestUrl(requestId),
      }, ...(changes.interview ? [interviewReminder(request, changes.interview, requestUrl(requestId), now)] : [])], session);
    }));
    return res.sendStatus(204);
  });
}

module.exports = { installAdoptionWorkflow };
