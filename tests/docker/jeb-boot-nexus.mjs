// Nexus stand-in for tests/docker/jeb-boot-smoke.sh. It runs from the Jeb image with node -e.
// An empty notification page lets ingest complete a poll. The 404 for every other path
// tells the publisher that a new v0 account has no indexed profile.
import { createServer } from "node:http";

createServer((req, res) => {
  const { pathname } = new URL(req.url, "http://nexus.invalid");
  const notifications = /^\/v0\/user\/[a-z0-9]{52}\/notifications$/.test(pathname);
  console.log(req.method, pathname);
  res.writeHead(notifications ? 200 : 404, { "content-type": "application/json" });
  res.end(notifications ? "[]" : "{}");
}).listen(8099, "127.0.0.1");
