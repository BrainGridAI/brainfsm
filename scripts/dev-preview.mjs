#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

const port = Number(process.env.PORT ?? 4319);
const prototypePath = join(process.cwd(), ".context", "prototype-FSM.html");

const server = createServer((req, res) => {
  if (req.url === "/health" || req.url === "/api/health") {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ status: "ok", package: "brainfsm", surface: "contracts-only" }));
    return;
  }
  try {
    const html = readFileSync(prototypePath, "utf8");
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(html);
  } catch {
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    res.end("brainfsm contract preview ok\n");
  }
});

server.listen(port, "127.0.0.1", () => {
  process.stdout.write(`brainfsm preview listening on http://127.0.0.1:${port}\n`);
});
