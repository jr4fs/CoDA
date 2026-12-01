import dotenv from "dotenv";
import path from "path";

// Services read their configuration at import time.
dotenv.config({ path: path.resolve(__dirname, "../../.env") });
