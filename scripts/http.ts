import { connect, type ClientHttp2Session } from "node:http2";
import { setTimeout as delay } from "node:timers/promises";
import { Pool } from "undici";

type Headers = Record<string, string>;
type Method = "GET" | "POST";
const timeout = 90_000;
export interface WireResponse {
  status: number;
  replay: boolean;
  text: string;
}
export interface Transport {
  request(method: Method, path: string, headers?: Headers, data?: object, onSend?: () => void): Promise<WireResponse>;
  close(): Promise<void>;
}

function http1(origin: URL, concurrency: number): Transport {
  const pipeline = 128;
  const pool = new Pool(origin.origin, {
    connections: Math.max(4, Math.ceil(concurrency / pipeline)),
    pipelining: pipeline,
    headersTimeout: timeout,
    bodyTimeout: timeout,
  });
  return {
    request(method, path, headers, data, onSend) {
      return new Promise((resolve, reject) => {
        let status = 0;
        let replay = false;
        let sent = false;
        const chunks: Buffer[] = [];
        pool.dispatch({
          method, path, headers, body: data === undefined ? undefined : JSON.stringify(data),
          idempotent: Boolean(onSend) || method === "GET",
          blocking: false,
        }, {
          onRequestStart(controller) {
            // Undici can retry a disrupted pipeline. Count it as a failure in this harness.
            if (sent) {
              controller.abort(new Error("request was rescheduled by the HTTP transport"));
              return;
            }
            sent = true;
            onSend?.();
          },
          onResponseStart(_controller, statusCode, responseHeaders) {
            status = statusCode;
            replay = responseHeaders["idempotent-replay"] === "true";
          },
          onResponseData(_controller, chunk) { chunks.push(chunk); },
          onResponseEnd() { resolve({ status, replay, text: Buffer.concat(chunks).toString("utf8") }); },
          onResponseError(_controller, error) { reject(error); },
        });
      });
    },
    async close() { await pool.close(); },
  };
}

async function openSession(origin: URL, sessions: ClientHttp2Session[]): Promise<number> {
  const session = connect(origin.origin);
  sessions.push(session);
  return new Promise((resolve, reject) => {
    const ready = setTimeout(() => session.destroy(new Error("HTTP/2 connection timed out")), 15_000);
    session.on("error", (error) => { clearTimeout(ready); reject(error); });
    session.once("remoteSettings", (settings) => {
      clearTimeout(ready);
      resolve(Math.min(settings.maxConcurrentStreams ?? 128, 128));
    });
  });
}

async function http2(origin: URL, concurrency: number): Promise<Transport> {
  const sessions: ClientHttp2Session[] = [];
  try {
    const limit = await openSession(origin, sessions);
    if (limit < 1) throw new Error("the HTTP/2 server did not allow request streams");
    const count = Math.ceil(concurrency / limit);
    // Avoid a single synchronous wave of TLS handshakes.
    for (let remaining = count - 1; remaining > 0; remaining -= 24) {
      await Promise.all(Array.from({ length: Math.min(remaining, 24) }, () => openSession(origin, sessions)));
    }
  } catch (error) {
    sessions.forEach((session) => session.destroy());
    throw error;
  }
  let next = 0;
  return {
    request(method, path, headers, data, onSend) {
      const session = sessions[next++ % sessions.length]!;
      return new Promise((resolve, reject) => {
        const requestHeaders = method === "POST" && data === undefined
          ? { ...headers, "content-length": "0" }
          : headers;
        const stream = session.request({ ":method": method, ":path": path, ...requestHeaders });
        const deadline = setTimeout(() => stream.destroy(new Error("HTTP/2 request timed out")), timeout);
        let status = 0;
        let replay = false;
        const chunks: Buffer[] = [];
        stream.once("finish", () => onSend?.());
        stream.on("response", (incoming) => {
          status = Number(incoming[":status"]);
          replay = incoming["idempotent-replay"] === "true";
        });
        stream.on("data", (chunk: Buffer) => chunks.push(chunk));
        stream.once("error", reject);
        stream.once("end", () => {
          if (!status) reject(new Error("HTTP/2 stream ended without a response"));
          else resolve({ status, replay, text: Buffer.concat(chunks).toString("utf8") });
        });
        stream.once("close", () => {
          clearTimeout(deadline);
          if (!stream.readableEnded) reject(new Error("HTTP/2 stream closed before the response completed"));
        });
        stream.end(data === undefined ? undefined : JSON.stringify(data));
      });
    },
    async close() {
      sessions.forEach((session) => session.close());
      for (let attempt = 0; attempt < 10 && sessions.some((session) => !session.destroyed); attempt++) {
        await delay(25);
      }
      sessions.forEach((session) => session.destroy());
    },
  };
}

export async function createTransport(origin: URL, concurrency: number): Promise<Transport> {
  if (origin.protocol === "https:" && process.env.NCD_BURST_HTTP1 !== "1") {
    return http2(origin, concurrency);
  }
  if (origin.protocol !== "http:" && origin.protocol !== "https:") throw new Error("Use an HTTP or HTTPS origin");
  return http1(origin, concurrency);
}
