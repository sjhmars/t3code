import * as NodeHttp from "node:http";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeEvents from "node:events";

// One off-peak cache hit costs 0.00000002 CNY. Keep it exact across requests and jobs.
const unitsPerCny = 100_000_000;
export const formatCny = (amount) => (amount / unitsPerCny).toFixed(4);
export function budgetLimit(setting) {
  const cny = setting === undefined || setting === "" ? 10 : Number(setting);
  const limit = Math.round(cny * unitsPerCny);
  if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error("Invalid T1_SYNC_BUDGET_CNY");
  return limit;
}

// CNY per million uncached Flash input tokens. Treat weekday holidays as ordinary weekdays.
export function inputRate(instant) {
  const local = new Date(instant + 8 * 3600000);
  const minutes = local.getUTCHours() * 60 + local.getUTCMinutes();
  if (!Number.isFinite(minutes)) throw new Error("Missing billing clock");
  const weekday = local.getUTCDay() > 0 && local.getUTCDay() < 6;
  return weekday &&
    ((minutes >= 9 * 60 && minutes < 12 * 60) || (minutes >= 14 * 60 && minutes < 18 * 60))
    ? 2
    : 1;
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
    tokens = 0,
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
    // Requests are serialized. A completed response can cross the limit and still be used.
    if (state.spent >= limit)
      throw new Error(
        `T1 sync AI budget exhausted. Estimated spent ${formatCny(state.spent)} limit ${formatCny(limit)} CNY. Next request blocked.`,
      );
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
    let rate = inputRate(now());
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
      rate = inputRate(now());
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
    const total = state.spent + ((input + output * 4) * 100 + cached * 2) * rate;
    if (!Number.isSafeInteger(total)) throw new Error("Invalid DeepSeek usage total");
    state.spent = total;
    tokens += input + cached + output;
    if (calls % 10 === 0 || total >= limit)
      console.log(
        `Headless model calls ${calls + 1}, cumulative estimated CNY ${formatCny(total)} / ${formatCny(limit)}`,
      );
    calls++;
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
    get tokens() {
      return tokens;
    },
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
