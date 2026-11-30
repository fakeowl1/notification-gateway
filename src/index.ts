import { buildApp } from "./app.js";
import { loadConfig } from "./shared/config.js";

const app = buildApp();
const config = loadConfig();

await app.listen({
  port: config.port,
  host: "0.0.0.0",
});
