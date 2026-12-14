/**
 * Cloudflare Workers entry point. Static files come from ./public via ASSETS;
 * /api/preview is handled here so link previews work without CORS.
 */
import { handlePreview } from './link-preview.js';

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/api/preview') return handlePreview(request, env, ctx);
    return env.ASSETS.fetch(request);
  },
};
