const { getApps, initializeApp } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");

const productionHost = "pawadopt-server.onrender.com";
const projectId = process.env.FIREBASE_PROJECT_ID ||
  (process.env.RENDER_EXTERNAL_HOSTNAME === productionHost ? "pawadopt-platform" : "");

if (!projectId) {
  throw new Error("FIREBASE_PROJECT_ID is required");
}

const firebaseApp = getApps()[0] || initializeApp({ projectId });

module.exports = getAuth(firebaseApp);
