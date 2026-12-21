import { Env, HttpError, assert, json, settings, rateLimit } from '../core';

type Courier = "steadfast" | "pathao";

interface StoredOrder {
  id: string;
  status: string;
  customer_name: string;
  customer_phone: string;
  customer_address: string;
  total_amount: number;
  notes: string | null;
  courier_id: string | null;
  courier_consignment_id: string | null;
  courier_tracking_code: string | null;
}

interface CourierCredentials {
  steadfast_api_key?: string;
  steadfast_secret_key?: string;
  pathao_client_id?: string;
  pathao_client_secret?: string;
  pathao_username?: string;
  pathao_password?: string;
  pathao_store_id?: string;
}

export async function handle(req: Request, env: Env): Promise<Response> {
  const { orderId, courier, pathaoCityId, pathaoZoneId } = await req.json<{
    orderId?: string; courier?: Courier; pathaoCityId?: number; pathaoZoneId?: number;
  }>();
  assert(typeof orderId === "string" && /^[0-9a-f-]{36}$/i.test(orderId), "Invalid order ID");
  assert(courier === "steadfast" || courier === "pathao", "Invalid courier");
  const order = await env.DB.prepare(`SELECT id,status,customer_name,customer_phone,customer_address,total_amount,notes,
    courier_id,courier_consignment_id,courier_tracking_code FROM orders WHERE id=?`).bind(orderId).first<StoredOrder>();
  assert(order, "Order not found", 404);
  if (order.courier_id && order.courier_consignment_id) {
    return json({ success: true, message: "অর্ডারটি ইতিমধ্যে কুরিয়ারে পাঠানো হয়েছে",
      consignmentId: order.courier_consignment_id, trackingCode: order.courier_tracking_code });
  }
  assert(!order.courier_id && ['pending','confirmed','processing'].includes(order.status),
    "This order cannot be dispatched. Check its courier and status.", 409);

  const credentials: CourierCredentials = await settings(env);
  if (courier === "steadfast") {
    assert(credentials.steadfast_api_key && credentials.steadfast_secret_key, "Configure Steadfast credentials first", 503);
  } else {
    assert(Number.isSafeInteger(pathaoCityId) && Number(pathaoCityId)>0 &&
      Number.isSafeInteger(pathaoZoneId) && Number(pathaoZoneId)>0, "Enter the Pathao city and zone IDs");
    assert(credentials.pathao_client_id && credentials.pathao_client_secret && credentials.pathao_username &&
      credentials.pathao_password && /^[1-9]\d*$/.test(credentials.pathao_store_id ?? ""), "Configure Pathao credentials and store ID first", 503);
  }

  const lockKey = "courier:" + orderId;
  const lock = await env.DB.prepare(`INSERT INTO checkout_guards(key,order_id,expires_at)
    SELECT ?,id,2147483647 FROM orders
    WHERE id=? AND status IN ('pending','confirmed','processing') AND coalesce(courier_id,'')=''
      AND coalesce(courier_consignment_id,'')='' AND coalesce(courier_tracking_code,'')='' AND courier_sent_at IS NULL
      AND NOT EXISTS(SELECT 1 FROM order_logs WHERE order_id=orders.id AND action='courier_sent')
    ON CONFLICT(key) DO NOTHING RETURNING key`).bind(lockKey,orderId).first();
  assert(lock, "আগে পাঠানোর চেষ্টা হয়েছে। আবার পাঠানোর আগে কুরিয়ার ড্যাশবোর্ডে ইনভয়েসটি যাচাই করুন।", 409);
  const details = {
    orderId,
    recipientName: order.customer_name,
    recipientPhone: order.customer_phone,
    recipientAddress: order.customer_address,
    codAmount: order.total_amount,
    note: order.notes ?? undefined,
  };
  let result;
  try {
    result = courier === "steadfast"
      ? await sendToSteadfast(credentials, details)
      : await sendToPathao(credentials, { ...details, cityId: pathaoCityId!, zoneId: pathaoZoneId! });
    assert(result.consignmentId, "Courier confirmation is missing. Check the courier dashboard before retrying.", 502);
    const sentAt = new Date().toISOString();
    const [updated, logged] = await env.DB.batch([
      env.DB.prepare(`UPDATE orders SET courier_id=?,courier_consignment_id=?,courier_tracking_code=?,courier_sent_at=?,
        status=CASE WHEN status IN ('pending','confirmed','processing') THEN 'shipped' ELSE status END WHERE id=?`)
        .bind(courier,result.consignmentId,result.trackingCode,sentAt,orderId),
      env.DB.prepare(`INSERT INTO order_logs(order_id,action,new_status,notes)
        SELECT id,'courier_sent',status,? FROM orders WHERE id=?`)
        .bind("Courier: " + courier + " · " + result.consignmentId,orderId),
    ]);
    assert(updated.meta.changes > 0 && logged.meta.changes > 0, "Courier confirmation could not be linked to the order", 502);
  } catch (error) {
    // A timeout or lost reply can follow a successful booking. Retain the lock
    // until the courier dashboard has been checked.
    if (error instanceof HttpError && [409, 502].includes(error.status)) throw error;
    if (error instanceof HttpError && error.status === 422) {
      await env.DB.prepare("DELETE FROM checkout_guards WHERE key=?").bind(lockKey).run();
      throw error;
    }
    throw new HttpError(502, "Dispatch could not be confirmed. Check the courier dashboard before retrying.");
  }
  return json({ success: true, message: "অর্ডার কুরিয়ারে পাঠানো হয়েছে", ...result });
}

