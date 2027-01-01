import { afterEach, describe, expect, it } from "vitest";
import http from "node:http";
import { startHttpServer } from "../src/http-server.js";
import { loadConfig } from "../src/config.js";

const servers: http.Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }
});

function request(port: number, method: string, path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, method, path }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("HTTP health check server", () => {
  it("returns 200 ok on GET / and 404 on other routes", async () => {
    const listeningPort = await new Promise<number>((resolve, reject) => {
      const server = startHttpServer(0, resolve, reject);
      servers.push(server);
    });

    const okResponse = await request(listeningPort, "GET", "/");
    expect(okResponse.status).toBe(200);
    expect(okResponse.body).toBe("ok");

    const queryResponse = await request(listeningPort, "GET", "/?ping=1");
    expect(queryResponse.status).toBe(200);
    expect(queryResponse.body).toBe("ok");

    const notFoundResponse = await request(listeningPort, "GET", "/unknown");
    expect(notFoundResponse.status).toBe(404);

    const postResponse = await request(listeningPort, "POST", "/");
    expect(postResponse.status).toBe(404);
  });

  it("defaults PORT to 3000 and accepts custom PORT in config", () => {
    const defaultConfig = loadConfig({ DISCORD_TOKEN: "t", DISCORD_CLIENT_ID: "c" });
    expect(defaultConfig.PORT).toBe(3000);

    const customConfig = loadConfig({ DISCORD_TOKEN: "t", DISCORD_CLIENT_ID: "c", PORT: "8080" });
    expect(customConfig.PORT).toBe(8080);
  });

  it("returns 200 on GET /health when healthy and 503 when unhealthy", async () => {
    let healthy = true;
    const listeningPort = await new Promise<number>((resolve, reject) => {
      const server = startHttpServer(0, resolve, reject, () => (healthy ? { ok: true } : { ok: false, reason: "gateway_not_ready" }));
      servers.push(server);
    });

    const okRes = await request(listeningPort, "GET", "/health");
    expect(okRes.status).toBe(200);
    expect(JSON.parse(okRes.body)).toEqual({ status: "ok" });

    healthy = false;
    const failRes = await request(listeningPort, "GET", "/health");
    expect(failRes.status).toBe(503);
    expect(JSON.parse(failRes.body)).toEqual({ status: "unhealthy", reason: "gateway_not_ready" });

    // GET / stays 200 ok for Render keep-alive
    const rootRes = await request(listeningPort, "GET", "/");
    expect(rootRes.status).toBe(200);
    expect(rootRes.body).toBe("ok");
  });
});
