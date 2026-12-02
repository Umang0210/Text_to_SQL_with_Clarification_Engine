const path = require("path");

/** @type {import('next').NextConfig} */
const nextConfig = {
  outputFileTracingRoot: path.join(__dirname),
  serverExternalPackages: ["@electric-sql/pglite", "sql.js"],
};

module.exports = nextConfig;
