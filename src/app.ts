import express, { Request, Response } from "express";
import { createImageFetcher, ImageFetcherOptions } from "./lib/image.fetcher";
import { logError } from "./lib/logger";

export interface AppOptions extends ImageFetcherOptions {
  /** Sites allowed to call the proxy. With none set, every request is refused. */
  allowed_origins: string[];
}

/** Returns the caller's origin, or null when it is missing or not readable. */
function getRequestOrigin(req: Request): string | null {
  const origin = req.headers.origin || req.headers.referer;
  if (!origin) return null;
  try {
    return new URL(origin).origin;
  } catch {
    return null;
  }
}

/**
 * Builds the Express app. Kept apart from server.ts so tests can run it with
 * their own settings.
 */
export function createApp({ allowed_origins, ...fetcher_options }: AppOptions) {
  const app = express();
  const fetchImage = createImageFetcher(fetcher_options);

  /** Lets the calling site read the response, errors included. */
  const setCorsHeaders = (req: Request, res: Response): void => {
    const origin = getRequestOrigin(req);
    res.set({
      "Access-Control-Allow-Origin":
        origin && allowed_origins.includes(origin) ? origin : allowed_origins[0] ?? "*",
      "Access-Control-Allow-Methods": "GET",
      "Access-Control-Allow-Headers": "Content-Type",
      Vary: "Origin",
    });
  };

  /** Only serves requests from the sites in ALLOWED_ORIGINS. */
  const checkOrigin = (req: Request, res: Response, next: express.NextFunction): void => {
    setCorsHeaders(req, res);
    const origin = getRequestOrigin(req);
    if (!origin || !allowed_origins.includes(origin)) {
      res.status(403).json({ error: "Access denied: Origin not allowed" });
      return;
    }
    next();
  };

  // Handle OPTIONS preflight requests
  app.options("/", (req: Request, res: Response): void => {
    setCorsHeaders(req, res);
    res.status(204).send();
  });

  /**
   * Downloads one image and passes it on: GET /?url=<image_url>
   * Failures return { error, reason }, where reason is a FailureReason, and
   * retry_after (seconds) when the site sent a Retry-After header, and
   * file_size (bytes) when a file is too large and the site gave its size.
   */
  app.get("/", checkOrigin, async (req: Request, res: Response): Promise<void> => {
    const image_url = req.query.url;
    if (typeof image_url !== "string" || !image_url) {
      res.status(400).json({ error: "Image URL is required", reason: "not_an_image" });
      return;
    }

    let parsed_url: URL;
    try {
      parsed_url = new URL(image_url);
    } catch {
      res.status(400).json({ error: "Invalid URL format", reason: "not_an_image" });
      return;
    }

    const result = await fetchImage(parsed_url);
    if (!result.ok) {
      await logError({
        error_details: `${result.reason}: ${result.error} (${parsed_url.hostname})`,
        log_context: "image-proxy",
        build_version: "1.1.0",
      });
      res
        .status(result.status)
        .json({
          error: result.error,
          reason: result.reason,
          retry_after: result.retry_after,
          file_size: result.file_size,
        });
      return;
    }

    res
      .status(200)
      .set({
        "Content-Type": result.content_type,
        "Cache-Control": "public, max-age=3600",
        // An SVG can contain scripts. These stop them if it is opened directly.
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
      })
      .send(result.body);
  });

  // Health check endpoint
  app.get("/health", (_req: Request, res: Response): void => {
    res.status(200).json({ status: "ok" });
  });

  return app;
}
