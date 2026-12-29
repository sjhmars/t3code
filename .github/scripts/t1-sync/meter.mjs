import * as NodeHttp from "node:http";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeEvents from "node:events";

// CNY per million uncached Flash input tokens. Include the entire retry window
// before a peak begins. Treat weekday holidays as ordinary weekdays.
export function inputRate(instant) {
  const local = new Date(instant + 8 * 3600000);
  const minutes = local.getUTCHours() * 60 + local.getUTCMinutes();
  if (!Number.isFinite(minutes)) throw new Error("Missing billing clock");
  const weekday = local.getUTCDay() > 0 && local.getUTCDay() < 6;
  return weekday &&
    ((minutes >= 9 * 60 - 15 && minutes < 12 * 60) ||
      (minutes >= 14 * 60 - 15 && minutes < 18 * 60))
    ? 2
    : 1;
}

export function reservation(bytes, maxOutput, rate) {
  // A serialized request can be several times larger than Flash's 1M context.
  const inputBound = Math.min(bytes + 2048, 1_048_576);
  return (inputBound + maxOutput * 4) * rate;
}

// The credential never enters the worker. Only the Messages API on this fixed origin is reachable.
export function meter({
  key,
  token,
  state,
  limit,
  request = fetch,
  delay = NodeTimersPromises.setTimeout,
  now = Date.now,
}) {
  if (
    !key ||
    !token ||
    !Number.isSafeInteger(limit) ||
    limit <= 0 ||
    !Number.isSafeInteger(state.spent) ||
    state.spent < 0
  )
    throw new Error("Invalid Headless configuration");
  let failed,
    active = false,
    calls = 0;
  async function forward(req, res) {
    if (
      req.method !== "POST" ||
      !/^\/anthropic\/v1\/messages(?:\?beta=true)?$/.test(req.url) ||
      req.headers["x-api-key"] !== token
    )
      throw new Error("Blocked gateway request");
    const chunks = [];
    let length = 0;
    for await (const chunk of req) {
      length += chunk.length;
      if (length > 4000000) throw new Error("Oversized model request");
      chunks.push(chunk);
    }
    const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (
      data.model !== "deepseek-flash" ||
      !Number.isSafeInteger(data.max_tokens) ||
      data.max_tokens <= 0 ||
      data.stream !== true
    )
      throw new Error("Unexpected model or stream");
    data.max_tokens = Math.min(data.max_tokens, 16384);
    const before = state.spent;
    const rate = inputRate(now());
    const reserve = reservation(length, data.max_tokens, rate);
    if (before + reserve > limit)
      throw new Error(
        "T1 sync AI budget exhausted. Spent " +
          (before / 1e6).toFixed(4) +
          " reserve " +
          (reserve / 1e6).toFixed(4) +
          " limit " +
          (limit / 1e6).toFixed(4) +
          " CNY",
      );
    state.spent += reserve;
    const send = () =>
      request("https://api.deepseek.com/anthropic/v1/messages", {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(240000),
        headers: {
          "x-api-key": key,
          "anthropic-version": "2023-06-01",
          "content-type": "application/json",
          accept: "text/event-stream",
        },
        body: JSON.stringify(data),
      });
    let response = await send();
    // Retry only explicit transient rejections, never an ambiguous partial stream or auth failure.
    for (
      let attempt = 0;
      attempt < 2 && [429, 502, 503, 504].includes(response.status);
      attempt++
    ) {
      const pause = Number(response.headers.get("retry-after") || 2 ** (attempt + 1));
      if (!Number.isFinite(pause) || pause > 30 || pause < 0) break;
      await response.body?.cancel();
      await delay(pause * 1000);
      response = await send();
    }
    if (!response.ok) throw new Error("DeepSeek HTTP " + response.status);
    if (!response.headers.get("content-type")?.includes("text/event-stream"))
      throw new Error("Unexpected DeepSeek response");
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    let input = 0,
      cached = 0,
      output = 0,
      stop = false,
      partial = "";
    function parse(line) {
      if (!line.startsWith("data:")) return;
      const json = line.slice(5).trim();
      if (!json || json === "[DONE]") return;
      const event = JSON.parse(json);
      if (event.type === "message_stop") stop = true;
      const usage = event.message?.usage ?? event.usage;
      if (!usage) return;
      const counts = [
        usage.input_tokens,
        usage.cache_creation_input_tokens,
        usage.cache_read_input_tokens,
        usage.output_tokens,
      ].map((n) => (n === undefined ? 0 : n));
      if (counts.some((n) => !Number.isSafeInteger(n) || n < 0))
        throw new Error("Invalid DeepSeek stream usage");
      // Messages usage counters are cumulative. Cache reads are billed separately.
      input = Math.max(input, counts[0] + counts[1]);
      cached = Math.max(cached, counts[2]);
      output = Math.max(output, counts[3]);
    }
    for await (const chunk of response.body) {
      const text = Buffer.from(chunk).toString("latin1");
      partial += text;
      const lines = partial.split("\n");
      partial = lines.pop();
      for (const line of lines) parse(line);
      res.write(chunk);
    }
    parse(partial);
    if (!stop || ![input + cached, output].every((n) => Number.isSafeInteger(n) && n > 0))
      throw new Error("Missing DeepSeek stream usage");
    state.spent = before + (input + output * 4) * rate + Math.ceil((cached * rate) / 50);
    if (calls % 10 === 0)
      console.log(
        "Headless model calls " +
          (calls + 1) +
          ", cumulative estimated CNY " +
          (state.spent / 1e6).toFixed(4),
      );
    calls++;
    if (state.spent > limit) throw new Error("T1 sync AI budget exceeded");
  }
  const server = NodeHttp.createServer(async (req, res) => {
    if (failed || active) {
      res.writeHead(403).end();
      return;
    }
    active = true;
    try {
      await forward(req, res);
    } catch (e) {
      failed = e instanceof SyntaxError ? new Error("Invalid gateway data") : e;
      if (!res.headersSent) res.writeHead(403);
    } finally {
      active = false;
      res.end();
    }
  });
  return {
    server,
    async listen(socket) {
      server.listen(socket);
      await NodeEvents.once(server, "listening");
    },
    check() {
      if (failed) throw failed;
      if (active || !calls) throw new Error("No metered DeepSeek completion");
    },
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}
