import { buildApp } from "./app.js";
import { loadConfig } from "./shared/config.js";

const config = loadConfig();
const app = buildApp({ config });

let isClosing = false;

async function closeApp(signal: NodeJS.Signals | "startup_failure"): Promise<void> {
  if (isClosing) return;
  isClosing = true;
  try {
    await app.close();
  } catch (error) {
    app.log.error({ signal, error }, "Failed to close application resources");
    process.exitCode = 1;
  }
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void closeApp(signal);
  });
}

try {
  await app.listen({
    port: config.port,
    host: "0.0.0.0",
  });
} catch (error) {
  await closeApp("startup_failure");
  throw error;
}
