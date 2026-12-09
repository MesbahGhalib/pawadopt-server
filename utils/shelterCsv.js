const { parse: parseCsv } = require("csv-parse/sync");

const parse = (csv) => parseCsv(csv, { columns: true, bom: true, trim: true, skip_empty_lines: true });
const escapeCell = (value = "") => {
  const text = String(value);
  const safe = /^[=+\-@\s]/.test(text) ? "'" + text : text;
  return '"' + safe.replaceAll('"', '""') + '"';
};
const stringify = (header, rows) => [header, ...rows].map((row) => row.map(escapeCell).join(",")).join("\r\n") + "\r\n";
module.exports = { parse, stringify };
