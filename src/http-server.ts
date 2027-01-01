import http from "node:http";

export interface HealthCheckStatus {
  ok: boolean;
  reason?: string;
}

/**
 * Starts a minimal HTTP server for Render health checks and keep-alive pings.
 * Responds with HTTP 200 "ok" on GET /, health JSON on GET /health, and 404 elsewhere.
 */
export function startHttpServer(
  port: number,
  onListening?: (port: number) => void,
  onError?: (error: Error) => void,
  healthCheck?: () => HealthCheckStatus
): http.Server {
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    if (req.method === "GET" && pathname === "/") {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("ok");
      return;
    }
    if (req.method === "GET" && pathname === "/health") {
      const status = healthCheck ? healthCheck() : { ok: true };
      if (status.ok) {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ status: "ok" }));
      } else {
        res.writeHead(503, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ status: "unhealthy", reason: status.reason ?? "unhealthy" }));
      }
      return;
    }
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not Found");
  });

  server.on("error", (error) => {
    onError?.(error);
  });

  server.listen(port, () => {
    const address = server.address();
    const actualPort = typeof address === "object" && address !== null ? address.port : port;
    onListening?.(actualPort);
  });

  return server;
}
