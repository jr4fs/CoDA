import "./loadEnvironment";
import { app } from "./app";
import { connectToMongo } from "./services/database.service";
import { failOrphanedSampling } from "./services/tasks.service";

async function start() {
  await connectToMongo();
  await failOrphanedSampling();
  const port = process.env.PORT || 8080;
  app.listen(port, () => console.log(`Server listening on http://localhost:${port}/api`));
}

start().catch((error) => {
  console.error("Backend startup failed", error);
  process.exit(1);
});
