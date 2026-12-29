import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { OF_QUOTE_EVIDENCE_SQL, applyOfQuoteEvidence } from "../module/margin-engine/repository/of-quoted-cost";
import type { MarginCalculationInput } from "../module/margin-engine/domain/margin-engine";

const url = process.env.CERP_MARGIN_RECIPE_DATABASE_URL;
const isolated = process.env.CERP_E2E_ISOLATED === "1" && url && new URL(url).hostname === "127.0.0.1";
describe.skipIf(!isolated)("Prix de revient · rapprochement à la ligne envoyée", () => {
  const pool = new Pool({ connectionString:url, max:1 });
  const sql = OF_QUOTE_EVIDENCE_SQL.replace(/public\./g,"pg_temp.");
  const input:MarginCalculationInput = {
    scope_ref:"56",scope_type:"OF",label:"OF-0056",basis:"QUOTED",as_of:"2026-12-28",
    costs:[],revenue:null,measurements:{}
  };
  const read = async (value:MarginCalculationInput=input) => applyOfQuoteEvidence(
    value, (await pool.query(sql,[value.scope_ref,value.as_of])).rows[0],
  );
  beforeAll(async () => {
    await pool.query("BEGIN");
    await pool.query(`
      CREATE TEMP TABLE ordres_fabrication(id bigint,numero text,statut text,client_id text,commande_id bigint,commande_ligne_id bigint,
        parent_of_id bigint,root_of_id bigint,piece_technique_id text,article_id text,quantite_lancee numeric);
      CREATE TEMP TABLE commande_client(id bigint,client_id text,devis_id bigint,source_devis_version_id bigint);
      CREATE TEMP TABLE commande_ligne(id bigint,commande_id bigint,source_devis_ligne_id bigint,reconciliation_status text,
        piece_technique_id text,article_id text,quantite numeric,unite text);
      CREATE TEMP TABLE devis(id bigint,numero text,client_id text,statut text,version_number integer);
      CREATE TEMP TABLE devis_ligne(id bigint,devis_id bigint,piece_technique_id text,article_id text,quantite numeric,unite text);
      CREATE TEMP TABLE quote_margin_source_snapshots(devis_id bigint,line_id bigint,scope_type text,scope_ref text,quote_version integer,
        capture_kind text,captured_at timestamptz,input_snapshot jsonb);
      INSERT INTO ordres_fabrication VALUES (56,'OF-0056','TERMINE','C001',91,101,NULL,56,'piece','art',10);
      INSERT INTO commande_client VALUES(91,'C001',78,78);
      INSERT INTO commande_ligne VALUES(101,91,92,'RESOLVED','piece','art',10,'u');
      INSERT INTO devis VALUES (78,'DEV-078','C001','ACCEPTE',2);
      INSERT INTO devis_ligne VALUES(92,78,'piece','art',10,'u');
      INSERT INTO quote_margin_source_snapshots VALUES(78,92,'DEVIS_LINE','92',2,'ISSUED','2026-12-20 07:30:00+00',
        '{"basis":"QUOTED","scope_type":"DEVIS_LINE","scope_ref":"92","label":"DEV-078","as_of":"2026-12-20",
          "measurements":{"quote_line_quantity":"10.000000"},"revenue":{"amount_ht":"133.10"},
          "costs":[{"key":"quote-line:92:phase:10","amount_ht":"60.10"}]}');
      ALTER TABLE commande_client ADD COLUMN creation_flow_version integer DEFAULT 1, ADD COLUMN remise_globale numeric DEFAULT 0,
        ADD COLUMN currency text DEFAULT 'EUR';
      ALTER TABLE commande_ligne ADD COLUMN sale_price_reference_source text DEFAULT 'QUOTE', ADD COLUMN sale_price_decision text DEFAULT 'KEEP',
        ADD COLUMN sale_price_reference_at_entry numeric DEFAULT 13.31, ADD COLUMN prix_unitaire_ht numeric DEFAULT 13.31,
        ADD COLUMN remise_ligne numeric DEFAULT 0, ADD COLUMN total_ht numeric DEFAULT 133.10;
      ALTER TABLE devis ADD COLUMN remise_globale numeric DEFAULT 0;
      ALTER TABLE devis_ligne ADD COLUMN prix_unitaire_ht numeric DEFAULT 13.31,
        ADD COLUMN remise_ligne numeric DEFAULT 0, ADD COLUMN total_ht numeric DEFAULT 133.10;
      SAVEPOINT original;`);
  });
  beforeEach(async()=>{ await pool.query("ROLLBACK TO original"); });
  afterAll(async()=>{ await pool.query("ROLLBACK"); await pool.end(); });
  it("réutilise une seule fois les coûts et le prix figés de la bonne version", async()=>{
    const of=await read();
    expect(of).toMatchObject({
      scope_type:"OF",scope_ref:"56",label:"OF-0056",basis:"QUOTED",as_of:"2026-12-28",
      revenue:{amount_ht:"133.10"},costs:[{key:"quote-line:92:phase:10",amount_ht:"60.10"}],
      measurements:{of_quote_source:"ISSUED",of_state:"TERMINE",quote_version:2,quote_line_id:"92",quote_number:"DEV-078"},
    });
    expect(of.costs).toHaveLength(1);
  });
  it("reconnaît la conversion directe sur un prix repris sans dérogation",async()=>{
    await pool.query("UPDATE commande_ligne SET reconciliation_status='LEGACY'");
    const result=await read();
    expect(result.measurements).toMatchObject({of_quote_source:"ISSUED",quote_id:"78",quote_line_id:"92"});
    expect(result.costs).toHaveLength(1);
  });
  it.each([
    "UPDATE commande_ligne SET sale_price_reference_source='MANUAL'",
    "UPDATE commande_ligne SET sale_price_decision='OVERRIDE'",
    "UPDATE commande_ligne SET sale_price_reference_at_entry=14",
    "UPDATE commande_ligne SET prix_unitaire_ht=14",
    "UPDATE commande_ligne SET total_ht=140",
    "UPDATE commande_ligne SET remise_ligne=10",
    "UPDATE commande_client SET remise_globale=10",
    "UPDATE commande_client SET currency='USD'",
    "UPDATE commande_client SET creation_flow_version=2",
    "UPDATE commande_client SET devis_id=NULL",
    "UPDATE commande_client SET source_devis_version_id=NULL",
    "UPDATE quote_margin_source_snapshots SET input_snapshot=jsonb_set(input_snapshot,'{revenue,amount_ht}','140')",
  ])("une ancienne ligne sans preuve du prix ne suffit pas · %s",async change=>{
    await pool.query("UPDATE commande_ligne SET reconciliation_status='LEGACY'");
    await pool.query(change);
    expect((await read()).costs).toHaveLength(0);
  });
  it.each([
    "UPDATE quote_margin_source_snapshots SET input_snapshot=input_snapshot||'{\"scope_ref\":\"93\"}'::jsonb",
    "UPDATE quote_margin_source_snapshots SET input_snapshot=input_snapshot||'{\"basis\":\"ACTUAL\"}'::jsonb",
    "UPDATE commande_client SET source_devis_version_id=77",
    "UPDATE devis SET client_id='AUTRE'",
    "UPDATE devis SET statut='REFUSE'",
    "UPDATE devis SET version_number=3",
    "UPDATE devis_ligne SET piece_technique_id='autre'",
    "UPDATE devis_ligne SET article_id='autre'",
    "UPDATE devis_ligne SET unite='m'",
    "UPDATE commande_ligne SET reconciliation_status='PENDING'",
    "UPDATE commande_ligne SET quantite=12",
    "UPDATE commande_ligne SET source_devis_ligne_id=NULL",
    "UPDATE ordres_fabrication SET parent_of_id=55,root_of_id=55",
    "UPDATE ordres_fabrication SET quantite_lancee=11",
    "UPDATE quote_margin_source_snapshots SET capture_kind='RECORDED_SENT'",
    "UPDATE quote_margin_source_snapshots SET captured_at='2026-12-29 10:00+00'",
    "UPDATE quote_margin_source_snapshots SET input_snapshot=jsonb_set(input_snapshot,'{measurements,quote_line_quantity}','9')",
    "UPDATE quote_margin_source_snapshots SET input_snapshot=jsonb_set(input_snapshot,'{measurements,quote_line_quantity}','null')",
    "INSERT INTO ordres_fabrication VALUES(57,'OF-0057','EN_COURS','C001',91,101,NULL,57,'piece','art',10)",
    "INSERT INTO commande_ligne VALUES(102,91,92,'RESOLVED','piece','art',10,'u')",
  ])("aucune estimation implicite · %s", async change=>{
    await pool.query(change);
    const value=await read();
    expect(value.costs).toHaveLength(0);
    expect(value.revenue).toBeNull();
    expect(value.measurements?.of_quote_source).not.toBe("ISSUED");
    expect(value.measurements?.quote_line_id).toBeUndefined();
  });
  it("écarte le périmètre du composant sans masquer la ligne de l’ensemble", async()=>{
    await pool.query("INSERT INTO ordres_fabrication VALUES(57,'OF-0057','TERMINE','C001',91,101,56,56,'p2','a2',20)");
    expect((await read()).measurements?.of_quote_source).toBe("ISSUED");
    expect((await read({...input,scope_ref:"57"})).measurements?.of_quote_source).toBe("SUBASSEMBLY");
  });
  it("garde les entrées historiques de l’OF séparées des données du devis",async()=>{
    const of=await read({...input,costs:[{key:"manual-1"}] as MarginCalculationInput["costs"]});
    expect(of.costs).toEqual([{key:"manual-1"}]);
    expect(of.revenue).toBeNull();
    expect(of.measurements?.of_quote_source).toBe("MANUAL");
  });
});
