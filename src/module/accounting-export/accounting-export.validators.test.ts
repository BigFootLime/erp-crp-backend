import { describe, expect, it } from "vitest";

import { configForNewMapping, createAccountingMappingSchema, createAccountingPreviewSchema } from "./accounting-export.validators";

describe("accounting export validators", () => {
  it("accepts a strict versioned generic mapping", () => {
    expect(createAccountingMappingSchema.safeParse({
      version_code: "CABINET-2026-V1",
      adapter_code: "GENERIC_DELIMITED_V1",
      effective_from: "2026-01-01",
      activate: true,
      config: {
        delimiter: ";", sales_journal: "VE", credit_journal: "AV",
        bank_journal_by_mode: {}, bank_account_by_mode: {}, default_bank_journal: "BQ",
        default_bank_account: "512000", sales_account_by_tax: { "20": "707000" },
        vat_output_account_by_tax: { "20": "445710" }, default_axes: {},
      },
    }).success).toBe(true);
  });

  it("rejects reversed periods, unsafe accounts and duplicate source types", () => {
    expect(createAccountingPreviewSchema.safeParse({ mapping_version_id: crypto.randomUUID(), period_from: "2026-08-31", period_to: "2026-08-01", source_types: ["INVOICE", "INVOICE"] }).success).toBe(false);
    const invalid = createAccountingMappingSchema.safeParse({ version_code: "V1", adapter_code: "GENERIC_DELIMITED_V1", effective_from: "2026-01-01", config: { delimiter: ";", sales_journal: "VE", credit_journal: "AV", bank_journal_by_mode: {}, bank_account_by_mode: {}, default_bank_journal: null, default_bank_account: null, sales_account_by_tax: { "20": "707 000" }, vat_output_account_by_tax: { "20": "445710" }, default_axes: {} } });
    expect(invalid.success).toBe(false);
  });
});

describe("Comptes par taux en création", () => {
  const valid = {
    version_code:"V1", adapter_code:"GENERIC_DELIMITED_V1", effective_from:"2026-01-01",
    config:{delimiter:";", sales_journal:"VE", credit_journal:"AV",sales_account_by_tax:{"20":"707000"},vat_output_account_by_tax:{"20":"445710"}},
  }
  it.each([
    {sales_account_by_tax:{"20":"707000","020.00":"707001"}},
    {vat_output_account_by_tax:{"5.5":"445710","5.5 ":"445711"}},
    {advance_account_by_tax:{"0":"707000","0.0000":"707001"}},
    {purchase_account_by_tax_category:{"S:5.5":"601000","S:5.5000":"601200"}},
    {self_assessed_vat_rate_by_tax_category:{"K:0":"20","K:0.00":"10"}},
  ])("rejects ambiguous rates before activation %#", override => {
    expect(createAccountingMappingSchema.safeParse({...valid,config:{...valid.config,...override}}).success).toBe(false)
  })
  it("keeps categories distinct and resolves equivalent supplier rates", () => {
    const input=createAccountingMappingSchema.parse({...valid,config:{...valid.config,
      purchase_account_by_tax_category:{"S:05.50":"601000","K:5.5":"601200"},
    }})
    expect(input.config.purchase_account_by_tax_category["S:05.50"]).toBe("601000")
    expect(configForNewMapping(input.config).purchase_account_by_tax_category).toEqual({"S:5.5":"601000","K:5.5":"601200"})
  })
  it("rejects impossible dates", () => {
    expect(createAccountingMappingSchema.safeParse({...valid,effective_from:"2026-02-29"}).success).toBe(false)
    expect(createAccountingPreviewSchema.safeParse({mapping_version_id:crypto.randomUUID(),period_from:"2026-04-31",period_to:"2026-05-01",source_types:["INVOICE"]}).success).toBe(false)
  })
})
