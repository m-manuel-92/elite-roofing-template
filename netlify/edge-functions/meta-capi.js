// Netlify Edge Function — Meta Conversions API relay
// Runtime: Deno (edge)
// Env vars required: META_PIXEL_ID, META_ACCESS_TOKEN

async function sha256hex(value) {
  const encoder = new TextEncoder();
  const data = encoder.encode(String(value).trim().toLowerCase());
  const hashBuffer = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hashBuffer))
    .map(b => b.toString(16).padStart(2, "0"))
    .join("");
}

export default async function handler(request, context) {
  if (request.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405 });
  }

  const pixelId = Deno.env.get("META_PIXEL_ID");
  const accessToken = Deno.env.get("META_ACCESS_TOKEN");

  if (!pixelId || !accessToken) {
    console.error("meta-capi: META_PIXEL_ID or META_ACCESS_TOKEN not set");
    return new Response(JSON.stringify({ success: false, error: "Missing configuration" }), {
      status: 500,
      headers: { "Content-Type": "application/json" }
    });
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return new Response(JSON.stringify({ success: false, error: "Invalid JSON" }), {
      status: 400,
      headers: { "Content-Type": "application/json" }
    });
  }

  const {
    event_id,
    fbclid,
    fbp,
    first_name,
    last_name,
    email,
    phone,
    address,
    client_user_agent
  } = body;

  // Build hashed user_data
  const userData = {};
  if (email)      userData.em  = [await sha256hex(email)];
  if (phone)      userData.ph  = [await sha256hex(phone.replace(/\D/g, ""))];
  if (first_name) userData.fn  = [await sha256hex(first_name)];
  if (last_name)  userData.ln  = [await sha256hex(last_name)];
  if (fbp)        userData.fbp = fbp;
  if (fbclid) {
    // fbc format: fb.1.<creation_time>.<fbclid>
    userData.fbc = fbclid.startsWith("fb.1.")
      ? fbclid
      : `fb.1.${Date.now()}.${fbclid}`;
  }

  // Client IP — forwarded by Netlify edge
  const clientIp = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  if (clientIp) userData.client_ip_address = clientIp;
  if (client_user_agent) userData.client_user_agent = client_user_agent;

  const payload = {
    data: [{
      event_name: "Lead",
      event_time: Math.floor(Date.now() / 1000),
      event_id: event_id || crypto.randomUUID(),
      event_source_url: request.headers.get("referer") || "",
      action_source: "website",
      user_data: userData,
      custom_data: {
        address: address || ""
      }
    }]
  };

  const graphUrl = `https://graph.facebook.com/v18.0/${pixelId}/events?access_token=${accessToken}`;

  // Up to 3 attempts with exponential backoff
  let lastError;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const resp = await fetch(graphUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });

      if (resp.ok) {
        const result = await resp.json();
        return new Response(
          JSON.stringify({ success: true, events_received: result.events_received }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      lastError = await resp.text();
    } catch (err) {
      lastError = err.message;
    }

    if (attempt < 2) {
      await new Promise(r => setTimeout(r, 300 * Math.pow(2, attempt)));
    }
  }

  console.error("meta-capi: all retries failed —", lastError);
  return new Response(
    JSON.stringify({ success: false, error: lastError }),
    { status: 502, headers: { "Content-Type": "application/json" } }
  );
}
