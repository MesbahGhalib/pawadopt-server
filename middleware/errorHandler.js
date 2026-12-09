const errorHandler = (err, req, res, next) => {
  const status = err.status || 500;
  if (status >= 500) console.error(err);
  const message = status >= 500 ? "Something went wrong" : err.message;

  res.status(status).send({ message });
};

module.exports = errorHandler;
