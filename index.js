const express = require("express");
const cors = require("cors");
const cookieParser = require("cookie-parser");
const jwt = require("jsonwebtoken");
const dns = require("dns");
require("dotenv").config();

const { MongoClient, ServerApiVersion, ObjectId } = require("mongodb");
const verifyToken = require("./middleware/verifyToken");
const errorHandler = require("./middleware/errorHandler");
const cookieOptions = require("./utils/cookieOptions");
const installShelters = require("./utils/shelters");
const installMarketplace = require("./utils/marketplace");
const { installAdoptionWorkflow } = require("./utils/adoptionWorkflow");
const { active, reviewing } = require("./utils/adoptionRules");
const { installNotifications, startEmailWorker } = require("./utils/adoptionNotifications");
const { startShelterReminderWorker } = require("./utils/shelterReminders");
const installShelterOperations = require("./utils/shelterOperations");
const { installSimilarPetAlerts } = require("./utils/similarPetAlerts");
const { accessWorkspace, canManageListing } = require("./utils/shelterAccess");
const { installPetAssistant } = require("./utils/petAssistant");

const isValidObjectId = (id) => typeof id === "string" && ObjectId.isValid(id);
const httpError = (status, message) => Object.assign(new Error(message), { status });

const getSortQuery = (sort) => {
  if (sort === "fee-asc") return { adoptionFee: 1 };
  if (sort === "fee-desc") return { adoptionFee: -1 };
  if (sort === "name-asc") return { petName: 1 };
  return { createdAt: -1 };
};

const cleanPetData = (data) => {
  if (!data || typeof data !== "object" || Array.isArray(data)) throw httpError(400, "Enter valid listing details.");
  const allowedFields = [
    "petName",
    "species",
    "breed",
    "age",
    "gender",
    "imageUrl",
    "healthStatus",
    "vaccinationStatus",
    "location",
    "description",
    "ownerName",
  ];

  const pet = {};

  for (const field of allowedFields) {
    if (data[field] === undefined) continue;
    const max = field === "description" ? 5000 : field === "imageUrl" ? 2048 : 160;
    if (typeof data[field] !== "string" || data[field].length > max) {
      throw httpError(400, "One or more listing fields exceed the allowed length or have an invalid format.");
    }
    pet[field] = data[field].trim();
  }

  if (data.adoptionFee !== undefined) {
    const value = data.adoptionFee;
    const fee = Number(value);
    if (!["string", "number"].includes(typeof value) || String(value).trim() === "" ||
        !Number.isFinite(fee) || fee < 0) {
      throw httpError(400, "Enter a valid non-negative adoption fee.");
    }
    pet.adoptionFee = fee;
  }
  if (pet.imageUrl !== undefined) {
    const url = URL.canParse(pet.imageUrl) && new URL(pet.imageUrl);
    if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) {
      throw httpError(400, "Enter a valid HTTP or HTTPS photo URL.");
    }
  }
  if (pet.petName === "" || pet.species === "") {
    throw httpError(400, "Pet name and species are required.");
  }

  return pet;
};

