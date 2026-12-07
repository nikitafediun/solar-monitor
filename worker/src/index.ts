/**
 * solar-monitor on Cloudflare Workers.
 *
 * Stage 0: a placeholder that proves the toolchain works. The collector
 * (scheduled), Telegram webhook and dashboard (fetch) are added in later stages.
 */
export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      return Response.json({ ok: true, service: "solar-monitor" });
    }
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
