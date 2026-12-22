import 'dotenv/config';
import { createApp } from './app';
import { loadConfig } from './config';

const config = loadConfig();
const context = createApp(config);
context.writer.start();

const server = context.app.listen(config.port, () => {
  console.log(
    `[api-ts] listening on :${config.port} (sink=${config.databaseUrl ? 'postgres' : 'memory'}, ` +
      `queue=${config.queueMaxSize}, batch=${config.batchMaxEvents}/${config.batchWindowMs}ms)`
  );
});

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  console.log(`[api-ts] ${signal} received, draining queue and flushing batches...`);
  server.close();
  try {
    await context.writer.stop();
    await context.sink.close?.();
  } finally {
    process.exit(0);
  }
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
