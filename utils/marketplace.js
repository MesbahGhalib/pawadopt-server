const express = require("express");
const { ObjectId } = require("mongodb");
const { z } = require("zod");
const createCommunityRouter = require("./communityReports");

const categories = {
  vet: "Vet visits & preventive care",
  diagnostics: "Diagnostics",
  "home-visit": "Vet home visits",
  grooming: "Grooming",
  boarding: "Boarding",
  foster: "Foster care",
  daycare: "Daycare",
  walking: "Pet walking",
  transport: "Pet transport",
  supplies: "Food & supplies",
};
const category = z.enum(Object.keys(categories));
const line = (size) => z.string().trim().min(2).max(size);
const description = (size) => z.string().trim().max(size);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => {
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
});
const offerSchema = z.object({
  title: line(100), business: line(100), category, district: line(60), area: line(100),
  description: line(1000), priceBdt: z.number().int().min(0).max(1000000), stock: z.number().int().min(0).max(1000000).optional(),
  availableDates: z.array(date).max(30).optional(),
}).transform(({ category: selected, stock, availableDates, ...offer }) => ({
  ...offer, category: selected, ...(selected === "supplies" && stock !== undefined ? { stock } : {}),
  ...(selected !== "supplies" && availableDates?.length ? { availableDates: [...new Set(availableDates)].sort() } : {}),
}));
const requestSchema = z.object({
  day: date.optional(), endDay: date.optional(), quantity: z.number().int().min(1).max(20).optional(),
  note: description(1000).default(""),
});
const reviewSchema = z.object({ revision: z.number().int().positive(), decision: z.enum(["publish", "reject"]), note: description(500).default("") });
const idFrom = (value) => typeof value === "string" && ObjectId.isValid(value) ? new ObjectId(value) : null;
const dhakaCalendar = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Dhaka", year: "numeric", month: "2-digit", day: "2-digit",
});
const dhakaDay = () => dhakaCalendar.format(new Date());
const isBookable = (offer, day) => !offer.availableDates?.length || offer.availableDates.includes(day);
const chooseListedDay = "Choose a date listed by the provider.";
const stay = new Set(["boarding", "foster"]);
const publicFields = { title: 1, business: 1, category: 1, district: 1, area: 1, description: 1, priceBdt: 1, stock: 1, availableDates: 1 };
const fail = (status, message) => Object.assign(new Error(message), { status });

