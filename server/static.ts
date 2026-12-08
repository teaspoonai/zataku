import fs from "node:fs";
import path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";

// The built app's files (what `vite build` writes to dist/), for the standalone server. A path
// with no file behind it and no extension is a route of the page's own, and gets index.html.
// index.html can be changed on its way out (the server tells the page where the sandbox is);
// the hashed files under assets/ are kept by the browser for good.

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".map": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
};

export interface StaticOptions {
  /** the folder to serve (dist/) */
  dir: string;
  /** change index.html as it is sent */
  page?: (html: string) => string;
}

/** a request handler for the app's files: true when it answered */
export function staticFiles(opts: StaticOptions) {
  const root = path.resolve(opts.dir);
  const index = path.join(root, "index.html");
  if (!fs.existsSync(index))
    throw new Error(`there is no built app in ${root} (run npm run build first)`);
  let page: string | null = null; // index.html as sent, made once
  const sendPage = (req: IncomingMessage, res: ServerResponse) => {
    page ??= (opts.page ?? ((h) => h))(fs.readFileSync(index, "utf8"));
    res.writeHead(200, {
      "content-type": TYPES[".html"]!,
      "cache-control": "no-cache",
      "x-content-type-options": "nosniff",
    });
    res.end(req.method === "HEAD" ? undefined : page);
  };

  return (req: IncomingMessage, res: ServerResponse): boolean => {
    if (req.method !== "GET" && req.method !== "HEAD") return false;
    let rel: string;
    try {
      rel = decodeURIComponent(new URL(req.url ?? "/", "http://app").pathname);
    } catch {
      res.writeHead(400).end();
      return true;
    }
    const file = path.resolve(root, `.${rel}`);
    if (file !== root && !file.startsWith(root + path.sep)) {
      res.writeHead(404).end(); // outside the folder
      return true;
    }
    if (file === root || file === index) {
      sendPage(req, res);
      return true;
    }
    let stat: fs.Stats | null = null;
    try {
      stat = fs.statSync(file);
    } catch {
      stat = null;
    }
    if (!stat?.isFile()) {
      if (path.extname(rel)) {
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("Not found");
        return true;
      }
      sendPage(req, res); // one of the page's own routes
      return true;
    }
    const hashed = rel.startsWith("/assets/");
    res.writeHead(200, {
      "content-type": TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream",
      "content-length": stat.size,
      "cache-control": hashed ? "public, max-age=31536000, immutable" : "no-cache",
      "x-content-type-options": "nosniff",
    });
    if (req.method === "HEAD") res.end();
    else fs.createReadStream(file).pipe(res);
    return true;
  };
}
