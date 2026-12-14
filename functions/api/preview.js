/* Cloudflare Pages Function: GET /api/preview?url=<absolute URL> */
import { handlePreview } from '../../src/link-preview.js';

export const onRequestGet = context => handlePreview(context.request, context.env, context);
