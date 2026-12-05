import { createRemoteJWKSet, jwtVerify } from "npm:jose@6.1.0";
import { ApiError, handleError, json, queueEmail, serviceClient, stripeClient } from "../_shared/core.ts";

const REPOSITORY = "erycafernandees/lovessencesite";
const WORKFLOW_REF = REPOSITORY + "/.github/workflows/commerce-audit.yml@refs/heads/main";
const JWKS = createRemoteJWKSet(new URL("https://token.actions.githubusercontent.com/.well-known/jwks"));

async function authorizeGithub(req: Request): Promise<void> {
  const authorization = req.headers.get("authorization") || "";
  if (!authorization.startsWith("Bearer ")) throw new ApiError(401, "unauthorized", "Não autorizado.");
  try {
    const { payload } = await jwtVerify(authorization.slice(7), JWKS, {
      issuer: "https://token.actions.githubusercontent.com",
      audience: "love-essences-commerce-audit",
      algorithms: ["RS256"],
    });
    if (payload.repository !== REPOSITORY ||
        String(payload.repository_id || "") !== "1210285972" ||
        payload.ref !== "refs/heads/main" ||
        payload.workflow_ref !== WORKFLOW_REF ||
        !["schedule", "workflow_dispatch", "push"].includes(String(payload.event_name || ""))) {
      throw new Error("Untrusted GitHub Actions identity");
    }
  } catch (_) {
    throw new ApiError(401, "unauthorized", "Não autorizado.");
  }
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return json(req, { error: "method_not_allowed" }, 405);
  try {
    await authorizeGithub(req);
    const db = serviceClient();
    const now = Date.now();
    const since = new Date(now - 7 * 86400000).toISOString();
    const oldEnough = new Date(now - 15 * 60000).toISOString();

    const orderFields = "id,order_number,is_test,payment_status,payment_provider,total_amount,currency,stripe_checkout_session_id,created_at";
    const [ordersRes, webhookRes, outboxRes] = await Promise.all([
      db.from("orders").select(orderFields).gte("created_at", since).order("created_at", { ascending: false }).limit(1000),
      db.from("webhook_events").select("event_type,processed_at,error,created_at")
        .eq("provider", "stripe").gte("created_at", since).limit(1000),
      db.from("notification_outbox").select("template,payload,sent_at,last_error,created_at")
        .gte("created_at", since).limit(1000),
    ]);
    for (const response of [ordersRes, webhookRes, outboxRes]) {
      if (response.error) throw response.error;
    }
    const orders = ordersRes.data || [];
    const byId = new Map(orders.map((order) => [order.id, order]));
    const byNumber = new Map(orders.map((order) => [order.order_number, order]));
    type Order = (typeof orders)[number];
    const issues = new Set<string>();

    // Only reconcile live Checkout sessions. Expand the intent to tell a
    // valid Multibanco reference from a genuinely expired payment.
    const stripe = stripeClient();
    const params = {
      limit: 100,
      created: { gte: Math.floor((now - 7 * 86400000) / 1000) },
      expand: ["data.payment_intent"],
    };
    let page = await stripe.checkout.sessions.list(params);
    const sessions = [...page.data];
    for (let n = 1; page.has_more && page.data.length && n < 10; n++) {
      page = await stripe.checkout.sessions.list({ ...params, starting_after: page.data.at(-1)!.id });
      sessions.push(...page.data);
    }
    let complete = !page.has_more && orders.length < 1000;
    if (!complete) issues.add("stripe_list_incomplete");
    type Session = (typeof sessions)[number];

    const bySession = new Map(sessions.filter(s => s.mode === "payment" && s.livemode).map(s => [s.id, s]));
    const paidSessions = [...bySession.values()].filter(session => session.status === "complete" &&
      ["paid", "no_payment_required"].includes(session.payment_status));
    const validUuid = (id: string | undefined) => !!id && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id);
    const olderOrderIds = [...new Set(paidSessions.map(session => session.metadata?.order_id)
      .filter((id): id is string => !!id && validUuid(id) && !byId.has(id)))];
    for (let i = 0; i < olderOrderIds.length; i += 50) {
      const older = await db.from("orders").select(orderFields).in("id", olderOrderIds.slice(i, i + 50));
      if (older.error) throw older.error;
      for (const order of older.data || []) byId.set(order.id, order);
    }

    const paidOrders = orders.filter(order => order.payment_provider === "stripe" && !order.is_test &&
      !order.stripe_checkout_session_id?.startsWith("cs_test_") && order.payment_status === "paid");
    const hasPayment = new Set<string>();
    for (let i = 0; i < paidOrders.length; i += 50) {
      const payments = await db.from("payments").select("order_id").eq("provider","stripe").eq("status","paid")
        .in("order_id",paidOrders.slice(i, i + 50).map(order => order.id)).limit(1000);
      if (payments.error) throw payments.error;
      for (const payment of payments.data || []) hasPayment.add(payment.order_id);
      if ((payments.data || []).length === 1000) { complete = false; issues.add("stripe_list_incomplete"); }
    }

    const descriptions: Record<string, [string,string]> = {
      stripe_order_missing: ["Pagamento sem encomenda no CRM", "A Stripe confirmou o pagamento, mas não foi encontrada a encomenda correspondente no CRM."],
      paid_session_not_registered: ["Pagamento por registar no CRM", "A Stripe confirmou o pagamento, mas o CRM não o marca como pago nem reembolsado."],
      paid_session_id_mismatch: ["Sessão Stripe diferente no CRM", "A sessão em que o pagamento foi confirmado não é a sessão associada à encomenda no CRM."],
      paid_amount_mismatch: ["Valor diferente na Stripe e no CRM", "O valor ou a moeda da sessão paga na Stripe não corresponde ao total da encomenda no CRM."],
      paid_order_missing_payment_record: ["Encomenda paga sem registo de pagamento", "O CRM marca a encomenda como paga, mas não tem um registo de pagamento Stripe confirmado para ela."],
      crm_paid_stripe_unpaid: ["CRM indica pago, Stripe não confirma", "O CRM indica que a encomenda está paga, mas a sessão associada ainda não tem um pagamento confirmado na Stripe."],
      expired_processing_payment: ["Pagamento expirado ainda em processamento", "A sessão Stripe ou a referência Multibanco expirou sem pagamento confirmado, mas o CRM ainda mostra «em processamento»."],
    };
    const findings = new Map<string, Record<string, unknown>>();
    async function record(code: string, order: Order | undefined, session: Session | undefined, sourceAt: string, perSession = false) {
      issues.add(code);
      const identity = (perSession ? session?.id : order?.id) || session?.id;
      if (!identity) return;
      const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(identity)))].map(x => x.toString(16).padStart(2, "0")).join("");
      const key = code + ":" + hash;
      findings.set(key, {
        event_key: key, order_id: order?.id || null, reference: order?.order_number || session?.metadata?.order_number || null,
        customer_name: order ? null : session?.customer_details?.name || null,
        total_amount: order?.total_amount ?? null, stripe_amount: session?.amount_total ?? null,
        currency: order?.currency || null, stripe_currency: session?.currency || null,
        title: descriptions[code][0], diagnosis: descriptions[code][1], source_at: sourceAt,
      });
    }
    const settled = ["paid", "partially_refunded", "refunded"];
    for (const session of paidSessions) {
      const orderId = session.metadata?.order_id;
      if (!orderId || session.created * 1000 >= now - 15 * 60000) continue;
      const sourceAt = new Date(session.created * 1000).toISOString();
      const order = byId.get(orderId);
      if (order?.is_test) continue;
      if (!order) {
        await record("stripe_order_missing", undefined, session, sourceAt, true);
        continue;
      }
      if (!settled.includes(order.payment_status)) await record("paid_session_not_registered", order, session, sourceAt, true);
      if (order.stripe_checkout_session_id !== session.id) await record("paid_session_id_mismatch", order, session, sourceAt, true);
      if ((session.amount_total != null && order.total_amount !== session.amount_total) ||
          (session.currency && order.currency && session.currency.toLowerCase() !== order.currency.toLowerCase())) {
        await record("paid_amount_mismatch", order, session, sourceAt, true);
      }
    }

    for (const order of orders) {
      if (order.payment_provider !== "stripe" || order.is_test || order.created_at >= oldEnough ||
          order.stripe_checkout_session_id?.startsWith("cs_test_")) continue;
      const session = bySession.get(order.stripe_checkout_session_id || "");
      if (order.payment_status === "paid" && !hasPayment.has(order.id) && complete) {
        await record("paid_order_missing_payment_record", order, session, order.created_at);
      }
      if (!session || session.created * 1000 >= now - 15 * 60000 || session.payment_status !== "unpaid") continue;
      const sourceAt = new Date(Math.min(session.created * 1000, Date.parse(order.created_at))).toISOString();
      if (order.payment_status === "paid") await record("crm_paid_stripe_unpaid", order, session, sourceAt, true);
      if (order.payment_status === "processing") {
        const intent = session.payment_intent;
        const expires = typeof intent === "object" ? intent?.next_action?.multibanco_display_details?.expires_at : undefined;
        if (session.status === "expired" || (typeof expires === "number" && expires * 1000 <= now)) {
          await record("expired_processing_payment", order, session, sourceAt, true);
        }
      }
    }

    const recorded = await db.rpc("crm_record_stripe_findings", {
      p_findings: [...findings.values()], p_scan_start: since, p_scan_end: new Date(now).toISOString(), p_complete: complete,
    });
    if (recorded.error) throw recorded.error;

    for (const event of webhookRes.data || []) {
      if (event.created_at < oldEnough && (event.error || !event.processed_at)) {
        issues.add("webhook_unprocessed_or_failed");
      }
    }

    for (const message of outboxRes.data || []) {
      if (!["order_paid", "admin_order_paid", "project_received", "admin_project_received"].includes(message.template)) continue;
      if (message.created_at >= oldEnough || message.sent_at) continue;
      const order = byNumber.get(String(message.payload?.orderNumber || ""));
      if (order?.is_test) continue;
      if (message.last_error || order || message.template.includes("project")) {
        issues.add("transactional_email_unsent");
      }
    }

    if (issues.size) {
      // One admin email per 24 hours, and no personal or payment details in the message.
      const previous = await db.from("notification_outbox")
        .select("id", { head: true, count: "exact" }).eq("template", "commerce_audit_alert")
        .gte("created_at", new Date(now - 86400000).toISOString());
      if (previous.error) throw previous.error;
      if (!previous.count) {
        const recipient = Deno.env.get("ADMIN_NOTIFICATION_EMAIL");
        if (recipient) await queueEmail("commerce_audit_alert", recipient, { issueTypes: [...issues].sort() });
      }
      return json(req, { healthy: false, areas: issues.size }, 503);
    }
    return json(req, { healthy: true });
  } catch (error) { return handleError(req, error); }
});
