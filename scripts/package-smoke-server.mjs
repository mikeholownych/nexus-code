import http from "node:http";
import https from "node:https";
import fs from "node:fs";

const handler = (request, response) => {
  if (process.env.PACKAGE_SMOKE_REQUEST_LOG) fs.appendFileSync(process.env.PACKAGE_SMOKE_REQUEST_LOG, `${request.method} ${request.url}\n`);
  if (request.url?.endsWith("/models")) {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ data: [{ id: "package-smoke" }] }));
    return;
  }
  request.resume();
  request.on("end", () => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end([
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "NEXUS_PACKAGE_SMOKE_OK" } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
      "data: [DONE]\n\n",
    ].join(""));
  });
};
const tlsKey = process.env.PACKAGE_SMOKE_TLS_KEY;
const tlsCert = process.env.PACKAGE_SMOKE_TLS_CERT;
const server = tlsKey && tlsCert
  ? https.createServer({ key: fs.readFileSync(tlsKey), cert: fs.readFileSync(tlsCert) }, handler)
  : http.createServer(handler);
server.listen(0, "127.0.0.1", () => {
  process.stdout.write(`PORT=${server.address().port}\n`);
});
