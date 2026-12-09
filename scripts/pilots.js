require("dotenv").config();
const { MongoClient, ObjectId } = require("mongodb");

async function main() {
  const [action, id, expiry] = process.argv.slice(2);
  if (action !== "list" && (
    action !== "grant" || !ObjectId.isValid(id) ||
    !/^\d{4}-\d{2}-\d{2}$/.test(expiry || "") || !(new Date(expiry) > new Date()) ||
    new Date(expiry).toISOString().slice(0, 10) !== expiry
  )) {
    throw new Error("Usage: node scripts/pilots.js list | grant <workspace-id> <future-YYYY-MM-DD>");
  }
  const client = new MongoClient(process.env.DB_URI);
  try {
    const workspaces = client.db(process.env.DB_NAME || "pawadopt").collection("shelterWorkspaces");
    if (action === "list") {
      const cursor = workspaces.find(
        { pilotRequestedAt: { $exists: true } },
        { projection: { name: 1, ownerEmail: 1, pilotRequestedAt: 1, manualProUntil: 1 } },
      ).sort({ pilotRequestedAt: -1 });
      for await (const request of cursor) console.log(JSON.stringify(request));
      return;
    }
    const result = await workspaces.updateOne(
      { _id: new ObjectId(id), pilotRequestedAt: { $exists: true } },
      { $max: { manualProUntil: new Date(expiry) } },
    );
    if (!result.matchedCount) throw new Error("No pilot request exists for that workspace.");
    console.log(result.modifiedCount ? `Pro access granted until ${expiry} at 00:00 UTC.` : "Existing access already extends through that date.");
  } finally {
    await client.close();
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
