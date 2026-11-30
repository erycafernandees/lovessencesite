import Stripe from "npm:stripe@23.2.0";
import { ApiError, cleanText, handleError, json, readJson, requireAdmin, serviceClient } from "../_shared/core.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const managed = { managed_by: "love-crm" };
function integer(value: unknown, minimum: number, maximum: number, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum || value > maximum)
    throw new ApiError(422, "invalid_value", `${label}: indica um valor válido.`);
  return value;
}
function missing(error: unknown): boolean { return (error as { code?: string })?.code === "resource_missing"; }

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return json(req, {}, 204);
  if (req.method !== "POST") return json(req, { error: "method_not_allowed" }, 405);
  try {
    const admin = await requireAdmin(req);
    const body = await readJson<Record<string, unknown>>(req);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new ApiError(422, "invalid_body", "Pedido inválido.");
    const action = String(body.action || "list");
    if (!["list", "create", "set-active", "delete"].includes(action)) throw new ApiError(404, "unknown_action", "Operação desconhecida.");
    if (action !== "list" && admin.role === "viewer") throw new ApiError(403, "forbidden", "O teu perfil permite apenas consultar os códigos.");
    const client = serviceClient();
    const key = Deno.env.get("STRIPE_SECRET_KEY");
    if (!key) throw new ApiError(503, "provider_unavailable", "A ligação aos pagamentos não está disponível.");
    const stripe = new Stripe(key, { httpClient: Stripe.createFetchHttpClient() });
    async function audit(actionName: string, id: string, before: unknown, after: unknown) {
      const { error } = await client.from("audit_log").insert({ actor_user_id: admin.userId, action: actionName,
        entity_type: "promotion_rule", entity_id: id, before_data: before, after_data: after });
      if (error) console.error("Promotion audit failed", error);
    }

    if (action === "list") {
      const { data, error } = await client.from("promotion_rules").select("*").contains("conditions", managed).order("created_at", { ascending: false });
      if (error) throw error;
      const rows = [];
      // Read current usage and eligibility from the same provider used by checkout.
      for (const row of data || []) {
        try {
          const promo = await stripe.promotionCodes.retrieve(row.stripe_promotion_code_id);
          rows.push({ ...row, active: promo.active, times_redeemed: promo.times_redeemed,
            max_redemptions: promo.max_redemptions, livemode: promo.livemode });
        } catch (error) {
          if (!missing(error)) throw error;
          rows.push({ ...row, active: false, unavailable: true, times_redeemed: null });
        }
      }
      return json(req, { data: rows, canManage: admin.role !== "viewer" });
    }

    if (action === "create") {
      const id = cleanText(body.requestId, 36, true)!;
      if (!UUID.test(id)) throw new ApiError(422, "invalid_id", "Atualiza a página e tenta novamente.");
      const code = cleanText(body.code, 40, true)!.toUpperCase();
      if (!/^[A-Z0-9-]{3,40}$/.test(code)) throw new ApiError(422, "invalid_code", "O código deve ter 3 a 40 letras, números ou hífen.");
      const name = cleanText(body.name, 100) || code;
      if (body.kind !== "percentage" && body.kind !== "fixed") throw new ApiError(422, "invalid_kind", "Seleciona o tipo de desconto.");
      const amount = integer(body.amount, 1, body.kind === "percentage" ? 100 : 10000000, "Desconto");
      const minimumAmount = body.minimumAmount == null ? 0 : integer(body.minimumAmount, 0, 10000000, "Compra mínima");
      const maxRedemptions = body.maxRedemptions == null ? null : integer(body.maxRedemptions, 1, 1000000, "Limite de utilizações");
      if (typeof body.active !== "boolean") throw new ApiError(422, "invalid_status", "Estado inválido.");
      let expiresAt: number | null = null;
      if (body.endsAt != null && body.endsAt !== "") {
        expiresAt = typeof body.endsAt === "string" ? Math.floor(Date.parse(body.endsAt) / 1000) : NaN;
        if (!Number.isSafeInteger(expiresAt) || expiresAt! <= Date.now() / 1000)
          throw new ApiError(422, "invalid_expiry", "A validade deve ser uma data futura.");
      }
      const { data: existing, error: lookupError } = await client.from("promotion_rules").select("id").eq("id", id).maybeSingle();
      if (lookupError) throw lookupError;
      if (existing) return json(req, { saved: true, id });
      const { data: duplicate, error: duplicateError } = await client.from("promotion_rules").select("id").ilike("code", code).maybeSingle();
      if (duplicateError) throw duplicateError;
      if (duplicate) throw new ApiError(409, "duplicate_code", "Já existe um código com este nome.");
      const coupon = await stripe.coupons.create({ id: `le_${id.replaceAll("-", "")}`, name, duration: "once",
        ...(body.kind === "percentage" ? { percent_off: amount } : { amount_off: amount, currency: "eur" }),
        metadata: { ...managed, rule_id: id } }, { idempotencyKey: `le-coupon-${id}` });
      const promo = await stripe.promotionCodes.create({ code, active: body.active,
          promotion: { type: "coupon", coupon: coupon.id }, metadata: { ...managed, rule_id: id },
          ...(expiresAt ? { expires_at: expiresAt } : {}), ...(maxRedemptions ? { max_redemptions: maxRedemptions } : {}),
          ...(minimumAmount ? { restrictions: { minimum_amount: minimumAmount, minimum_amount_currency: "eur" } } : {})
        }, { idempotencyKey: `le-promo-${id}` });
      const row = { id, code, name, kind: body.kind, amount, active: promo.active,
        ends_at: expiresAt ? new Date(expiresAt * 1000).toISOString() : null,
        stripe_promotion_code_id: promo.id,
        conditions: { ...managed, stripe_coupon_id: coupon.id, minimum_amount: minimumAmount, max_redemptions: maxRedemptions } };
      const { error } = await client.from("promotion_rules").upsert(row, { onConflict: "id", ignoreDuplicates: true });
      if (error) {
        // A provider code must not stay enabled if it cannot be managed in the CRM.
        await stripe.promotionCodes.update(promo.id, { active: false });
        throw new ApiError(503, "save_failed", "Não foi possível guardar o código. Foi desativado por segurança; tenta novamente.");
      }
      await audit("create-promotion", id, null, row);
      return json(req, { saved: true, id });
    }

    const id = cleanText(body.id, 36, true)!;
    if (!UUID.test(id)) throw new ApiError(422, "invalid_id", "Código inválido.");
    const { data: row, error } = await client.from("promotion_rules").select("*").eq("id", id).contains("conditions", managed).maybeSingle();
    if (error) throw error;
    if (!row) throw new ApiError(404, "not_found", "O código já não existe. Atualiza a lista.");
    if (action === "set-active") {
      if (typeof body.active !== "boolean") throw new ApiError(422, "invalid_status", "Estado inválido.");
      const promo = await stripe.promotionCodes.update(row.stripe_promotion_code_id, { active: body.active });
      const { error } = await client.from("promotion_rules").update({ active: promo.active }).eq("id", id);
      if (error) throw error;
      await audit("set-promotion-active", id, { active: row.active }, { active: promo.active });
      return json(req, { saved: true, active: promo.active });
    }
    // Disable redemption before removing the CRM entry. Existing orders stay intact.
    try { await stripe.promotionCodes.update(row.stripe_promotion_code_id, { active: false }); }
    catch (error) { if (!missing(error)) throw error; }
    if (row.conditions?.stripe_coupon_id) {
      try { await stripe.coupons.del(row.conditions.stripe_coupon_id); }
      catch (error) { if (!missing(error)) throw error; }
    }
    const { error: deleteError } = await client.from("promotion_rules").delete().eq("id", id);
    if (deleteError) throw deleteError;
    await audit("delete-promotion", id, row, null);
    return json(req, { deleted: true });
  } catch (error) {
    if ((error as { type?: string })?.type?.startsWith("Stripe")) {
      const code = (error as { code?: string }).code;
      const message = code === "resource_already_exists" || code === "promotion_code_already_exists"
        ? "Já existe um código com este nome. Escolhe outro."
        : "Não foi possível alterar o código. Confirma se ainda é válido e se não atingiu o limite de utilizações.";
      return json(req, { error: "promotion_provider_error", message }, 422);
    }
    return handleError(req, error);
  }
});
