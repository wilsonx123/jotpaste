/**
 * Optional Worker entry point for Cloudflare Workers deployments.
 * The app itself is 100% static and runs entirely in the browser; this
 * worker only serves the files from ./public via the ASSETS binding.
 */
export default {
  async fetch(request, env) {
    return env.ASSETS.fetch(request);
  },
};
