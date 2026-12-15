import {describe,expect,it} from "vitest";
import {createCommandeBodySchema} from "./commande-client.validators";

const customer={client_id:"001",code_client:"PO-75",date_commande:"2026-12-15",
  lignes:[{code_piece:"F12",designation:"Article",quantite:10,prix_unitaire_ht:12.35,delai_client:"2027-01-14"}]};
const port={shipping_fee_ht:8.5,shipping_fee_tax_rate_percent:20};
describe("Frais de port de commande",()=>{
  it("preserves omission, paired removal and explicit zero VAT",()=>{
    expect(createCommandeBodySchema.parse(customer).shipping_fee_ht).toBeUndefined();
    expect(createCommandeBodySchema.parse({...customer,shipping_fee_ht:null,shipping_fee_tax_rate_percent:null}).shipping_fee_ht).toBeNull();
    expect(createCommandeBodySchema.parse({...customer,...port,shipping_fee_tax_rate_percent:0}).shipping_fee_tax_rate_percent).toBe(0);
  });
  it("allows draft and conversion without changing the quote line reconciliation",()=>{
    const draft={...customer,...port,devis_id:5,creation_flow_version:2,save_intent:"DRAFT"};
    expect(createCommandeBodySchema.parse(draft).shipping_fee_ht).toBe(8.5);
    const line={...customer.lignes[0],source_devis_ligne_id:15,reconciliation:{status:"RESOLVED",
      decisions:{designation:"QUOTE",unite:"QUOTE",quantite:"ORDER",prix_unitaire_ht:"QUOTE",delai_client:"ORDER"}}};
    const converted={...draft,save_intent:"VALIDATE",lignes:[line]};
    expect(createCommandeBodySchema.parse(converted).lignes).toHaveLength(1);
    expect(createCommandeBodySchema.safeParse({...converted,lignes:[{...line,source_devis_ligne_id:null}]}).success).toBe(false);
  });
  it.each([{shipping_fee_ht:8.5},{shipping_fee_tax_rate_percent:20},{shipping_fee_ht:null},
    {...port,shipping_fee_ht:0},{...port,shipping_fee_ht:-1},{...port,shipping_fee_ht:0.005},
    {...port,shipping_fee_tax_rate_percent:-1},{...port,shipping_fee_tax_rate_percent:20.00001},
    {...port,shipping_fee_tax_rate_percent:101},{...port,order_type:"CADRE"},
    {...port,order_type:"INTERNE"},{...port,fulfilment_mode:"SUPPLIER_DROPSHIP"}])(
      "rejects invalid pair or scope %j",value=>expect(createCommandeBodySchema.safeParse({...customer,...value}).success).toBe(false));
});
