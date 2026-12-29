import type { AddAchatBodyDTO } from "../validators/pieces-techniques.validators";
import { catalogueNetHt } from "../../commande-fournisseur/domain/catalogue-line-pricing";

export function roundTo(value: number, decimals: number): number {
  if (!Number.isFinite(value)) return 0;
  const factor = Math.pow(10, decimals);
  return Math.round(value * factor) / factor;
}

export function computeAchat(a: AddAchatBodyDTO) {
  const quantite = typeof a.quantite === "number" ? a.quantite : 1;
  const prix = typeof a.prix === "number" ? a.prix : 0;
  const tva = typeof a.tva_achat === "number" ? a.tva_achat : 20;

  const totalHt = a.forfait_ht != null || a.minimum_facturation_ht != null
    ? catalogueNetHt(quantite, a.prix ?? a.pu_achat ?? 0, a.forfait_ht ?? 0, a.minimum_facturation_ht ?? 0)
    : roundTo(quantite * prix, 2);
  const totalTtc = roundTo(totalHt * (1 + tva / 100), 2);
  return { total_achat_ht: totalHt, total_achat_ttc: totalTtc };
}
