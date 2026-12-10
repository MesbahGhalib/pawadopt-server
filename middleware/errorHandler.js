const errorHandler = (err, req, res, next) => {
  if (err.code === 11000 && err.keyPattern?.heldMeetingKeys) return res.status(409).json({ message: "A meeting time is already held. Choose another time." });
  const status = err.status || 500;
  if (status >= 500) console.error(err);
  const message = status >= 500 ? "Something went wrong" : err.message;

  res.status(status).send({ message });
};

module.exports = errorHandler;