async function installMarketplace(app, { db, client, verifyToken }) {
  const router = express.Router();
  const offers = db.collection("marketplaceOffers");
  const requests = db.collection("marketplaceRequests");
  const reviewers = new Set((process.env.MARKETPLACE_REVIEWER_UIDS || "").split(",").map((uid) => uid.trim()).filter(Boolean));

  await offers.createIndex({ state: 1, category: 1, updatedAt: -1, _id: -1 });
  await offers.createIndex({ ownerUid: 1, updatedAt: -1 });
  await requests.createIndex({ customerUid: 1, createdAt: -1, _id: -1 });
  await requests.createIndex({ providerUid: 1, createdAt: -1, _id: -1 });
  await requests.createIndex({ offerId: 1, customerUid: 1 }, { unique: true, partialFilterExpression: { open: true } });

  router.get("/catalog", async (req, res) => {
    const query = z.object({ category: category.optional(), district: description(60).optional(),
      page: z.string().regex(/^\d{1,3}$/).transform(Number).pipe(z.number().min(1)).default(1) }).safeParse(req.query);
    if (!query.success) return res.status(400).json({ message: "Invalid service filters." });
    const { category: selected, district, page } = query.data;
    const filter = { state: "published" };
    if (selected) filter.category = selected;
    if (district) filter.districtKey = district.toLowerCase();
    const results = await offers.find(filter, { projection: publicFields })
      .sort({ updatedAt: -1, _id: -1 }).skip((page - 1) * 20).limit(21).toArray();
    return res.json({ categories, offers: results.slice(0, 20), hasMore: results.length > 20 && page < 999 });
  });

  router.use(verifyToken, (req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (!req.decoded.uid || !req.decoded.emailVerified) {
      return res.status(403).json({ message: "Sign in with a verified email to use the marketplace." });
    }
    return next();
  });

  router.get("/me", async (req, res) => {
    const uid = req.decoded.uid;
    const [ownOffers, sent, incoming] = await Promise.all([
      offers.find({ ownerUid: uid }, { projection: { ...publicFields, state: 1, revision: 1, reviewNote: 1 } })
        .sort({ updatedAt: -1, _id: -1 }).limit(50).toArray(),
      requests.find({ customerUid: uid }, { projection: { customerEmail: 0, providerUid: 0, customerUid: 0 } })
        .sort({ open: -1, createdAt: -1, _id: -1 }).limit(100).toArray(),
      requests.find({ providerUid: uid }, { projection: { providerUid: 0, customerUid: 0 } })
        .sort({ open: -1, createdAt: -1, _id: -1 }).limit(100).toArray(),
    ]);
    res.json({ ownOffers, sent, incoming, canReview: reviewers.has(uid) });
  });

  router.post("/offers", async (req, res) => {
    const parsed = offerSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ message: "Enter a valid business, service, location, description, and BDT price." });
    const { district, ...offer } = parsed.data;
    const result = await offers.insertOne({
      ...offer, district, districtKey: district.toLowerCase(),
      state: "pending", revision: 1, ownerUid: req.decoded.uid, providerEmail: req.decoded.email,
      updatedAt: new Date(),
    });
    return res.status(201).json({ id: result.insertedId });
  });

  router.put("/offers/:id", async (req, res) => {
    const id = idFrom(req.params.id);
    const parsed = offerSchema.safeParse(req.body);
    if (!id || !parsed.success) return res.status(400).json({ message: "Enter valid service details and a whole-number BDT price." });
    const { district, ...offer } = parsed.data;
    const edited = await client.withSession((session) => session.withTransaction(async () => {
      const filter = { _id: id, ownerUid: req.decoded.uid };
      const previous = await offers.findOne(filter, { session });
      if (!previous) return false;
      if (previous.category !== offer.category || (typeof previous.stock === "number" && offer.stock === undefined)) {
        const open = await requests.findOne({ offerId: id, open: true }, { session, projection: { _id: 1 } });
        if (open) throw fail(409, "Resolve open requests before changing the category or removing stock tracking.");
      }
      await offers.updateOne(filter, {
        $set: { ...offer, district, districtKey: district.toLowerCase(), state: "pending", providerEmail: req.decoded.email, updatedAt: new Date() },
        $unset: { reviewNote: "", reviewedAt: "", reviewedBy: "",
          ...(offer.stock === undefined && { stock: "" }), ...(offer.availableDates === undefined && { availableDates: "" }) },
        $inc: { revision: 1 },
      }, { session });
      return true;
    }));
    return res.sendStatus(edited ? 204 : 404);
  });

  router.post("/offers/:id/pause", async (req, res) => {
    const id = idFrom(req.params.id);
    if (!id) return res.sendStatus(400);
    const result = await offers.updateOne(
      { _id: id, ownerUid: req.decoded.uid, state: { $in: ["published", "pending"] } },
      { $set: { state: "paused", updatedAt: new Date() }, $inc: { revision: 1 } },
    );
    return res.sendStatus(result.modifiedCount ? 204 : 404);
  });

  router.get("/review", async (req, res) => {
    if (!reviewers.has(req.decoded.uid)) return res.sendStatus(403);
    return res.json(await offers.find(
      { state: "pending" }, { projection: { ...publicFields, revision: 1, providerEmail: 1 } },
    ).sort({ updatedAt: 1 }).limit(50).toArray());
  });

  router.patch("/review/:id", async (req, res) => {
    if (!reviewers.has(req.decoded.uid)) return res.sendStatus(403);
    const id = idFrom(req.params.id);
    const parsed = reviewSchema.safeParse(req.body);
    if (!id || !parsed.success) return res.sendStatus(400);
    const { decision, revision, note } = parsed.data;
    const result = await offers.updateOne({
      _id: id, state: "pending", revision, ownerUid: { $ne: req.decoded.uid },
    }, { $set: { state: decision === "publish" ? "published" : "rejected", reviewNote: note,
      reviewedAt: new Date(), reviewedBy: req.decoded.uid, updatedAt: new Date() } });
    if (!result.modifiedCount) return res.status(409).json({ message: "This offer changed, is your own, or is no longer awaiting review." });
    return res.sendStatus(204);
  });

  router.post("/offers/:id/requests", async (req, res) => {
    const id = idFrom(req.params.id);
    const parsed = requestSchema.safeParse(req.body);
    if (!id || !parsed.success) return res.status(400).json({ message: "Enter a valid date or quantity." });
    const offer = await offers.findOne({ _id: id, state: "published" });
    if (!offer) return res.status(404).json({ message: "This offer is unavailable." });
    if (offer.ownerUid === req.decoded.uid) return res.status(409).json({ message: "You manage this offer." });
    const { day, endDay, quantity, note } = parsed.data;
    const isOrder = offer.category === "supplies";
    if (isOrder ? (!quantity || day || endDay) :
      (quantity || !day || day < dhakaDay() || (stay.has(offer.category) ? !endDay || endDay <= day : Boolean(endDay)))) {
      return res.status(400).json({ message: "Enter the required quantity or valid service dates." });
    }
    if (isOrder && typeof offer.stock === "number" && quantity > offer.stock) return res.status(409).json({ message: "The requested quantity is not available." });
    if (!isOrder && !isBookable(offer, day)) {
      return res.status(409).json({ message: chooseListedDay });
    }
    try {
      const result = await requests.insertOne({
        offerId: offer._id, offerTitle: offer.title, business: offer.business, category: offer.category,
        priceBdt: offer.priceBdt, providerUid: offer.ownerUid, customerUid: req.decoded.uid,
        customerEmail: req.decoded.email, providerEmail: offer.providerEmail,
        ...(isOrder ? { quantity } : { day, ...(endDay && { endDay }) }),
        note, status: "requested", open: true, createdAt: new Date(),
      });
      return res.status(201).json({ id: result.insertedId });
    } catch (error) {
      if (error.code === 11000) return res.status(409).json({ message: "You already have an open request for this offer." });
      throw error;
    }
  });

  const transitions = {
    confirm: { role: "providerUid", from: "requested", to: "confirmed" },
    decline: { role: "providerUid", from: "requested", to: "declined" },
    complete: { role: "providerUid", from: "confirmed", to: "completed" },
    cancel: { role: "customerUid", from: "requested", to: "cancelled" },
    "withdraw-confirmed": { role: "customerUid", from: "confirmed", to: "cancelled" },
    "cancel-confirmed": { role: "providerUid", from: "confirmed", to: "cancelled" },
  };
  router.patch("/requests/:id/:action", async (req, res) => {
    const id = idFrom(req.params.id);
    if (id && req.params.action === "reschedule") {
      const proposed = date.safeParse(req.body?.day);
      if (!proposed.success || proposed.data < dhakaDay()) return res.status(400).json({ message: "Choose a future or current date." });
      const filter = { _id: id, customerUid: req.decoded.uid, status: "confirmed", day: { $exists: true },
        proposedDay: { $exists: false } };
      const request = await requests.findOne(filter);
      if (!request) return res.sendStatus(409);
      const offer = await offers.findOne({ _id: request.offerId }, { projection: { availableDates: 1 } });
      if (!offer || !isBookable(offer, proposed.data)) return res.status(409).json({ message: chooseListedDay });
      const result = await requests.updateOne(filter, { $set: { proposedDay: proposed.data, updatedAt: new Date() } });
      return res.sendStatus(result.modifiedCount ? 204 : 409);
    }
    const transition = Object.hasOwn(transitions, req.params.action) ? transitions[req.params.action] : null;
    if (!id || !transition) return res.sendStatus(400);
    const uid = req.decoded.uid;
    const request = await requests.findOne({ _id: id, [transition.role]: uid });
    if (!request) return res.sendStatus(404);
    const confirm = req.params.action === "confirm";
    const confirmingChange = confirm && request.status === "confirmed" && Boolean(request.proposedDay);
    const effectiveDay = confirmingChange ? request.proposedDay : request.day;
    if (confirm && effectiveDay && effectiveDay < dhakaDay()) {
      return res.status(409).json({ message: "The requested date has passed. Decline the request so the customer can rebook." });
    }
    const updates = {};
    if (confirm && Object.keys(req.body || {}).length) {
      const parsed = z.object({ quoteBdt: z.number().int().nonnegative().max(20000000),
        time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(), nextStep: line(300) }).safeParse(req.body);
      if (!parsed.success || (effectiveDay && !parsed.data.time)) return res.status(400).json({ message: "Enter the total quote, next step, and booking time." });
      updates.confirmation = { ...parsed.data, day: effectiveDay };
      if (confirmingChange) {
        updates.day = effectiveDay;
        if (request.endDay) {
          const duration = new Date(request.endDay) - new Date(request.day);
          updates.endDay = new Date(new Date(effectiveDay).getTime() + duration).toISOString().slice(0, 10);
        }
      }
    }
    if (confirmingChange && !updates.confirmation) return res.status(400).json({ message: "Confirm the revised time and terms." });
    if (req.params.action === "complete" && typeof req.body?.reference === "string") updates.fulfilmentReference = req.body.reference.trim().slice(0, 150);
    const update = async (session) => {
      if (confirm && (request.status === "requested" || confirmingChange)) {
        const offer = await offers.findOne({ _id: request.offerId, ownerUid: uid }, { session });
        if (!offer || offer.category !== request.category) throw fail(409, "This offer changed. Decline the request so the customer can rebook.");
        if (effectiveDay && !isBookable(offer, effectiveDay)) throw fail(409, chooseListedDay);
        if (request.quantity && typeof offer.stock === "number") {
          const reserved = await offers.updateOne(
            { _id: offer._id, category: "supplies", stock: { $gte: request.quantity } },
            { $inc: { stock: -request.quantity } }, { session },
          );
          if (!reserved.modifiedCount) throw fail(409, "There is insufficient stock to confirm this order.");
          updates.reservedStock = request.quantity;
        }
      }
      const result = await requests.updateOne(
        { _id: id, [transition.role]: uid, status: confirmingChange ? "confirmed" : transition.from,
          ...(confirmingChange && { proposedDay: effectiveDay }) },
        { $set: { status: transition.to, open: transition.to === "confirmed", updatedAt: new Date(), ...updates },
          ...(confirmingChange && { $unset: { proposedDay: "" } }) }, { session },
      );
      if (!result.modifiedCount) throw fail(409, "This request changed. Refresh and try again.");
      if (session && transition.to === "cancelled" && request.reservedStock > 0) {
        await offers.updateOne({ _id: request.offerId, category: "supplies", stock: { $type: "number" } },
          { $inc: { stock: request.reservedStock } }, { session });
      }
    };
    if (request.quantity && (confirm || transition.to === "cancelled")) {
      await client.withSession((session) => session.withTransaction(async () => {
        // A Mongo transaction may retry. Recompute stock effects for that attempt.
        delete updates.reservedStock;
        return update(session);
      }));
    } else await update();
    return res.sendStatus(204);
  });

  app.use("/marketplace", router);
  app.use("/community-reports", await createCommunityRouter({ db, verifyToken, reviewers }));
}

module.exports = installMarketplace;
