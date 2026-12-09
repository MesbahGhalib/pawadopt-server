const jwt = require("jsonwebtoken");
const sessionAudience = "pawadopt-firebase-session";

const verifyToken = async (req, res, next) => {
  const authorization = req.get("authorization");
  if (authorization) {
    const idToken = authorization.match(/^Bearer (\S+)$/i)?.[1];
    if (!idToken) return res.status(401).send({ message: "Unauthorized access" });
    try {
      const identity = await req.app.locals.firebaseAuth.verifyIdToken(idToken);
      if (!identity.email) return res.status(401).send({ message: "Unauthorized access" });
      req.decoded = {
        email: identity.email, name: identity.name, photoURL: identity.picture,
        uid: identity.uid, emailVerified: identity.email_verified === true,
      };
      return next();
    } catch {
      return res.status(401).send({ message: "Unauthorized access" });
    }
  }
  const token = req.cookies?.pawadopt_token;

  if (!token) {
    return res.status(401).send({ message: "Unauthorized access" });
  }

  jwt.verify(token, process.env.JWT_SECRET, { audience: sessionAudience, algorithms: ["HS256"] }, (err, decoded) => {
    if (err) {
      return res.status(401).send({ message: "Unauthorized access" });
    }

    req.decoded = decoded;
    next();
  });
};

module.exports = verifyToken;
module.exports.sessionAudience = sessionAudience;