async function createApp({ client, dbName, firebaseAuth, allowedOrigins }) {
    const app = express();
    app.locals.firebaseAuth = firebaseAuth;
    app.use(cors({ origin: allowedOrigins, credentials: true }));
    installPetAssistant(app);
    app.get("/", (req, res) => res.send("PawAdopt server is running."));
    const db = client.db(dbName);
    const usersCollection = db.collection("users");
    const petsCollection = db.collection("pets");
    const adoptionRequestsCollection = db.collection("adoptionRequests");
    const wishlistsCollection = db.collection("wishlists");
    const workspaces = db.collection("shelterWorkspaces");

    const notifications = await installNotifications(app, { db, verifyToken });
    await installShelters(app, { db, firebaseAuth, clientUrl: allowedOrigins[0], notifications });
    app.use(express.json());
    app.use(cookieParser());
    await installMarketplace(app, { db, client, verifyToken });
    const notifyMatches = await installSimilarPetAlerts(app, { db, client, verifyToken, notifications });
    await installShelterOperations(app, { db, client, verifyToken, cleanPetData, notifyMatches });

    await usersCollection.createIndex({ email: 1 }, { unique: true });
    await petsCollection.createIndex({ ownerEmail: 1 });
    await petsCollection.createIndex({ petName: 1 });
    await petsCollection.createIndex({ species: 1 });
    await petsCollection.createIndex({ workspaceId: 1, createdAt: -1 });
    await adoptionRequestsCollection.createIndex({ requesterEmail: 1 });
    await adoptionRequestsCollection.createIndex({ heldMeetingKeys: 1 }, { unique: true, sparse: true });
    await adoptionRequestsCollection.createIndex({ ownerEmail: 1, status: 1 });
    await adoptionRequestsCollection.createIndex({ petId: 1, requesterEmail: 1 });
    await adoptionRequestsCollection.createIndex({ workspaceId: 1, status: 1, requestDate: -1, _id: -1 });
    await adoptionRequestsCollection.createIndex({ workspaceId: 1, requestDate: -1, _id: -1 });
    await wishlistsCollection.createIndex({ petId: 1, userEmail: 1 }, { unique: true });

    app.get("/health/db", async (req, res) => {
      await db.command({ ping: 1 });
      res.send({ connected: true, database: db.databaseName });
    });

    // Auth API
    app.post("/jwt", async (req, res) => {
      const { idToken, name, photoURL } = req.body;

      if (!idToken) {
        return res.status(400).send({ message: "Firebase ID token is required" });
      }

      let firebaseUser;

      try {
        firebaseUser = await firebaseAuth.verifyIdToken(idToken);
      } catch {
        return res.status(401).send({ message: "Invalid or expired Firebase ID token" });
      }

      if (!firebaseUser.email) {
        return res.status(400).send({ message: "The Firebase account has no email address" });
      }

      const user = {
        email: firebaseUser.email,
        name: firebaseUser.name || name || "",
        photoURL: firebaseUser.picture || photoURL || "",
        lastLogin: new Date(),
      };

      await usersCollection.updateOne(
        { email: user.email },
        {
          $set: user,
          $setOnInsert: { createdAt: new Date() },
        },
        { upsert: true }
      );

      const token = jwt.sign(user, process.env.JWT_SECRET, {
        expiresIn: "7d", audience: verifyToken.sessionAudience,
      });

      res
        .cookie("pawadopt_token", token, cookieOptions)
        .send({ success: true, email: user.email });
    });

    app.post("/users", verifyToken, async (req, res) => {
      const { name, photoURL } = req.body;
      const email = req.decoded.email;

      const user = {
        email,
        name: name || "",
        photoURL: photoURL || "",
        updatedAt: new Date(),
      };

      const result = await usersCollection.updateOne(
        { email },
        {
          $set: user,
          $setOnInsert: { createdAt: new Date() },
        },
        { upsert: true }
      );

      res.send(result);
    });

    app.post("/logout", (req, res) => {
      res
        .clearCookie("pawadopt_token", {
          httpOnly: true,
          secure: process.env.NODE_ENV === "production",
          sameSite: process.env.NODE_ENV === "production" ? "none" : "strict",
        })
        .send({ success: true });
    });

    app.get("/me", verifyToken, async (req, res) => {
      const user = await usersCollection.findOne({ email: req.decoded.email });
      res.send(user || req.decoded);
    });

    // Pets API
    app.get("/pets", async (req, res) => {
      const { search, species, sort, status, page, area } = req.query;
      const query = {};

      if (search) {
        if (typeof search !== "string" || search.length > 100) return res.sendStatus(400);
        query.petName = { $regex: search.replace(/[.*+?^$\{\}()|[\]\\]/g, "\\$&"), $options: "i" };
      }

      if (species) {
        if (typeof species !== "string") return res.sendStatus(400);
        const speciesList = species.split(",").map((item) => item.trim());
        query.species = { $in: speciesList };
      }

      if (status) {
        if (!["available", "reserved", "adopted"].includes(status)) return res.sendStatus(400);
        query.status = status;
      }
      if (area) {
        if (typeof area !== "string" || area.length > 80) return res.sendStatus(400);
        query.location = { $regex: area.replace(/[.*+?^$\{\}()|[\]\\]/g, "\\$&"), $options: "i" };
      }

      const cursor = petsCollection
        .find(query, { projection: { ownerEmail: 0, requestRevision: 0, reservedRequestId: 0 } })
        .sort({ ...getSortQuery(sort), _id: -1 });

      if (page === undefined) return res.json(await cursor.toArray());
      const pageNumber = Number(page);
      if (typeof page !== "string" || !Number.isSafeInteger(pageNumber) || pageNumber < 1 || pageNumber > 10000) {
        return res.status(400).json({ message: "Invalid page number." });
      }
      const pageSize = 24;
      const items = await cursor.skip((pageNumber - 1) * pageSize).limit(pageSize + 1).toArray();
      return res.json({ pets: items.slice(0, pageSize), hasMore: items.length > pageSize && pageNumber < 10000 });
    });

    app.get("/pets/featured", async (req, res) => {
      const result = await petsCollection
        .find({ status: "available" }, { projection: { ownerEmail: 0, requestRevision: 0 } })
        .sort({ createdAt: -1 })
        .limit(6)
        .toArray();

      res.send(result);
    });

    app.get("/pets/:id", (req, res, next) => req.get("authorization") ? verifyToken(req, res, next) : next(), async (req, res) => {
      res.set("Cache-Control", "no-store");
      const id = req.params.id;

      if (!isValidObjectId(id)) {
        return res.status(400).send({ message: "Invalid pet id" });
      }

      const query = { _id: new ObjectId(id) };
      const result = await petsCollection.findOne(query);

      if (!result) {
        return res.status(404).send({ message: "Pet not found" });
      }

      const workspace = result.workspaceId ? await workspaces.findOne({ _id: result.workspaceId }, { projection: { applicationForm: 1 } }) : null;
      const publicPet = { ...result, applicationForm: workspace?.applicationForm, canManage: Boolean(req.decoded) && await canManageListing(workspaces, result, req.decoded) };
      if (req.decoded?.email && !publicPet.canManage) {
        const activeApplication = await adoptionRequestsCollection.findOne({
          petId: String(result._id), requesterEmail: req.decoded.email, status: { $in: active },
        }, { projection: { _id: 1 } });
        if (activeApplication) publicPet.activeApplicationId = activeApplication._id;
      }
      delete publicPet.ownerEmail;
      delete publicPet.requestRevision;
      delete publicPet.reservedRequestId;
      res.send(publicPet);
    });

    app.post("/pets", verifyToken, async (req, res) => {
      const newPet = cleanPetData(req.body);

      if (!newPet.petName || !newPet.species || !newPet.imageUrl) {
        return res.status(400).send({ message: "Pet name, species, and image are required" });
      }

      newPet.ownerEmail = req.decoded.email;
      newPet.ownerName = newPet.ownerName || req.decoded.name || "";
      if (req.body.workspaceId !== undefined) {
        const workspace = await accessWorkspace(workspaces, req.body.workspaceId, req.decoded);
        if (!workspace) return res.status(403).json({ message: "You do not have access to that shelter." });
        newPet.workspaceId = workspace._id;
        newPet.ownerName = workspace.name;
      }
      newPet.status = "available";
      newPet.createdAt = new Date();
      newPet.updatedAt = new Date();

      const result = await client.withSession((session) => session.withTransaction(async () => {
        const inserted = await petsCollection.insertOne(newPet, { session });
        await notifyMatches([newPet], session);
        return inserted;
      }));
      res.status(201).send(result);
    });

    app.patch("/pets/:id", verifyToken, async (req, res) => {
      const id = req.params.id;

      if (!isValidObjectId(id)) {
        return res.status(400).send({ message: "Invalid pet id" });
      }

      const pet = await petsCollection.findOne({ _id: new ObjectId(id) });

      if (!pet) {
        return res.status(404).send({ message: "Pet not found" });
      }

      if (!(await canManageListing(workspaces, pet, req.decoded))) {
        return res.status(403).send({ message: "Forbidden access" });
      }

      const updatedData = cleanPetData(req.body);
      if (pet.workspaceId) delete updatedData.ownerName;
      updatedData.updatedAt = new Date();

      const result = await petsCollection.updateOne(
        { _id: pet._id, workspaceId: pet.workspaceId ?? { $exists: false } },
        { $set: updatedData }
      );

      if (!result.matchedCount) return res.status(409).json({ message: "This listing changed. Reload and try again." });
      res.send(result);
    });

    app.delete("/pets/:id", verifyToken, async (req, res) => {
      const id = req.params.id;

      if (!isValidObjectId(id)) {
        return res.status(400).send({ message: "Invalid pet id" });
      }

      const result = await client.withSession((session) => session.withTransaction(async () => {
        const pet = await petsCollection.findOne({ _id: new ObjectId(id) }, { session });
        if (!pet) throw httpError(404, "Pet not found");
        if (!(await canManageListing(workspaces, pet, req.decoded, { session }))) throw httpError(403, "Forbidden access");
        if (pet.status !== "available") throw httpError(409, "Reserved and adopted listings are kept as adoption records.");
        // Issued agreements remain available from the adopter's history and the shelter inbox.
        await adoptionRequestsCollection.deleteMany({ petId: String(pet._id), agreement: { $exists: false } }, { session });
        await wishlistsCollection.deleteMany({ petId: String(pet._id) }, { session });
        return petsCollection.deleteOne({ _id: pet._id }, { session });
      }));
      res.send(result);
    });

    app.post("/pets/:id/move-to-shelter", verifyToken, async (req, res) => {
      const id = req.params.id;
      if (!isValidObjectId(id)) return res.sendStatus(400);
      await client.withSession((session) => session.withTransaction(async () => {
        const workspace = await accessWorkspace(workspaces, req.body?.workspaceId, req.decoded, { session });
        if (!workspace || workspace.ownerUid !== req.decoded.uid) throw httpError(403, "Only the shelter owner can move a personal listing.");
        const result = await petsCollection.updateOne(
          { _id: new ObjectId(id), ownerEmail: req.decoded.email, workspaceId: { $exists: false } },
          { $set: { workspaceId: workspace._id, ownerName: workspace.name, updatedAt: new Date() } },
          { session },
        );
        if (!result.matchedCount) throw httpError(404, "Personal listing not found.");
        await adoptionRequestsCollection.updateMany({ petId: String(new ObjectId(id)) }, { $set: { workspaceId: workspace._id } }, { session });
      }));
      res.sendStatus(204);
    });

    app.get("/my-listings", verifyToken, async (req, res) => {
      const email = req.decoded.email;
      let filter = { ownerEmail: email, workspaceId: { $exists: false } };
      if (req.query.workspaceId !== undefined) {
        const workspace = await accessWorkspace(workspaces, req.query.workspaceId, req.decoded);
        if (!workspace) return res.status(403).json({ message: "You do not have access to that shelter." });
        filter = { workspaceId: workspace._id };
      }
      const result = await petsCollection
        .find(filter, { projection: { ownerEmail: 0, requestRevision: 0 } })
        .sort({ createdAt: -1 })
        .toArray();

      res.send(result);
    });

    // Adoption request API
    app.post("/adoption-requests", verifyToken, async (req, res) => {
      if (!req.decoded.emailVerified) return res.status(403).json({ message: "Verify your email before submitting an adoption application." });
      const { petId, pickupDate, message = "", answers = [], formVersion = null } = req.body || {};
      const requesterEmail = req.decoded.email;

      if (!petId || !pickupDate) {
        return res.status(400).send({ message: "Pet and pickup date are required" });
      }

      if (!isValidObjectId(petId)) {
        return res.status(400).send({ message: "Invalid pet id" });
      }

      const pickup = new Date(typeof pickupDate === "string" ? pickupDate : "");
      const todayInDhaka = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dhaka", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
      if (!/^\d{4}-\d{2}-\d{2}$/.test(pickupDate) || !Number.isFinite(pickup.getTime()) ||
          pickup.toISOString().slice(0, 10) !== pickupDate || pickupDate <= todayInDhaka ||
          typeof message !== "string" || message.length > 2000) {
        return res.status(400).json({ message: "Choose a pickup date after today in Bangladesh and keep the message under 2,000 characters." });
      }
      const petObjectId = new ObjectId(petId);
      const canonicalPetId = String(petObjectId);
      const result = await client.withSession((session) => session.withTransaction(async () => {
        const pet = await petsCollection.findOneAndUpdate(
          { _id: petObjectId, status: "available" },
          { $inc: { requestRevision: 1 } },
          { session },
        );
        if (!pet) {
          if (!(await petsCollection.findOne({ _id: petObjectId }, { session }))) throw httpError(404, "Pet not found");
          throw httpError(409, "This pet is no longer available");
        }
        if (pet.ownerEmail === requesterEmail || await canManageListing(workspaces, pet, req.decoded, { session })) {
          throw httpError(403, "Shelter staff and owners cannot adopt their own listings");
        }
        const existing = await adoptionRequestsCollection.findOne(
          { petId: canonicalPetId, requesterEmail, status: { $in: active } },
          { session },
        );
        if (existing) throw httpError(409, "You already requested this pet");
        const workspace = pet.workspaceId ? await workspaces.findOne({ _id: pet.workspaceId }, { session }) : null;
        const form = workspace?.applicationForm;
        if (formVersion !== (form?.version ?? null)) throw httpError(409, "The application form changed. Reload the pet page.");
        if (!Array.isArray(answers) || answers.length !== (form?.questions.length ?? 0) ||
            answers.some((answer) => typeof answer !== "string" || answer.length > 1000)) {
          throw httpError(400, "Complete the current application form.");
        }
        const response = form?.questions.map((question, index) => ({ ...question, answer: answers[index].trim() })) || [];
        if (response.some(({ required, answer }) => required && !answer)) throw httpError(400, "Answer all required questions.");
        const now = new Date();
        const result = await adoptionRequestsCollection.insertOne({
          petId: canonicalPetId,
          ...(pet.workspaceId ? { workspaceId: pet.workspaceId } : {}),
          petName: pet.petName,
          petImage: pet.imageUrl,
          requesterName: req.decoded.name || "",
          requesterEmail,
          ownerEmail: pet.ownerEmail,
          pickupDate,
          message: message.trim(),
          status: "pending",
          requestDate: now,
          answers: response,
          timeline: [{ status: "pending", at: now }],
        }, { session });
        const recipients = workspace ? [workspace.ownerEmail, ...(workspace.staff || []).filter(({ uid }) => uid).map(({ email }) => email)] : [pet.ownerEmail];
        await notifications.add([...new Set(recipients.filter(Boolean))].map((email) => ({
          email, title: "New adoption application", message: "A new application arrived for " + pet.petName + ".",
          path: workspace ? "/dashboard/team?workspace=" + workspace._id + "&application=" + result.insertedId : "/dashboard/my-listings",
        })), session);
        return result;
      }));
      res.status(201).send(result);
    });

    app.get("/my-requests", verifyToken, async (req, res) => {
      const email = req.decoded.email;
      res.set("Cache-Control", "private, no-store");

      const result = await adoptionRequestsCollection
        .find({ requesterEmail: email }, { projection: {
          privateNotes: 0, assignee: 0, followUpAt: 0, heldMeetingKeys: 0, "checkIns.handledAt": 0,
          ...(req.decoded.emailVerified ? { "agreement.acceptedUid": 0 } : { agreement: 0, meetingOffer: 0 }),
          "carePack.instructions": 0, "carePack.instructionsBn": 0, "carePack.healthNotes": 0,
          "carePack.contact": 0, "carePack.brand": 0, "carePack.brandBn": 0, "carePack.vaccinationStatus": 0,
        } })
        .sort({ requestDate: -1 })
        .toArray();

      res.send(result);
    });

    app.delete("/adoption-requests/:id", verifyToken, async (req, res) => {
      const id = req.params.id;
      const email = req.decoded.email;

      if (!isValidObjectId(id)) {
        return res.status(400).send({ message: "Invalid request id" });
      }

      const requestId = new ObjectId(id);
      const result = await client.withSession((session) => session.withTransaction(async () => {
        const updated = await adoptionRequestsCollection.updateOne({
          _id: requestId, requesterEmail: email, status: { $in: reviewing },
        }, { $set: { status: "cancelled" }, $unset: { meetingOffer: "", heldMeetingKeys: "" },
          $push: { timeline: { status: "cancelled", at: new Date() } } }, { session });
        if (updated.modifiedCount) await notifications.cancelReminder(requestId, session);
        return updated;
      }));

      if (!result.modifiedCount) {
        return res.status(404).send({ message: "Pending request not found" });
      }

      res.send(result);
    });

    app.get("/pets/:id/requests", verifyToken, async (req, res) => {
      const petId = req.params.id;

      if (!isValidObjectId(petId)) {
        return res.status(400).send({ message: "Invalid pet id" });
      }

      const pet = await petsCollection.findOne({ _id: new ObjectId(petId) });

      if (!pet) {
        return res.status(404).send({ message: "Pet not found" });
      }

      if (!(await canManageListing(workspaces, pet, req.decoded))) {
        return res.status(403).send({ message: "Forbidden access" });
      }

      const result = await adoptionRequestsCollection
        .find({ petId: String(pet._id) })
        .sort({ requestDate: -1 })
        .toArray();

      res.send(result);
    });

    installAdoptionWorkflow(app, { client, db, verifyToken, notifications });
    // Wishlist API
    app.post("/wishlists", verifyToken, async (req, res) => {
      const userEmail = req.decoded.email;
      const { petId } = req.body;

      if (!petId || !isValidObjectId(petId)) {
        return res.status(400).send({ message: "Valid petId is required" });
      }

      const pet = await petsCollection.findOne({ _id: new ObjectId(petId) });
      if (!pet) {
        return res.status(404).send({ message: "Pet not found" });
      }

      const item = {
        petId,
        petName: pet.petName,
        petImage: pet.imageUrl,
        species: pet.species,
        breed: pet.breed,
        adoptionFee: pet.adoptionFee,
        status: pet.status,
        userEmail,
        createdAt: new Date(),
      };

      try {
        const result = await wishlistsCollection.insertOne(item);
        res.status(201).send(result);
      } catch (err) {
        if (err.code === 11000) {
          return res.status(409).send({ message: "Pet already in your wishlist" });
        }
        throw err;
      }
    });

    app.get("/wishlists", verifyToken, async (req, res) => {
      const userEmail = req.decoded.email;
      const saved = await wishlistsCollection.find({ userEmail }).sort({ createdAt: -1 }).toArray();
      const current = await petsCollection.find({ _id: { $in: saved.filter(({ petId }) => isValidObjectId(petId)).map(({ petId }) => new ObjectId(petId)) } },
        { projection: { petName: 1, imageUrl: 1, breed: 1, species: 1, adoptionFee: 1, status: 1 } }).toArray();
      const byId = new Map(current.map((pet) => [String(pet._id), pet]));
      const items = saved.map((item) => {
        const pet = byId.get(item.petId);
        return pet ? { ...item, petName: pet.petName, petImage: pet.imageUrl, breed: pet.breed, species: pet.species,
          adoptionFee: pet.adoptionFee, status: pet.status } : { ...item, status: "unavailable" };
      });
      res.send(items);
    });

    app.delete("/wishlists/:petId", verifyToken, async (req, res) => {
      const userEmail = req.decoded.email;
      const { petId } = req.params;
      const result = await wishlistsCollection.deleteOne({ petId, userEmail });
      res.send(result);
    });


    app.use((req, res) => {
      res.status(404).send({ message: "API route not found" });
    });

    app.use(errorHandler);

    return app;
}

async function startServer() {
  const port = process.env.PORT || 8000;
  const allowedOrigins = (process.env.CLIENT_URL || "http://localhost:5173").split(",").map((origin) => origin.trim());
  dns.setServers((process.env.DNS_SERVERS || "8.8.8.8,1.1.1.1").split(","));
  const firebaseAuth = require("./utils/firebaseAdmin");
  const client = new MongoClient(process.env.DB_URI, {
    serverApi: { version: ServerApiVersion.v1, strict: true, deprecationErrors: true },
  });
  await client.connect();
  const app = await createApp({ client, dbName: process.env.DB_NAME || "pawadopt", firebaseAuth, allowedOrigins });
  const db = client.db(process.env.DB_NAME || "pawadopt");
  startEmailWorker(db, allowedOrigins[0]);
  startShelterReminderWorker(db);
  app.listen(port, () => console.log(`PawAdopt server is running on port ${port}`));
}

if (require.main === module) {
  startServer().catch((err) => {
    console.error("Failed to start server:", err);
    process.exit(1);
  });
}

module.exports = createApp;
