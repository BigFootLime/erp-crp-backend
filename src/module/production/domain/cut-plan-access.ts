import type { Request } from 'express';
import { getAccessProfile } from '../../access-control/services/access-control.service';
import { roleHasStrictStockCapability } from '../../stock/domain/stock-rbac';
import { roleHasStrictCommandeFournisseurCapability } from '../../commande-fournisseur/domain/commande-fournisseur-rbac';
import { HttpError } from '../../../utils/httpError';

export async function cutPlanRights(req: Request) {
  if (!req.user) throw new HttpError(401, 'UNAUTHORIZED', 'Authentification requise.');
  const { id, role } = req.user;
  const profile = await getAccessProfile(id);
  const company = req.businessCompanyAccess?.context;
  function allows(moduleKey: string, roleAllowed: boolean) {
    if (company && !company.module_keys.includes(moduleKey)) return false;
    if (profile.is_superadmin) return true;
    const decision = profile.modules.find(entry => entry.module_key === moduleKey);
    return decision?.allowed === true && (decision.source === 'OVERRIDE' || roleAllowed);
  }
  return {
    canReserve: allows('stock', roleHasStrictStockCapability(role, 'reservation_manage')),
    canPurchase: allows('commandes-fournisseurs', roleHasStrictCommandeFournisseurCapability(role, 'create')),
  };
}