const steadfastBase = "https://portal.packzy.com/api/v1";

function steadfastHeaders(credentials: CourierCredentials) {
  const apiKey = credentials.steadfast_api_key?.trim();
  const secret = credentials.steadfast_secret_key?.trim();
  assert(apiKey && secret, "Steadfast API Key ও Secret Key সেভ করুন।", 422);
  return { "Content-Type": "application/json", Accept: "application/json", "User-Agent": "NextlookBD/1.0", "Api-Key": apiKey, "Secret-Key": secret };
}

function steadfastInvoice(id: string) {
  return id.slice(0, 8).toUpperCase();
}

export async function checkSteadfastInvoice(req: Request, env: Env): Promise<Response> {
  const { orderId } = await req.json<{ orderId?: string }>();
  assert(typeof orderId === "string" && /^[0-9a-f-]{36}$/i.test(orderId), "Invalid order ID");
  const order = await env.DB.prepare(`SELECT id,status,courier_id,courier_consignment_id,courier_tracking_code,courier_sent_at,
    EXISTS(SELECT 1 FROM order_logs WHERE order_id=orders.id AND action='courier_sent') AS logged,
    EXISTS(SELECT 1 FROM checkout_guards WHERE key='courier:'||orders.id AND order_id=orders.id) AS locked
    FROM orders WHERE id=?`).bind(orderId).first<StoredOrder & { locked: number; logged: number; courier_sent_at: string | null }>();
  assert(order, "Order not found", 404);
  assert(!order.courier_id || order.courier_id === "steadfast", "অন্য কুরিয়ারের অর্ডার।", 409);
  const invoice = steadfastInvoice(order.id);
  const cid = order.courier_consignment_id;
  if (!cid && !order.locked && !order.courier_id && !order.courier_tracking_code && !order.courier_sent_at && !order.logged) {
    const ready = ["pending", "confirmed", "processing"].includes(order.status);
    return json({ ready, invoice, message: ready ? "" : "এই অর্ডারের বর্তমান অবস্থায় কুরিয়ারে পাঠানো যাবে না।" });
  }
  // Fresh orders never consume a merchant lookup or its rate limit.
  await rateLimit(env, "steadfast-invoice:" + order.id, 1, 60);
  const headers = steadfastHeaders(await settings(env));
  const path = cid ? "status_by_cid/" + encodeURIComponent(cid) : "status_by_invoice/" + invoice;
  const response = await fetch(steadfastBase + "/" + path, {
    method: "GET", headers, redirect: "error", signal: AbortSignal.timeout(10_000),
  }).catch(() => null);
  assert(response, "Steadfast-এ পৌঁছানো যায়নি। পুনরায় বুকিং করবেন না।", 503);
  const result = await response.json().catch(() => null) as {status?: number | string; delivery_status?: string} | null;
  const code = response.ok ? Number(result?.status ?? response.status) : response.status;
  if ([401, 403, 404].includes(code)) {
    throw new HttpError(409, `ইনভয়েস ${invoice} যাচাই হয়নি (${code})। আবার পাঠানোর আগে একই মার্চেন্ট প্রোফাইলে খুঁজুন।`);
  }
  const status = result?.delivery_status;
  assert(code === 200 && typeof status === "string" && /^[a-z_]{2,60}$/i.test(status)
    && !["unknown", "not_found"].includes(status.toLowerCase()),
    "বুকিং নিশ্চিত হয়নি। আবার পাঠানোর আগে Steadfast ড্যাশবোর্ড দেখুন।", 503);
  return json({ ready: false, invoice, message: `Steadfast · ${invoice} · ${status}` });
}

