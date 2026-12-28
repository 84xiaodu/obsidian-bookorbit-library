#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const opts = {
    runtime: "",
    url: "",
    token: "",
    backend: "claude",
    once: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--runtime" && argv[i + 1]) opts.runtime = argv[++i];
    else if (arg === "--url" && argv[i + 1]) opts.url = argv[++i];
    else if (arg === "--token" && argv[i + 1]) opts.token = argv[++i];
    else if (arg === "--backend" && argv[i + 1]) opts.backend = argv[++i];
    else if (arg === "--once") opts.once = true;
    else if (arg === "--help" || arg === "-h") {
      process.stdout.write(
        "Usage: node watch.mjs [--runtime <file>] [--url <url>] [--token <token>] [--backend claude|agy] [--once]\n"
      );
      process.exit(0);
    }
  }
  return opts;
}

function loadRuntime(opts) {
  let baseUrl = opts.url || process.env.BOOKORBIT_COMPANION_URL || "";
  let token = opts.token || process.env.BOOKORBIT_COMPANION_TOKEN || "";
  if (baseUrl && token) {
    return { baseUrl: baseUrl.replace(/\/+$/, ""), token };
  }
  const candidates = [
    opts.runtime,
    process.env.BOOKORBIT_COMPANION_RUNTIME,
    path.resolve(__dirname, "..", ".companion-runtime.json"),
    path.resolve(process.cwd(), ".companion-runtime.json"),
  ].filter(Boolean);
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    baseUrl = baseUrl || `http://127.0.0.1:${data.port}`;
    token = token || data.token;
    if (baseUrl && token) return { baseUrl: baseUrl.replace(/\/+$/, ""), token };
  }
  throw new Error("未找到 BookOrbit 伴读运行时配置，请传入 --runtime 或 --url/--token。");
}

function httpJson(baseUrl, token, method, route, body) {
  return new Promise((resolve, reject) => {
    const target = new URL(route, baseUrl + "/");
    const payload = body === undefined ? null : JSON.stringify(body);
    const headers = {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    };
    if (payload !== null) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = Buffer.byteLength(payload);
    }
    const req = http.request(target, { method, headers }, res => {
      const chunks = [];
      res.on("data", chunk => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        if (res.statusCode < 200 || res.statusCode >= 300) {
          reject(new Error(`HTTP ${res.statusCode}: ${text}`));
          return;
        }
        try {
          resolve(text.trim() ? JSON.parse(text) : {});
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on("error", reject);
    req.setTimeout(15_000, () => req.destroy(new Error("Request timeout")));
    req.end(payload ?? undefined);
  });
}

function writeAndFlush(text) {
  return new Promise((resolve, reject) => {
    const ok = process.stdout.write(text, err => {
      if (err) reject(err);
      else resolve();
    });
    if (!ok) {
      process.stdout.once("drain", resolve);
    }
  });
}

function formatInboxEvent(item) {
  const header = `[BookOrbit kind=${item.kind || "question"} book_id=${item.book_id ?? "none"} id=${item.id}]`;
  const parts = [header];
  if (item.book_title) parts.push(`book=${JSON.stringify(item.book_title)}`);
  if (item.location?.label) parts.push(`loc=${JSON.stringify(item.location.label)}`);
  if (item.screenshot_path) parts.push(`screenshot=${JSON.stringify(item.screenshot_path)}`);
  if (item.selection?.text) parts.push(`selection=${JSON.stringify(item.selection.text)}`);
  parts.push(`question=${JSON.stringify(item.text || "")}`);
  return parts.join(" ") + "\n";
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const { baseUrl, token } = loadRuntime(opts);
  const backend = opts.backend === "agy" ? "agy" : "claude";

  let stopped = false;
  let activeReq = null;
  let draining = false;
  let drainAgain = false;
  let backoffMs = 500;
  let handledAny = false;

  const stop = () => {
    stopped = true;
    try { activeReq?.destroy(); } catch {}
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  async function drainPending() {
    if (draining) {
      drainAgain = true;
      return;
    }
    draining = true;
    try {
      do {
        drainAgain = false;
        const { items = [] } = await httpJson(baseUrl, token, "GET", "/api/inbox/pending");
        for (const item of items) {
          await writeAndFlush(formatInboxEvent(item));
          await httpJson(baseUrl, token, "POST", "/api/inbox/ack", { id: item.id });
          handledAny = true;
        }
      } while (drainAgain && !stopped);
      if (opts.once && handledAny) {
        stopped = true;
        try { activeReq?.destroy(); } catch {}
      }
    } catch (err) {
      process.stderr.write(`[watch] drain error: ${err.message}\n`);
    } finally {
      draining = false;
    }
  }

  function connect() {
    if (stopped) return;
    const sseUrl = new URL(`/api/events?client=channel&backend=${encodeURIComponent(backend)}`, baseUrl + "/");
    const req = http.request(sseUrl, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "text/event-stream",
      },
    }, res => {
      if (res.statusCode !== 200) {
        process.stderr.write(`[watch] SSE rejected: HTTP ${res.statusCode}\n`);
        res.resume();
        scheduleReconnect();
        return;
      }
      backoffMs = 500;
      void drainPending();

      let buffer = "";
      res.setEncoding("utf8");
      res.on("data", chunk => {
        buffer += chunk.replace(/\r\n/g, "\n");
        let idx;
        while ((idx = buffer.indexOf("\n\n")) !== -1) {
          const block = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          let eventName = "message";
          for (const line of block.split("\n")) {
            if (line.startsWith("event:")) eventName = line.slice(6).trim();
          }
          if (eventName === "inbox") {
            void drainPending();
          }
        }
      });
      res.on("end", () => {
        if (!stopped) scheduleReconnect();
      });
      res.on("error", err => {
        if (!stopped) {
          process.stderr.write(`[watch] stream error: ${err.message}\n`);
          scheduleReconnect();
        }
      });
    });

    activeReq = req;
    req.on("error", err => {
      if (!stopped) {
        process.stderr.write(`[watch] connect error: ${err.message}\n`);
        scheduleReconnect();
      }
    });
    req.end();
  }

  function scheduleReconnect() {
    if (stopped) return;
    const delay = backoffMs;
    backoffMs = Math.min(5000, Math.round(backoffMs * 1.6));
    setTimeout(connect, delay);
  }

  connect();
}

main().catch(err => {
  process.stderr.write(`[watch] fatal: ${err.message}\n`);
  process.exit(1);
});
