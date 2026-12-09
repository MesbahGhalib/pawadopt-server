const { enqueueOnce } = require("./adoptionNotifications");
const { hasPro } = require("./shelters");

const DAY = 86400000;
const dhakaDate = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Dhaka", year: "numeric", month: "2-digit", day: "2-digit",
});

async function sendShelterReminders(db, now = new Date()) {
  const workspaces = db.collection("shelterWorkspaces");
  const requests = db.collection("adoptionRequests");
  const placements = db.collection("fosterPlacements");
  const notifications = db.collection("adoptionNotifications");
  const today = dhakaDate.format(now);
  const tomorrow = dhakaDate.format(new Date(now.getTime() + DAY));
  const digestAt = new Date(today + "T09:00:00+06:00");

  for await (const workspace of workspaces.find({
    $or: [{ stripeStatus: { $in: ["active", "trialing"] } }, { manualProUntil: { $gt: now } }],
  })) {
    if (!hasPro(workspace, now) || !workspace.ownerEmail) continue;
    const workspaceId = workspace._id;
    const teamPath = "/dashboard/team?workspace=" + workspaceId;
    const overdue = {
      workspaceId, status: "pending", firstResponseAt: null,
      requestDate: { $lte: new Date(now.getTime() - 2 * DAY) },
    };
    for await (const request of requests.find(overdue, { projection: { petName: 1, assignee: 1 } })) {
      const email = workspace.staff?.find(({ uid }) => uid && uid === request.assignee?.uid)?.email || workspace.ownerEmail;
      await enqueueOnce(notifications, "unanswered:" + request._id, email,
        "Adoption application awaiting a reply", `An application for ${request.petName} has waited at least 48 hours.`,
        teamPath + "&application=" + request._id, now);
    }
    if (now >= digestAt) {
      const count = await requests.countDocuments(overdue);
      if (count) await enqueueOnce(notifications, `digest:${workspaceId}:${today}`, workspace.ownerEmail,
        "Daily adoption inbox summary", `${count} unanswered adoption application(s) have waited at least 48 hours.`,
        teamPath + "&due=unanswered", now);
    }
    const upcoming = { $gte: today, $lte: tomorrow };
    for await (const placement of placements.find({
      workspaceId, active: true, $or: [{ vaccineDue: upcoming }, { vetVisit: upcoming }],
    })) {
      for (const [field, title] of [["vaccineDue", "Foster vaccination due"], ["vetVisit", "Foster vet visit"]]) {
        const date = placement[field];
        if (!date || date < today || date > tomorrow) continue;
        await enqueueOnce(notifications, `foster:${placement._id}:${field}:${date}`, workspace.ownerEmail,
          title, `${placement.pet} · ${date} (Bangladesh date)`, teamPath + "&foster=1", now);
      }
    }
  }
}

function startShelterReminderWorker(db) {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await sendShelterReminders(db);
    } catch (error) {
      console.error("Shelter reminder worker failed:", error.message);
    } finally {
      running = false;
    }
  };
  void tick();
  setInterval(tick, 60000).unref();
}

module.exports = { startShelterReminderWorker, sendShelterReminders };