export async function verifySteadfast(_request: Request, env: Env): Promise<Response> {
  const headers = steadfastHeaders(await settings(env));
  const signal = AbortSignal.timeout(10_000);
  let response: Response;
  try {
    response = await fetch(steadfastBase + "/get_balance", {
      method: "GET", headers, redirect: "error", signal,
    });
  } catch {
    throw new HttpError(503, signal.aborted
      ? "Steadfast ১০ সেকেন্ডের মধ্যে উত্তর দেয়নি।"
      : "সাইটের সার্ভার থেকে Steadfast-এ সংযোগ করা যায়নি।");
  }

  const result = await response.json<{ status?: unknown; current_balance?: unknown }>().catch(() => null);
  const status = response.ok && result?.status != null ? Number(result.status) : response.status;
  if (status === 429) throw new HttpError(429, "Steadfast অনুরোধের সীমা শেষ হয়েছে। পরে চেষ্টা করুন।");
  if (status === 401 || status === 403) {
    throw new HttpError(422, `Steadfast অ্যাক্সেস দেয়নি (${status})। মার্চেন্ট প্যানেলে API অনুমতি ও কী যাচাই করুন।`);
  }
  if (!response.ok || status !== 200) {
    const code = Number.isInteger(status) && status >= 400 && status <= 599 ? status : response.status;
    throw new HttpError(503, `Steadfast থেকে অপ্রত্যাশিত উত্তর এসেছে (কোড ${code})।`);
  }
  const balance = result?.current_balance;
  if ((typeof balance !== "number" && typeof balance !== "string") ||
      String(balance).trim() === "" || !Number.isFinite(Number(balance))) {
    throw new HttpError(503, "Steadfast উত্তর দিয়েছে, তবে ব্যালেন্সের তথ্য পাওয়া যায়নি।");
  }
  return json({ success: true });
}

