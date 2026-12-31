const descriptions: Readonly<Record<string, string>> = {
  DECLARE: "Déclaré", A_PLANIFIER: "À planifier", PLANIFIE: "Planifié", EN_COURS: "En cours",
  EN_ATTENTE: "En attente", SUSPENDU: "Suspendu", TERMINE: "Terminé", CLOTURE: "Clôturé", ANNULE: "Annulé",
  LIBERE: "Libéré", QUARANTAINE: "En quarantaine", BLOQUE: "Bloqué", RELEASED: "Libéré", SCRAPPED: "Rebuté",
  IN: "Entrée", OUT: "Sortie", SCRAP: "Rebut", TRANSFER: "Transfert", ADJUST: "Ajustement",
  SUBCONTRACT_QUARANTINE: "Mise en quarantaine", SUBCONTRACT_CUSTOMER_CONCESSION: "Sortie sous dérogation",
  NC_SCRAP: "Mise au rebut", NC_RETURN_SUPPLIER: "Retour fournisseur", OF_RECEIPT: "Entrée de production",
  RECEIPT_LANE_ROUTING: "Rangement", PRELEVEMENT_COMPOSANT: "Prélèvement de composant",
  PRELEVEMENT_CONSOMMABLE: "Prélèvement de consommable", POSTED: "Comptabilisé", VOIDED: "Annulé",
  DRAFT: "Brouillon", OPEN: "Ouverte", ANALYSIS: "Analyse", DISPOSITION: "Décision",
  ACTION_PLAN: "Plan d’action", VERIFICATION: "Vérification", CLOSED: "Clôturée", CANCELLED: "Annulée",
  MINOR: "Mineure", MAJOR: "Majeure", CRITICAL: "Critique", RETURN_SUPPLIER: "Retour fournisseur",
  USE_AS_IS: "Acceptation sous dérogation", SUBMITTED: "Soumise", APPROVED: "Approuvée", REJECTED: "Refusée",
  CONSUMED: "Consommée", EXPIRED: "Expirée", GENERATED: "Générée", REVOKED: "Révoquée", CONCESSION: "Accord client",
  DEVIATION_PERMIT: "Dérogation préalable", SPECIAL_ACCEPTANCE: "Acceptation spéciale",
  CONFORME: "Conforme", NON_CONFORME: "Non conforme", RECEPTION: "Réception", FINAL: "Final",
  FULL: "Libération totale", PARTIAL: "Libération partielle", HOLD: "Maintien en quarantaine",
  REJECT: "Refus", SHIPPED: "Expédié", DELIVERED: "Livré", READY: "Prêt",
}

export function evidenceLabel(code: string | null | undefined): string {
  return code && Object.prototype.hasOwnProperty.call(descriptions, code) ? descriptions[code] : (code || "-").replace(/_/g, " ")
}

export function movementLabel(type: string, reason: string | null | undefined) {
  return evidenceLabel(reason && Object.prototype.hasOwnProperty.call(descriptions, reason) ? reason : type)
}
