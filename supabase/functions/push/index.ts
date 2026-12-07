// AuraSheet push sender (Supabase Edge Function).
//
//   GET  -> { publicKey }  VAPID public key the browser needs to subscribe.
//   POST -> called by the database whenever a notification row is inserted;
//           sends a Web Push message to every device of that user.
//
// Secrets it needs (Supabase > Edge Functions > Secrets):
//   VAPID_PRIVATE_JWK  the private key JSON from `npx @pushforge/builder vapid`
//   PUSH_SECRET        any random string; must match private.config 'push_secret'
//   VAPID_CONTACT      optional, e.g. mailto:you@example.com
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided automatically.
//
// Deploy with "Verify JWT" turned OFF (the function checks PUSH_SECRET itself).

import { buildPushHTTPRequest } from "npm:@pushforge/builder@2";
import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { ...cors, "Content-Type": "application/json" } });
}

function getJwk() {
  const raw = Deno.env.get("VAPID_PRIVATE_JWK");
  if (!raw) throw new Error("VAPID_PRIVATE_JWK secret is not set");
  return JSON.parse(raw);
}

// Uncompressed P-256 public key (0x04 || x || y), base64url, from the private JWK.
function publicKeyFromJwk(jwk: { x: string; y: string }) {
  const dec = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "==".slice(0, (4 - (s.length % 4)) % 4)), (c) => c.charCodeAt(0));
  const x = dec(jwk.x), y = dec(jwk.y);
  const out = new Uint8Array(65);
  out[0] = 4; out.set(x, 1); out.set(y, 33);
  return btoa(String.fromCharCode(...out)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });

  try {
    if (req.method === "GET") return json({ publicKey: publicKeyFromJwk(getJwk()) });

    if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
    if (req.headers.get("x-push-secret") !== Deno.env.get("PUSH_SECRET")) return json({ error: "forbidden" }, 403);

    const { user_id, title, body, url, id } = await req.json();
    const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const { data: subs, error } = await admin.from("push_subscriptions").select("*").eq("user_id", user_id);
    if (error) throw error;

    const privateJWK = getJwk();
    const contact = Deno.env.get("VAPID_CONTACT") ?? "mailto:admin@aurasheet.invalid";
    let sent = 0;
    for (const s of subs ?? []) {
      try {
        const reqParts = await buildPushHTTPRequest({
          privateJWK,
          subscription: { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
          message: { payload: { title, body, url, tag: `n${id}` }, adminContact: contact, options: { ttl: 86400, urgency: "normal" } },
        });
        const res = await fetch(reqParts.endpoint, { method: "POST", headers: reqParts.headers, body: reqParts.body });
        if (res.status === 404 || res.status === 410) {
          await admin.from("push_subscriptions").delete().eq("endpoint", s.endpoint); // device unsubscribed
        } else if (res.ok) sent++;
        else console.error("push failed", res.status, await res.text());
      } catch (e) {
        console.error("push error", e);
      }
    }
    return json({ sent });
  } catch (e) {
    console.error(e);
    return json({ error: String(e) }, 500);
  }
});
