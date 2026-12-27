import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { LOCKED_MODEL_ID } from './config/index.js';
import { createWonderVerseMcpServer } from './mcp/server.js';
import { createRuntime } from './runtime.js';
import { createHttpMcpServer } from './server/http.js';

async function main(): Promise<void> {
  const runtime = createRuntime();
  const useStdio =
    process.argv.includes('--stdio') || runtime.config.mcpTransport === 'stdio';

  // Run retention cleanup on startup (non-blocking if empty)
  const cleanup = await runtime.storage.cleanupExpiredFiles(
    runtime.config.audioRetentionDays,
    runtime.config.quarantineRetentionDays,
  );
  if (cleanup.audioDeleted > 0 || cleanup.quarantineDeleted > 0) {
    runtime.logger.info('Cleaned up expired files on startup', cleanup);
  }

  if (useStdio) {
    const mcpServer = createWonderVerseMcpServer(runtime);
    const transport = new StdioServerTransport();
    await mcpServer.connect(transport);
    runtime.logger.info('WonderVerse MCP server started on stdio', {
      model: LOCKED_MODEL_ID,
    });

    const shutdown = async () => {
      await mcpServer.close();
      runtime.close();
      process.exit(0);
    };
    process.on('SIGINT', () => void shutdown());
    process.on('SIGTERM', () => void shutdown());
    return;
  }

  if (!runtime.config.mcpAuthToken) {
    runtime.logger.warn(
      'MCP_AUTH_TOKEN is not set. All /mcp requests will be rejected with 401 Unauthorized until MCP_AUTH_TOKEN is configured.',
    );
  }

  const httpServer = createHttpMcpServer(runtime);
  httpServer.listen(runtime.config.port, runtime.config.host, () => {
    runtime.logger.info('WonderVerse MCP HTTP server listening', {
      host: runtime.config.host,
      port: runtime.config.port,
      endpoint: `http://${runtime.config.host}:${runtime.config.port}/mcp`,
      model: LOCKED_MODEL_ID,
    });
  });

  const shutdown = () => {
    runtime.logger.info('Shutting down WonderVerse MCP server...');
    httpServer.close(() => {
      runtime.close();
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  process.stderr.write(`Fatal startup error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
