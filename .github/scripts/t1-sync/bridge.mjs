// Runs in the networkless Linux worker. Only this loopback endpoint can reach the metered socket.
import * as NodeHttp from "node:http";
import * as NodeChildProcess from "node:child_process";

const server = NodeHttp.createServer((incoming, outgoing) => {
  const upstream = NodeHttp.request(
    {
      socketPath: "/gateway/model.sock",
      method: incoming.method,
      path: incoming.url,
      headers: { "x-api-key": process.env.DEEPSEEK_API_KEY, "content-type": "application/json" },
    },
    (res) => {
      outgoing.writeHead(res.statusCode, res.headers);
      // Propagate a broken stream so DSH can apply its native transport retry policy.
      res.on("error", () => outgoing.destroy());
      res.pipe(outgoing);
    },
  );
  upstream.on("error", (error) => {
    console.error("Gateway socket error", error.code);
    outgoing.destroy();
  });
  outgoing.on("close", () => upstream.destroy());
  incoming.pipe(upstream);
});
server.listen(0, "127.0.0.1", () => {
  console.error("Gateway listening");
  const child = NodeChildProcess.spawn(
    process.execPath,
    ["/tools/node_modules/@deepseek-ai/dsh/lib/bin.js", ...process.argv.slice(2)],
    {
      env: {
        ...process.env,
        DEEPSEEK_BASE_URL: "http://127.0.0.1:" + server.address().port + "/anthropic",
      },
      stdio: "inherit",
    },
  );
  child.on("exit", (code) => {
    process.exitCode = code ?? 1;
    server.close();
    server.closeAllConnections();
  });
});
