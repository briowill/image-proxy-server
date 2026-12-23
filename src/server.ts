import dotenv from "dotenv";
import { createApp } from "./app";

// Load environment variables
dotenv.config();

const PORT = process.env.PORT || 3000;

const app = createApp({
  // Comma-separated list. Every request is refused when it is not set.
  allowed_origins: (process.env.ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean),
  max_file_size: parseInt(process.env.MAX_FILE_SIZE || "", 10) || 20 * 1024 * 1024,
  timeout_ms: parseInt(process.env.REQUEST_TIMEOUT || "", 10) || 30000,
  contact: process.env.CONTACT || undefined,
});

app.listen(PORT, () => {
  console.log(`Image proxy server running on port ${PORT}`);
  console.log(`Health check: http://localhost:${PORT}/health`);
  console.log(`Proxy endpoint: http://localhost:${PORT}/?url=<image_url>`);
});
