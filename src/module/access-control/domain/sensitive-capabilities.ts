/** Nominative privileges complement module access. Job titles never grant them. */
export const SENSITIVE_CAPABILITIES = [
  "audit.read", "privacy.manage", "hr.sensitive.read", "hr.sensitive.write",
  "finance.validate", "finance.issue", "finance.credit_issue", "finance.payment_allocate",
  "finance.reporting_financial", "finance.reporting_client_detail", "finance.reporting_export",
  "finance.reminder_policy_manage", "finance.reminder_approve", "finance.reminder_send",
  "finance.reminder_retry", "finance.reminder_job_run", "finance.einvoice_submit",
  "finance.einvoice_reconcile", "finance.einvoice_admin", "finance.supplier_invoice_match",
  "finance.supplier_invoice_approve", "finance.supplier_invoice_dispute",
  "finance.ereporting_submit", "finance.accounting_export_execute",
  "finance.accounting_export_admin", "finance.settings_manage",
] as const;

export type SensitiveCapability = (typeof SENSITIVE_CAPABILITIES)[number];

export const capabilityLabels: Partial<Record<SensitiveCapability, string>> = {
  "audit.read": "Consulter le journal global", "privacy.manage": "Traiter les demandes RGPD",
  "hr.sensitive.read": "Consulter les données RH sensibles", "hr.sensitive.write": "Modifier les données RH sensibles",
  "finance.validate": "Valider les factures", "finance.issue": "Émettre les factures",
  "finance.credit_issue": "Émettre les avoirs", "finance.payment_allocate": "Affecter les règlements",
  "finance.reporting_financial": "Consulter les données financières", "finance.reporting_client_detail": "Consulter le détail financier client",
  "finance.reporting_export": "Exporter les données financières", "finance.settings_manage": "Configurer la facturation",
  "finance.einvoice_admin": "Configurer la facturation électronique", "finance.einvoice_submit": "Transmettre les factures électroniques",
  "finance.einvoice_reconcile": "Réconcilier les factures électroniques", "finance.accounting_export_execute": "Exporter vers la comptabilité",
  "finance.accounting_export_admin": "Configurer les exports comptables", "finance.reminder_send": "Envoyer les relances",
  "finance.reminder_approve": "Approuver les relances", "finance.reminder_retry": "Relancer un envoi",
  "finance.reminder_policy_manage": "Configurer les relances", "finance.reminder_job_run": "Exécuter les relances",
  "finance.supplier_invoice_match": "Rapprocher les factures fournisseurs", "finance.supplier_invoice_approve": "Approuver les factures fournisseurs",
  "finance.supplier_invoice_dispute": "Traiter un litige fournisseur", "finance.ereporting_submit": "Transmettre les données réglementaires",
};
const catalog = new Set<string>(SENSITIVE_CAPABILITIES);
export function isSensitiveCapability(value: unknown): value is SensitiveCapability {
  return typeof value === "string" && catalog.has(value);
}
export function financeSensitiveCapability(value: string): SensitiveCapability | null {
  const key = `finance.${value}`;
  return isSensitiveCapability(key) ? key : null;
}
export type AccountCapabilityState = {
  active: boolean;
  isSuperadmin: boolean;
  capabilities: readonly SensitiveCapability[];
};
export function accountHasSensitiveCapability(state: AccountCapabilityState, capability: SensitiveCapability): boolean {
  return state.active && (state.isSuperadmin || state.capabilities.includes(capability));
}
