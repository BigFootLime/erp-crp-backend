import type { Request, RequestHandler } from "express";
import { HttpError } from "../../../utils/httpError";
import { runWithAccountModuleAccessScope } from "../../access-control/context/account-module-access.context";
import { resolveAccessProfile } from "../../access-control/services/access-control.service";
import { avoirIdParamsSchema } from "../../facturation/validators/avoirs.validators";
import { roleHasStockCapability } from "../../stock/domain/stock-rbac";
import type { AuditContext } from "../../stock/repository/stock.repository";
import { roleHasLivraisonCapability } from "../domain/livraisons-rbac";
import { customerReturnBody, customerReturnKey, customerReturnParams } from "../domain/customer-returns";
import { readCustomerReturns, creditDeliveryLinks } from "../repository/customer-return-read.repository";
import { receiveCustomerReturn } from "../repository/customer-return.repository";

function audit(req: Request): AuditContext {
  if (!req.user) throw new HttpError(401, "UNAUTHORIZED", "Authentification requise.");
  return { user_id: req.user.id, ip: req.ip ?? null, user_agent: req.get("user-agent") ?? null,
    device_type: null, os: null, browser: null, path: req.originalUrl,
    page_key: req.get("x-page-key") ?? null, client_session_id: req.get("x-client-session-id") ?? req.get("x-session-id") ?? null };
}

// An access grant for Avoirs must never become a delivery grant, nor a delivery grant a stock grant.
export async function customerReturnRights(req: Request) {
  if (!req.user) throw new HttpError(401, "UNAUTHORIZED", "Authentification requise.");
  const profile = await resolveAccessProfile(req.user.id);
  const company = req.businessCompanyAccess?.context;
  const enabled = (moduleKey: string) => !company || company.module_keys.includes(moduleKey);
  if (!enabled("livraisons")) return { delivery: false, receive: false };
  if (profile) {
    const allowed = (key: string) => enabled(key) &&
      (profile.is_superadmin || profile.modules.some(m => m.module_key === key && m.allowed));
    return { delivery: allowed("livraisons"), receive: allowed("livraisons") && allowed("stock") };
  }
  let delivery = false, receive = false;
  const role = req.user.role;
  runWithAccountModuleAccessScope(() => {
    delivery = roleHasLivraisonCapability(role, "read");
    receive = delivery && enabled("stock") && roleHasLivraisonCapability(role, "allocate") &&
      roleHasStockCapability(role, "movement_create") && roleHasStockCapability(role, "movement_post");
  });
  return { delivery, receive };
}

export const getCustomerReturns: RequestHandler = async (req, res, next) => {
  try {
    const { id } = customerReturnParams.parse(req.params);
    const rights = await customerReturnRights(req);
    if (!rights.delivery) throw new HttpError(403, "CUSTOMER_RETURN_FORBIDDEN", "Lecture des bons de livraison requise.");
    res.setHeader("Cache-Control", "private, no-store");
    res.json(await readCustomerReturns(id, rights.receive));
  } catch (error) { next(error); }
};

export const postCustomerReturn: RequestHandler = async (req, res, next) => {
  try {
    const context = audit(req);
    if (!(await customerReturnRights(req)).receive)
      throw new HttpError(403, "CUSTOMER_RETURN_FORBIDDEN", "Droits de livraison et de mouvement de stock requis.");
    const { id } = customerReturnParams.parse(req.params);
    const key = customerReturnKey.parse(req.get("Idempotency-Key"));
    const result = await receiveCustomerReturn({ ...customerReturnBody.parse(req.body), delivery_id: id, key }, context);
    res.setHeader("Cache-Control", "private, no-store");
    res.status(result.replayed ? 200 : 201).json(result);
  } catch (error) { next(error); }
};

export const getCreditDeliveryLinks: RequestHandler = async (req, res, next) => {
  try {
    const { id } = avoirIdParamsSchema.parse(req.params);
    const { delivery } = await customerReturnRights(req);
    res.setHeader("Cache-Control", "private, no-store");
    res.json({ items: delivery ? await creditDeliveryLinks(id) : [] });
  } catch (error) { next(error); }
};
