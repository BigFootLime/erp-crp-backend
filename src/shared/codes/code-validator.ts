export const CODE_FORMATS = {
  client: {
    regex: /^CLI-\d{3}$/,
    example: "CLI-001",
    hintText: "Format attendu: CLI-001",
  },
  devis: {
    regex: /^(DEV-\d{4}-\d{4}(?:-V\d+)?|DV-\d+)$/,
    example: "DEV-2026-0001",
    hintText: "Format attendu: DEV-2026-0001",
  },
  commande: {
    regex: /^(CMD-\d{4}-\d{4}|CC-\d+)$/,
    example: "CMD-2026-0001",
    hintText: "Format attendu: CMD-2026-0001",
  },
  affaire: {
    regex: /^(AFF-\d{4}-\d{4}|AFF-LIV-\d{2}-\d{5,}|AFF-LIV-CLI-\d{3}-\d{4}-\d{4}|AFF-\d+)$/,
    example: "AFF-LIV-26-24000",
    hintText: "Formats acceptés : AFF-LIV-26-24000 ou référence historique.",
  },
  pieceTechnique: {
    regex: /^(?:[A-Z0-9]+(?:-[A-Z0-9]+){2,}|P-\d{3,})$/,
    example: "001-170-25464-001-C",
    hintText: "Format attendu: 001-170-25464-001-C",
  },
  of: {
    regex: /^(OF-\d{4}-\d{6}|OF-\d{4}-\d{5}|OF-\d+)$/,
    example: "OF-2026-000001",
    hintText: "Format attendu: OF-2026-000001",
  },
  bonLivraison: {
    regex: /^(BL-\d{8}|BL-\d{2}-\d{5,})$/,
    example: "BL-26-000001",
    hintText: "Exemple de bon de livraison BL-26-000001. Les anciens numéros restent valides.",
  },
  reception: {
    regex: /^RF-(?:\d{8}|\d{2}-\d{6,19})$/,
    example: "RF-26-000001",
    hintText: "Exemple de réception RF-26-000001. Les anciens numéros restent valides.",
  },
  fournisseur: {
    regex: /^FOU-\d{3}$/,
    example: "FOU-001",
    hintText: "Format attendu: FOU-001",
  },
  commandeFournisseur: {
    regex: /^BCF-\d{4}-\d{4}$/,
    example: "BCF-2026-0001",
    hintText: "Format attendu: BCF-2026-0001",
  },
  article: {
    regex: /^(ART-[A-Z0-9]+-\d{6}|ART-FAB-[A-Z0-9]+(?:-[A-Z0-9]+){2,}(?:-V(?:[2-9]|[1-9]\d+))?|ART-\d{4})$/,
    example: "ART-FAB-001-170-25464-001-A",
    hintText: "Formats attendus : ART-USI-000042 ou ART-FAB-001-170-25464-001-A[-Vn]",
  },
  // #210 — Finition de surface : code alloué par le serveur, puis immuable.
  surfaceFinish: {
    regex: /^FIN-\d{6}$/,
    example: "FIN-000042",
    hintText: "Format attendu: FIN-000042",
  },
  nonConformity: {
    regex: /^NC-\d{4}-\d{5}$/,
    example: "NC-2026-00001",
    hintText: "Format attendu: NC-2026-00001",
  },
  capa: {
    regex: /^(CAPA|CAP)-\d{4}-\d{5,6}$/,
    example: "CAPA-2026-000001",
    hintText: "Format cible: CAPA-2026-000001 (CAP historique accepté)",
  },
  // #228 — plans de contrôle versionnés et dérogations/concessions qualité.
  controlPlan: {
    regex: /^PC-\d{4}-\d{6}$/,
    example: "PC-2026-000001",
    hintText: "Format attendu: PC-2026-000001",
  },
  derogation: {
    regex: /^DER-\d{4}-\d{6}$/,
    example: "DER-2026-000001",
    hintText: "Format attendu: DER-2026-000001",
  },
} as const;

export type CodeFormatKey = keyof typeof CODE_FORMATS;

export function isValidCode(format: CodeFormatKey, value: string): boolean {
  const v = value.trim();
  if (!v) return false;
  return CODE_FORMATS[format].regex.test(v);
}

export function codeFormatHintText(format: CodeFormatKey): string {
  return CODE_FORMATS[format].hintText;
}

export function codeFormatExample(format: CodeFormatKey): string {
  return CODE_FORMATS[format].example;
}
