import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import pool from "../../../config/database";
import { repoGetErpSetting, repoUpsertDefaultShippingLocation } from "../../admin/repository/admin.repository";
import { readSetupFacts } from "../../onboarding/repository/onboarding.repository";
import { repoListEmplacements, repoCreateMagasin, repoGetMagasin, repoDeactivateMagasin, repoUpdateMagasin, repoUpdateEmplacement } from "./stock-locations.repository";
import { listEmplacementsQuerySchema } from "../validators/stock.validators";
import { adminUpsertErpSettingSchema } from "../../admin/validators/admin.validators";

const url = new URL(process.env.DATABASE_URL ?? "postgres://localhost/off");
const isolated = process.env.CERP_E2E_ISOLATED === "1" && process.env.CERP_E2E_MANAGED_STACK === "1" &&
  process.env.CERP_LOCATION_POSTGRES_TEST === "1" && ["127.0.0.1","localhost","[::1]"].includes(url.hostname) &&
  url.pathname === "/cerp_locations_fixture";

const key = "stock.default_shipping_location" as const;
const receiptKey = "stock.default_receipt_location";
const audit = { user_id: 1, ip: null, user_agent: null, device_type: null, os: null, browser: null, path: null,
  page_key: "stock-magasins", client_session_id: null };

describe.skipIf(!isolated)("Magasins sur une copie de la base éphémère", () => {
  let magasinId: string;
  let emplacementId: string;
  let locationId: string;
  let other: string;
  const setting = () => ({ magasin_id: magasinId, emplacement_id: emplacementId });
  const save = () => repoUpsertDefaultShippingLocation({ key, magasinId, emplacementId, actorUserId: audit.user_id });

  beforeAll(async () => {
    const locations = (await pool.query(`
      SELECT DISTINCT ON (m.id) m.id::text, e.id::text AS emplacement, e.location_id::text AS location
      FROM public.magasins m JOIN public.emplacements e ON e.magasin_id=m.id
      WHERE m.is_active AND e.is_active AND NOT e.is_scrap AND e.allow_outbound AND e.allow_inbound AND e.location_id IS NOT NULL
      ORDER BY m.id, e.id LIMIT 2`)).rows;
    expect(locations).toHaveLength(2);
    magasinId = locations[0].id;
    emplacementId = locations[0].emplacement;
    locationId = locations[0].location;
    other = locations[1].id;
  });
  beforeEach(async () => {
    await pool.query("DELETE FROM public.erp_settings WHERE key IN ($1,$2)", [key, receiptKey]);
    await pool.query("UPDATE public.magasins SET is_active=true, actif=true WHERE id=$1", [magasinId]);
    await pool.query("UPDATE public.emplacements SET is_active=true, is_scrap=false, allow_outbound=true,allow_inbound=true WHERE id=$1", [emplacementId]);
  });
  afterAll(async () => { await pool.end() });

  it("détecte une destination devenue inutilisable dans l’assistant de démarrage", async () => {
    await save();
    expect((await readSetupFacts(audit.user_id)).stock_ready).toBe(true);
    await pool.query("UPDATE public.emplacements SET allow_outbound=false WHERE id=$1", [emplacementId]);
    expect((await readSetupFacts(audit.user_id)).stock_ready).toBe(false);
  });
  it("signale dans la liste si le rayon correspond à un emplacement physique", async () => {
    const list = await repoListEmplacements(listEmplacementsQuerySchema.parse({magasin_id:magasinId,page:1,pageSize:200}));
    expect(list.items.find(item => String(item.id) === emplacementId)).toMatchObject({is_mapped:true});
  });
  it("crée et renomme un magasin sans perdre les notes ni diverger des colonnes historiques", async () => {
    const row = await repoCreateMagasin({ code: "ESSAI-NEUF", name: "Rangement", is_active:true, notes:"Note d’origine" }, audit);
    const edited = await repoUpdateMagasin(row.id,{ code:"ESSAI-FINAL", name:"Expédition", expected_updated_at:row.updated_at }, audit);
    if (!edited) throw new Error("Magasin créé introuvable");
    expect(edited).toMatchObject({id:row.id, code:"ESSAI-FINAL", name:"Expédition", notes:"Note d’origine", is_active:true});
    expect((await repoGetMagasin(row.id))?.magasin).toMatchObject(edited);
    expect((await pool.query("SELECT code_magasin, libelle, actif FROM public.magasins WHERE id=$1",[row.id])).rows[0])
      .toEqual({code_magasin:"ESSAI-FINAL", libelle:"Expédition", actif:true});
  });
  it("valide le vrai couple UUID du magasin et numéro de l’emplacement", () => {
    const parsed = adminUpsertErpSettingSchema.parse({params:{key},body:{value_json:setting()}});
    expect(parsed.body.value_json).toEqual(setting());
  });
  it("enregistre et relit le couple attendu, sans accepter le mauvais magasin", async () => {
    const saved = await save();
    expect((await repoGetErpSetting(key)).value_json).toEqual(setting());
    expect((await save()).updated_at).toBe(saved.updated_at);
    await expect(repoUpsertDefaultShippingLocation({key,magasinId:other,emplacementId,actorUserId:audit.user_id}))
      .rejects.toMatchObject({code:"INVALID_DEFAULT_SHIPPING_LOCATION"});
    expect((await repoGetErpSetting(key)).value_json).toEqual(setting());
  });
  it.each(["expédition","réception"])("protège le réglage de %s sur les deux commandes de désactivation et l’emplacement", async mode => {
    const shipping = mode === "expédition";
    if (shipping) await pool.query("INSERT INTO public.erp_settings(key,value_json) VALUES ($1,$2::jsonb)",[key,JSON.stringify(setting())]);
    else await pool.query("INSERT INTO public.erp_settings(key,value_text) VALUES ($1,$2)",[receiptKey,locationId]);
    await expect(repoDeactivateMagasin(magasinId,audit)).rejects.toMatchObject({code:"MAGASIN_DEFAULT_LOCATION"});
    await expect(repoUpdateMagasin(magasinId,{is_active:false},audit)).rejects.toMatchObject({code:"MAGASIN_DEFAULT_LOCATION"});
    for (const patch of [{is_active:false},shipping?{allow_outbound:false}:{allow_inbound:false}]) {
      await expect(repoUpdateEmplacement(Number(emplacementId),patch,audit)).rejects.toMatchObject({code:"LOCATION_IS_DEFAULT"});
    }
    const current = await repoUpdateMagasin(magasinId,{notes:"Réglage conservé"},audit);
    expect(current).toMatchObject({notes:"Réglage conservé",is_active:true});
  });
  it("n’écrase pas la note enregistrée après l’ouverture du magasin", async () => {
    const initial = await repoUpdateMagasin(magasinId,{notes:"Avant la relève"},audit);
    const results = await Promise.allSettled(["Équipe du matin","Équipe du soir"].map(notes =>
      repoUpdateMagasin(magasinId,{notes,expected_updated_at:initial!.updated_at},audit)));
    const winner = results.find(item => item.status === "fulfilled");
    expect(results.filter(item => item.status === "fulfilled")).toHaveLength(1);
    expect(results.find(item => item.status === "rejected")).toMatchObject({reason:{code:"MAGASIN_CHANGED"}});
    expect((await pool.query("SELECT notes FROM public.magasins WHERE id=$1",[magasinId])).rows[0].notes).toEqual(winner?.value?.notes);
  });
  it("détecte deux premières destinations concurrentes et conserve la bonne version", async () => {
    const different = (await pool.query("SELECT id::text AS emplacement FROM public.emplacements WHERE magasin_id=$1 AND is_active AND allow_outbound AND NOT is_scrap AND location_id IS NOT NULL ORDER BY id LIMIT 1",[other])).rows[0];
    const next = {key,magasinId:other,emplacementId:different.emplacement,actorUserId:audit.user_id};
    const values = [next, {key,magasinId,emplacementId,actorUserId:audit.user_id}];
    const results = await Promise.allSettled(values.map(value => repoUpsertDefaultShippingLocation({...value,expectedUpdatedAt:null})));
    expect(results.filter(item => item.status==="fulfilled")).toHaveLength(1);
    expect(results.find(item => item.status==="rejected")).toMatchObject({reason:{code:"SHIPPING_LOCATION_CHANGED"}});
    const old = await repoGetErpSetting(key);
    const winner = values[results.findIndex(item => item.status==="fulfilled")];
    const loser = values[results.findIndex(item => item.status==="rejected")];
    expect(old.value_json?.magasin_id).toBe(winner.magasinId);
    const updated = await repoUpsertDefaultShippingLocation({...loser,expectedUpdatedAt:old.updated_at});
    expect(updated.value_json?.magasin_id).toBe(loser.magasinId);
    await expect(repoUpsertDefaultShippingLocation({...winner,expectedUpdatedAt:old.updated_at})).rejects.toMatchObject({code:"SHIPPING_LOCATION_CHANGED"});
    expect((await repoGetErpSetting(key)).value_json).toEqual(updated.value_json);
  });
  it("refuse un emplacement qui n’autorise pas les sorties ou un identifiant sans correspondance",async()=>{
    await pool.query("UPDATE public.emplacements SET allow_outbound=false WHERE id=$1",[emplacementId]);
    await expect(save()).rejects.toMatchObject({code:"INVALID_DEFAULT_SHIPPING_LOCATION"});
    await expect(repoUpsertDefaultShippingLocation({key,magasinId:"12",emplacementId,actorUserId:audit.user_id}))
      .rejects.toMatchObject({code:"INVALID_DEFAULT_SHIPPING_LOCATION"});
  });
  it("permet toujours la désactivation d’un magasin sans destination configurée",async()=>{
    expect(await repoDeactivateMagasin(magasinId,audit)).toMatchObject({id:magasinId,is_active:false});
  });
});
