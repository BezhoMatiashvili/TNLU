import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  experimental: {
    // src/proxy.ts matches /api/**, and Next buffers every proxied request body in
    // memory with a 10MB default cap — past it the body is silently TRUNCATED and the
    // handler still runs, which for a product photo upload would mean a corrupt image
    // with a 200 response. Uploads are one file per request, capped server-side at
    // MAX_UPLOAD_BYTES (15 MiB) in lib/inventory/images.ts; this leaves multipart headroom.
    proxyClientMaxBodySize: "20mb",
  },
};

export default nextConfig;
