// Obsidian Social Network — video serving from R2 (Cloudflare free tier).
// GET /media/<file> — serves the video object stored under that key in the
// obsidian-network-media bucket. Supports HTTP Range so <video> can seek,
// mirroring the Node server's /media/ handler (network/src/server.ts).
// Objects are private by default; this Function is the delivery path (no
// public access is needed on the bucket). No Stream — video plays direct
// from R2. $0.
import type { EventContext, R2Bucket } from '@cloudflare/workers-types';

export interface Env {
  MEDIA?: R2Bucket;
}

const MIME: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
};

function jsonErr(status: number, message: string): Response {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

export async function onRequest(context: EventContext<Env, string, Record<string, unknown>>): Promise<Response> {
  const { request, env, params } = context;
  try {
    if (request.method !== 'GET') return jsonErr(404, 'not found');
    const key = (params.key as string | undefined) ?? '';
    if (!key || key.includes('/') || key.includes('..')) return jsonErr(400, 'bad path');
    if (!env.MEDIA) return jsonErr(500, 'media storage not configured — bind the R2 bucket as MEDIA (see DEPLOY-CLOUDFLARE.md)');
    const head = await env.MEDIA.head(key);
    if (!head) return jsonErr(404, 'media not found');
    const size = head.size;
    const dot = key.lastIndexOf('.');
    const ext = dot >= 0 ? key.slice(dot).toLowerCase() : '';
    const type = head.httpMetadata?.contentType ?? MIME[ext] ?? 'application/octet-stream';
    const range = request.headers.get('range');
    if (range) {
      const mm = /bytes=(\d*)-(\d*)/.exec(range);
      const start = mm?.[1] ? Number(mm[1]) : 0;
      const end = mm?.[2] ? Number(mm[2]) : size - 1;
      if (start >= size || end >= size || start > end) {
        return new Response(null, { status: 416, headers: { 'content-range': `bytes */${size}` } });
      }
      const obj = await env.MEDIA.get(key, { range: { offset: start, length: end - start + 1 } });
      if (!obj) return jsonErr(404, 'media not found');
      return new Response(obj.body, {
        status: 206,
        headers: {
          'content-type': type,
          'content-range': `bytes ${start}-${end}/${size}`,
          'accept-ranges': 'bytes',
          'content-length': String(end - start + 1),
        },
      });
    }
    const obj = await env.MEDIA.get(key);
    if (!obj) return jsonErr(404, 'media not found');
    return new Response(obj.body, {
      status: 200,
      headers: { 'content-type': type, 'content-length': String(size), 'accept-ranges': 'bytes' },
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'server error';
    return jsonErr(500, msg);
  }
}
