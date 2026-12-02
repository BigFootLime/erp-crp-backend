// src/module/client/types/client.types.ts
export type AddressInput = {
  name: string; street: string; house_number?: string | null;
  postal_code: string; city: string; country: string;
};

export type BankInline = { bank_name: string; iban: string; bic: string };

export type PrimaryContactInput = {
  first_name: string; last_name: string; email: string;
  phone_personal?: string | null; role?: string | null; civility?: string | null;
};

export type ClientCreateInput = {
  company_name: string;
  customer_type?: "PROFESSIONAL" | "INDIVIDUAL";
  individual_first_name?: string;
  individual_last_name?: string;
  email?: string; phone?: string; website_url?: string;
  siret?: string; siren?: string; vat_number?: string; naf_code?: string;
  electronic_address?: { scheme: string; value: string } | null;
  status: "prospect" | "client" | "inactif";
  blocked: boolean; reason?: string; creation_date: string;
  payment_mode_ids: string[];
  bank: BankInline;
  observations?: string;
  planning_dependency_current_pct?: number | null;
  planning_dependency_target_pct?: number | null;
  provided_documents_id?: string;
  bill_address: AddressInput;
  delivery_address: AddressInput;
  primary_contact?: PrimaryContactInput;
};
