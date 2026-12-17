// Express.js server entrypoint for CHA-BAGAN SRE Commander (backend/src/server.js).
import express from "express";
import apiRouter from "./routes/api.js";
import { initStore } from "./store.js";

const PORT = Number(process.env.PORT || 8000);

initStore();

const app = express();
app.use(express.json({ limit: "2mb" }));
app.use("/api", apiRouter);

app.listen(PORT, "127.0.0.1", () => {
  console.log(`Express.js SRE Commander API running on http://127.0.0.1:${PORT}`);
});
