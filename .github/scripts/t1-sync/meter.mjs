import * as NodeHttp from "node:http";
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

class MeterError extends Error {}

// The credential never enters the worker. Only the Messages API on this fixed origin is reachable.
export function meter({ key, token, state, limit, request = fetch, now = Date.now }) {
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
  function checkBudget() {
    if (state.spent > limit)
      throw new MeterError(
        `T1 sync AI budget exceeded. Estimated ${state.spent / unitsPerCny} CNY, limit ${limit / unitsPerCny} CNY.`,
      );
  }
  async function forward(req, res) {
    checkBudget();
    if (
      req.method !== "POST" ||
      !/^\/anthropic\/v1\/messages(?:\?beta=true)?$/.test(req.url) ||
      req.headers["x-api-key"] !== token
    )
      throw new MeterError("Blocked gateway request");
    const chunks = [];
    let length = 0;
    for await (const chunk of req) {
      length += chunk.length;
      if (length > 4000000) throw new MeterError("Oversized model request");
      chunks.push(chunk);
    }
    const body = Buffer.concat(chunks);
    const data = JSON.parse(body.toString("utf8"));
    if (
      data.model !== "deepseek-flash" ||
      !Number.isSafeInteger(data.max_tokens) ||
      data.max_tokens <= 0 ||
      data.stream !== true
    )
      throw new MeterError("Unexpected model or stream");

    // One upstream attempt per DSH request. DSH owns deadlines, cancellation and retries.
    const controller = new AbortController();
    res.once("close", () => controller.abort());
    const rate = inputRate(now());
    const response = await request("https://api.deepseek.com/anthropic/v1/messages", {
      method: "POST",
      redirect: "error",
      signal: controller.signal,
      headers: {
        "x-api-key": key,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
        accept: "text/event-stream",
      },
      body,
    });
    if (!response.ok) {
      console.warn("DeepSeek HTTP " + response.status);
      const retryAfter = response.headers.get("retry-after");
      if (retryAfter) res.setHeader("retry-after", retryAfter);
      res.writeHead(response.status).end();
      return;
    }
    if (!response.headers.get("content-type")?.includes("text/event-stream"))
      throw new MeterError("Unexpected DeepSeek response");
    res.setHeader("content-type", "text/event-stream");
    const previous = state.spent;
    let input = 0,
      cached = 0,
      output = 0,
      terminal,
      partial = "";
    function parse(line) {
      if (!line.startsWith("data:")) return;
      const json = line.slice(5).trim();
      if (!json || json === "[DONE]") return;
      const event = JSON.parse(json);
      if (event.type === "message_stop" || event.type === "error") terminal = event.type;
      const usage = event.message?.usage ?? event.usage;
      if (!usage) return;
      const counts = [
        usage.input_tokens,
        usage.cache_creation_input_tokens,
        usage.cache_read_input_tokens,
        usage.output_tokens,
      ].map((n) => (n === undefined ? 0 : n));
      if (counts.some((n) => !Number.isSafeInteger(n) || n < 0))
        throw new MeterError("Invalid DeepSeek stream usage");
      // Reports are cumulative within a request. Keep reported costs even if the stream breaks.
      input = Math.max(input, counts[0] + counts[1]);
      cached = Math.max(cached, counts[2]);
      output = Math.max(output, counts[3]);
      const total = previous + ((input + output * 4) * 100 + cached * 2) * rate;
      if (!Number.isSafeInteger(total)) throw new MeterError("Invalid DeepSeek usage total");
      state.spent = total;
    }
    for await (const chunk of response.body) {
      partial += Buffer.from(chunk).toString("latin1");
      const lines = partial.split("\n");
      partial = lines.pop();
      for (const line of lines) parse(line);
      checkBudget();
      res.write(chunk);
      if (terminal) break;
    }
    if (!terminal) parse(partial);
    checkBudget();
    if (!terminal) throw new Error("Interrupted stream");
    if (terminal === "message_stop") {
      if (!input && !cached) throw new MeterError("Missing DeepSeek stream usage");
      calls++;
      if (calls % 10 === 1)
        console.log(
          `Headless model calls ${calls}, cumulative estimated CNY ${formatCny(state.spent)} / ${formatCny(limit)}`,
        );
    }
    res.end();
  }
  const server = NodeHttp.createServer(async (req, res) => {
    if (failed || active) {
      res.writeHead(failed ? 403 : 429).end();
      return;
    }
    active = true;
    try {
      await forward(req, res);
    } catch (e) {
      if (e instanceof MeterError || e instanceof SyntaxError) {
        failed = e instanceof MeterError ? e : new MeterError("Invalid gateway data");
        if (!res.headersSent) res.writeHead(403);
        res.end();
      } else {
        // A transport error belongs to this attempt only. Never turn it into a permanent 403.
        console.warn("DeepSeek transport interrupted");
        res.destroy();
      }
    } finally {
      active = false;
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
