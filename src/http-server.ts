import http from "node:http";

/**
 * Starts a minimal HTTP server for Render health checks and keep-alive pings.
 * Responds with HTTP 200 "ok" on GET / and HTTP 404 on other routes.
 */
export function startHttpServer(
  port: number,
  onListening?: (port: number) => void,
  onError?: (error: Error) => void
): http.Server {
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    if (req.method === "GET" && pathname === "/") {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("ok");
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
