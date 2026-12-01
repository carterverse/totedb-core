import { timingSafeEqual } from "node:crypto";
import type { Server } from "node:http";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Request, Response, NextFunction } from "express";
import { MemoryStore } from "../db/store.js";
import type { AppConfig } from "../config.js";
import { createMcpServer } from "./server.js";

function tokenMatches(provided: string | undefined, expected: string): boolean {
  if (!provided?.startsWith("Bearer ")) return false;
  const providedToken = Buffer.from(provided.slice("Bearer ".length));
  const expectedToken = Buffer.from(expected);
  return (
    providedToken.length === expectedToken.length &&
    timingSafeEqual(providedToken, expectedToken)
  );
}

export async function serveHttp(
  store: MemoryStore,
  config: AppConfig,
): Promise<Server> {
  const app = createMcpExpressApp({ host: config.host });

  app.get("/healthz", (_req, res) => {
    res.status(200).json({ status: "ok", service: "totedb" });
  });

  app.use("/mcp", (req: Request, res: Response, next: NextFunction) => {
    const origin = req.get("origin");
    if (
      origin &&
      config.allowedOrigins.length > 0 &&
      !config.allowedOrigins.includes(origin)
    ) {
      res.status(403).json({ error: "Origin is not allowed." });
      return;
    }
    if (
      config.bearerToken &&
      !tokenMatches(req.get("authorization"), config.bearerToken)
    ) {
      res.status(401).json({ error: "Missing or invalid bearer token." });
      return;
    }
    next();
  });

  app.post("/mcp", async (req, res) => {
    const server = createMcpServer(store);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
      res.on("close", () => {
        void transport.close();
        void server.close();
      });
    } catch (error) {
      process.stderr.write(
        `MCP request failed: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error" },
          id: null,
        });
      }
    }
  });

  app.get("/mcp", (_req, res) => {
    res.status(405).json({
      jsonrpc: "2.0",
      error: {
        code: -32000,
        message: "This stateless endpoint accepts MCP requests over POST.",
      },
      id: null,
    });
  });
  app.delete("/mcp", (_req, res) => {
    res.status(405).json({
      jsonrpc: "2.0",
      error: { code: -32000, message: "No server session to delete." },
      id: null,
    });
  });

  return await new Promise<Server>((resolve, reject) => {
    const httpServer = app.listen(config.port, config.host, () => {
      process.stderr.write(
        `ToteDB MCP listening at http://${config.host}:${config.port}/mcp\n`,
      );
      resolve(httpServer);
    });
    httpServer.once("error", reject);
  });
}