async function sendToSteadfast(
  credentials: CourierCredentials,
  data: {
    orderId: string;
    recipientName: string;
    recipientPhone: string;
    recipientAddress: string;
    codAmount: number;
    note?: string;
  }
) {
  const signal = AbortSignal.timeout(25_000);
  const response = await fetch(steadfastBase + "/create_order", {
    method: "POST",
    redirect: "error",
    signal,
    headers: steadfastHeaders(credentials),
    body: JSON.stringify({
      invoice: steadfastInvoice(data.orderId),
      recipient_name: data.recipientName,
      recipient_phone: data.recipientPhone,
      recipient_address: data.recipientAddress,
      cod_amount: data.codAmount,
      note: data.note || "",
    }),
  }).catch(() => {
    throw new HttpError(502, signal.aborted
      ? "২৫ সেকেন্ডে Steadfast উত্তর দেয়নি। আবার পাঠানোর আগে ইনভয়েস যাচাই করুন।"
      : "Steadfast-এর সঙ্গে সংযোগ ব্যর্থ হয়েছে। আবার পাঠানোর আগে ইনভয়েস যাচাই করুন।");
  });

  // Only release the reservation on an explicit rejection. A lost reply
  // may still represent a successful booking.
  if (response.status === 401 || response.status === 403) {
    throw new HttpError(422, "Steadfast অ্যাক্সেস প্রত্যাখ্যান করেছে। API Key ও Secret Key যাচাই করুন।");
  }
  if ([404, 405, 413, 415, 429].includes(response.status)) {
    throw new HttpError(422, response.status === 429
      ? "Steadfast অনুরোধের সীমা শেষ হয়েছে। পরে চেষ্টা করুন।"
      : `Steadfast বুকিং গ্রহণ করেনি (HTTP ${response.status})।`);
  }
  const result = await response.json<{
    status?: number | string;
    consignment?: { consignment_id: string | number; tracking_code: string };
  }>().catch(() => null);
  assert(result, `Steadfast-এর উত্তর পড়া যায়নি (HTTP ${response.status})। আবার পাঠানোর আগে ইনভয়েস যাচাই করুন।`, 502);
  const status = response.ok ? Number(result.status) : response.status;
  // An existing invoice can mean the first attempt succeeded. Never release its lock.
  const rejection = result as { message?: unknown; errors?: { invoice?: unknown } };
  if (!result.consignment?.consignment_id && (rejection.errors?.invoice ||
      /duplicate|already (?:exists|used|taken|been taken)/i.test(String(rejection.message)))) {
    throw new HttpError(409, "ইনভয়েসটি আগে ব্যবহার হয়ে থাকতে পারে। Steadfast-এ যাচাই করুন।");
  }
  if (!result.consignment?.consignment_id && [400, 401, 403, 422].includes(status)) {
    throw new HttpError(422, "Steadfast বুকিং গ্রহণ করেনি। কুরিয়ার সেটিংস ও অর্ডারের তথ্য যাচাই করুন।");
  }
  if (status === 429 && !result.consignment?.consignment_id) {
    throw new HttpError(422, "Steadfast অনুরোধের সীমা শেষ হয়েছে। পরে চেষ্টা করুন।");
  }
  if (!response.ok || status !== 200) {
    throw new HttpError(502, `Steadfast বুকিং নিশ্চিত করেনি (HTTP ${response.status})। ইনভয়েস যাচাই করুন।`);
  }

  return {
    consignmentId: String(result.consignment?.consignment_id || ""),
    trackingCode: result.consignment?.tracking_code || "",
  };
}

async function sendToPathao(
  credentials: CourierCredentials,
  data: {
    orderId: string;
    recipientName: string;
    recipientPhone: string;
    recipientAddress: string;
    cityId: number;
    zoneId: number;
    codAmount: number;
    note?: string;
  }
) {
  const { pathao_client_id, pathao_client_secret, pathao_username, pathao_password, pathao_store_id } = credentials;

  if (!pathao_client_id || !pathao_client_secret || !pathao_username || !pathao_password) {
    throw new Error("Pathao API credentials not configured");
  }

  // First, get access token
  const tokenResponse = await fetch("https://api-hermes.pathao.com/aladdin/api/v1/issue-token", {
    method: "POST",
    signal: AbortSignal.timeout(12_000),
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      client_id: pathao_client_id,
      client_secret: pathao_client_secret,
      username: pathao_username,
      password: pathao_password,
      grant_type: "password",
    }),
  });

  const tokenResult = await tokenResponse.json<{access_token?:string;message?:string}>();

  if (!tokenResponse.ok || !tokenResult.access_token) {
    throw new HttpError(422, "Pathao authentication failed. Check the courier settings.");
  }

  const accessToken = tokenResult.access_token;

  // Create order
  const orderResponse = await fetch("https://api-hermes.pathao.com/aladdin/api/v1/orders", {
    method: "POST",
    signal: AbortSignal.timeout(12_000),
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({
      store_id: Number(pathao_store_id),
      merchant_order_id: data.orderId.slice(0, 8).toUpperCase(),
      recipient_name: data.recipientName,
      recipient_phone: data.recipientPhone,
      recipient_address: data.recipientAddress,
      recipient_city: data.cityId,
      recipient_zone: data.zoneId,
      delivery_type: 48,
      item_type: 2,
      special_instruction: data.note || "",
      item_quantity: 1,
      item_weight: 0.5,
      amount_to_collect: data.codAmount,
      item_description: "Product delivery",
    }),
  });

  const orderResult = await orderResponse.json<{data?:{consignment_id:string};message?:string;errors?:unknown}>();

  if (!orderResponse.ok) {
    if ([400, 401, 403, 422].includes(orderResponse.status)) throw new HttpError(422, "Pathao rejected the booking. Check the zone and order details.");
    throw new HttpError(502, "Pathao did not confirm the booking");
  }

  return {
    consignmentId: String(orderResult.data?.consignment_id || ""),
    trackingCode: orderResult.data?.consignment_id || "",
  };
}
