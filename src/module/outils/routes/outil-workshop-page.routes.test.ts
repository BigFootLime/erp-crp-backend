import express, { type RequestHandler } from "express";
import request from "supertest";
import { beforeEach, expect, it, vi } from "vitest";

import { grantAccountModuleAccessToRequest } from "../../access-control/context/account-module-access.context";
import { validationErrorMiddleware } from "../../auth/middlewares/validationError.middleware";
import { errorHandler } from "../../../middlewares/errorHandler";

const targets = vi.hoisted(() => ({
  resolveAccessProfile: vi.fn(),
  readToolTargetChoices: vi.fn(),
  readToolMovementJournal: vi.fn(),
}));
vi.mock("../../access-control/services/access-control.service", () => ({
  resolveAccessProfile: targets.resolveAccessProfile,
}));
vi.mock("../repository/tool-movement.repository", () => ({
  readToolTargetChoices: targets.readToolTargetChoices,
  readToolMovementJournal: targets.readToolMovementJournal,
}));

const service = vi.hoisted(() => ({
  getWorkshopPage: vi.fn(),
  getAllFiltered: vi.fn(),
  inventaireSet: vi.fn(), reapprovisionner: vi.fn(),
  sortieStock: vi.fn(), retourStock: vi.fn(), scanSortie: vi.fn(), scanEntree: vi.fn(),
  getRecentMovements: vi.fn(), getOutil: vi.fn(), getOutilPricing: vi.fn(),
}));

vi.mock("../services/outil.service", () => ({ outilService: service, outilSupportService: {} }));
vi.mock("../../auth/middlewares/auth.middleware", () => ({
  authenticateToken: ((req, res, next) => {
    const role = req.get("x-fixture-role");
    if (!role) return res.status(401).json({ code: "UNAUTHORIZED" });
    req.user = { id: 17, username: "fixture", role } as NonNullable<typeof req.user>;
    if (req.get("x-fixture-module-access") === "granted") {
      return grantAccountModuleAccessToRequest(req, { userId: 17, moduleKey: "outillage", elevated: false }, next);
    }
    next();
  }) as RequestHandler,
}));

import outilRoutes from "./outil.routes";

const app = express();
app.use(express.json());
app.use("/outils", outilRoutes);
app.use(validationErrorMiddleware);
app.use(errorHandler);

const filterDefaults = {
  page: 1, pageSize: 20, q: "", familyIds: [], geometryIds: [], manufacturerIds: [],
  stockStatuses: [], segment: "all", sortBy: "stock", sortDir: "desc", qMode: "literal", onlyInStock: false, diameter: "",
};

beforeEach(() => {
  vi.resetAllMocks();
  service.getWorkshopPage.mockResolvedValue({
    items: [{ id_outil: 42 }], total: 57, page: 1, pageSize: 20, criticalCount: 8,
    facets: { families: [{ id: 1, label: "Fraises", count: 57 }], geometries: [], manufacturers: [] },
  });
  service.getAllFiltered.mockResolvedValue([{ id_outil: 42 }]);
  service.inventaireSet.mockResolvedValue(undefined);
});

it("uses the module and operating permissions independently", async () => {
  await request(app).get("/outils/workshop-page").expect(401);
  await request(app).get("/outils/workshop-page").set("x-fixture-role", "Atelier").expect(403);
  expect(service.getWorkshopPage).not.toHaveBeenCalled();

  const readOnly = await request(app).get("/outils/workshop-page")
    .set("x-fixture-role", "Employé").set("x-fixture-module-access", "granted").expect(200);
  expect(readOnly.body).toMatchObject({ total: 57, page: 1, pageSize: 20, criticalCount: 8, permissions: { canOperate: false } });
  expect(readOnly.headers["cache-control"]).toBe("private, no-store");
  expect(service.getWorkshopPage).toHaveBeenLastCalledWith(filterDefaults);

  const operate = await request(app).get("/outils/workshop-page")
    .set("x-fixture-role", "Atelier").set("x-fixture-module-access", "granted").expect(200);
  expect(operate.body.permissions).toEqual({ canOperate: true });

  await request(app).post("/outils/inventaire/set").set("x-fixture-role", "Employé")
    .set("x-fixture-module-access", "granted").send({ id_outil: 42, new_qty: 0 }).expect(403);
  await request(app).post("/outils/inventaire/set").set("x-fixture-role", "Atelier")
    .set("x-fixture-module-access", "granted").send({ id_outil: 42, new_qty: 0 }).expect(200);
  expect(service.inventaireSet).toHaveBeenCalledOnce();
  expect(service.inventaireSet).toHaveBeenCalledWith(expect.objectContaining({ id_outil: 42, new_qty: 0 }));
});

it("normalizes the exact server-side query without changing the legacy listing contract", async () => {
  await request(app)
    .get("/outils/workshop-page")
    .query({
      page: "12", pageSize: "40", q: " Ébauche ", familyIds: "1,2,1", geometryIds: "3", manufacturerIds: "6",
      stockStatuses: "available,to-count,available", segment: "critical", sortBy: "outil", sortDir: "asc",
      qMode: "terms", onlyInStock: "true", diameter: " 6,35 ",
    })
    .set("x-fixture-role", "Atelier").set("x-fixture-module-access", "granted").expect(200);
  expect(service.getWorkshopPage).toHaveBeenCalledWith({
    page: 12, pageSize: 40, q: "Ébauche", familyIds: [1, 2], geometryIds: [3], manufacturerIds: [6],
    stockStatuses: ["available", "to-count"], segment: "critical", sortBy: "outil", sortDir: "asc",
    qMode: "terms", onlyInStock: true, diameter: "6.35",
  });

  const legacy = await request(app).get("/outils").query({ limit: "1000", offset: "500", only_in_stock: "true" }).expect(200);
  expect(legacy.body).toEqual([{ id_outil: 42 }]);
  expect(service.getAllFiltered).toHaveBeenCalledWith(expect.objectContaining({ limit: 1000, offset: 500, only_in_stock: true }));
});

it.each(["asc", "desc"])("accepts the numeric diameter sort (%s) with taxonomy filters", async (sortDir) => {
  await request(app).get("/outils/workshop-page")
    .query({ sortBy: "diametre", sortDir, familyIds: "1", geometryIds: "3" })
    .set("x-fixture-role", "Atelier").set("x-fixture-module-access", "granted").expect(200);

  expect(service.getWorkshopPage).toHaveBeenCalledWith({
    ...filterDefaults, sortBy: "diametre", sortDir, familyIds: [1], geometryIds: [3],
  });
});

it.each([25, 50, 75, 100])("accepts %d tools per catalogue page", async (pageSize) => {
  await request(app).get("/outils/workshop-page")
    .query({ page: 2, pageSize })
    .set("x-fixture-role", "Atelier").set("x-fixture-module-access", "granted").expect(200);
  expect(service.getWorkshopPage).toHaveBeenCalledWith({ ...filterDefaults, page: 2, pageSize });
});

it.each([
  "page=0", "page=1.5", "pageSize=101", "pageSize=10&pageSize=40", "familyIds=1%2C0", "geometryIds=1%2C",
  "manufacturerIds=2147483648", "stockStatuses=missing", "segment=unknown", "sortBy=quantity", "sortDir=sideways",
  "onlyInStock=1", "qMode=or",
])("rejects %s before reaching the repository", async (query) => {
  await request(app).get("/outils/workshop-page?" + query)
    .set("x-fixture-role", "Atelier").set("x-fixture-module-access", "granted").expect(400);
  expect(service.getWorkshopPage).not.toHaveBeenCalled();
});

const actor = { "x-fixture-role": "Atelier", "x-fixture-module-access": "granted" };
const readOnly = { ...actor, "x-fixture-role": "Employé" };
const machine = "8d689af0-aa1c-40fa-be52-48a6f2b68fb2";
const key = "a3a32265-374c-4239-8aee-96270f594152";
const grant = (...modules:string[]) => targets.resolveAccessProfile.mockResolvedValue({
  is_superadmin: false, modules: [...modules.map(module_key => ({module_key, allowed:true})), {module_key:"affaires", allowed:false}],
});

it("ne révèle aucune destination aux lecteurs d’outillage sans accès correspondant",async()=>{
  grant();
  for (const q of ["destinations?kind=affaire","destinations?kind=machine&history=true","movement-journal?affaire_id=32","movement-journal?machine_id="+machine]) {
    await request(app).get("/outils/"+q).set(readOnly).expect(403);
  }
  expect(targets.readToolTargetChoices).not.toHaveBeenCalled();
  expect(targets.readToolMovementJournal).not.toHaveBeenCalled();
  targets.readToolMovementJournal.mockResolvedValue({items:[],before:null});
  await request(app).get("/outils/movement-journal").set(readOnly).expect(200);
  expect(targets.readToolMovementJournal).toHaveBeenCalledWith({limit:30},{machine:false,affaire:false,of:false});
});

it("accorde les machines aux méthodes sans donner les OF ou les affaires",async()=>{
  grant("methodes-parc-machines");
  targets.readToolTargetChoices.mockResolvedValue([{value:machine,code:"CN-13"}]);
  targets.readToolMovementJournal.mockResolvedValue({items:[],before:null});
  await request(app).get("/outils/destinations").query({kind:"machine",q:" CN ",history:"true"}).set(actor).expect(200);
  expect(targets.readToolTargetChoices).toHaveBeenCalledWith("machine","CN",true);
  await request(app).get("/outils/movement-journal").query({machine_id:machine,before:"411",limit:"25"}).set(actor).expect(200);
  expect(targets.readToolMovementJournal).toHaveBeenCalledWith({machine_id:machine,before:411,limit:25},{machine:true,affaire:false,of:false});
});

it.each(["sortie","retour","scan/sortie","scan/entree"])("contrôle le rôle et la cible de %s avant toute écriture",async path=>{
  const body = {id:42, quantity:2, barcode:"CN-13", idempotency_key:key};
  grant();
  const post = () => request(app).post("/outils/"+path);
  await post().set(readOnly).send(body).expect(403);
  await post().set(actor).send({...body,affaire_id:32}).expect(403);
  await post().set(actor).send({...body,machine_id:machine}).expect(403);
  await post().set(actor).set("Idempotency-Key",machine).send(body).expect(422);
  await post().set(actor).send({...body,machine_id:"inconnue"}).expect(400);
  const fn = {"sortie":service.sortieStock,"retour":service.retourStock,"scan/sortie":service.scanSortie,"scan/entree":service.scanEntree}[path]!;
  expect(fn).not.toHaveBeenCalled();
  grant("production","affaires");
  await post().set(actor).set("Idempotency-Key",key).send({...body,affaire_id:"32",machine_id:machine}).expect(200);
  expect(fn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({affaire_id:32,machine_id:machine,idempotency_key:key,user_id:17}));
});

it("conserve l’accès aux historiques existants en masquant le numéro interne de l’affaire",async()=>{
  const item = {id_mouvement:16,affaire_id:1701};
  service.getRecentMovements.mockResolvedValue([item]);
  service.getOutil.mockResolvedValue({id_outil:42,recent_movements:[item]});
  service.getOutilPricing.mockResolvedValue({history:[],supplier_summary:[],replenishments:[item]});
  for (const allowed of [false,true]) {
    grant(...(allowed?["affaires"]:[]));
    const get = async (q:string) => (await request(app).get("/outils/"+q).set(readOnly).expect(200)).body;
    const visible = [{...item,affaire_id:allowed?1701:null}];
    expect(await get("recent-movements")).toEqual(visible);
    expect((await get("42")).recent_movements).toEqual(visible);
    expect((await get("42/pricing")).replenishments).toEqual(visible);
  }
});

it("annonce les deux droits sur la fiche et distingue les offres des réceptions",async()=>{
  grant();
  const purchasing={offers:true,receipts:false};
  service.getOutil.mockResolvedValue({id_outil:42,purchasing,recent_movements:[]});
  for(const [access,canOperate,canConfigure] of [
    [readOnly,false,false],[actor,true,false],[{...actor,"x-fixture-role":"Production"},true,true],
  ] as const){
    const res=await request(app).get("/outils/42").set(access).expect(200);
    expect(res.body).toMatchObject({purchasing,permissions:{canOperate,canConfigure}});
  }
});

it("valide la clé, la quantité entière et le prix du bon avant toute écriture",async()=>{
  grant();
  const receipt={id_outil:42,quantite:3,fournisseur_id:machine,prix_unitaire_ht:"12,3456",devise:"EUR",unite:"u",
    purchased_at:"2026-12-29",reception_ref:"BL-123",idempotency_key:key};
  const post=()=>request(app).post("/outils/reapprovisionner");
  await post().set(readOnly).send(receipt).expect(403);
  await post().set(actor).set("Idempotency-Key",machine).send(receipt).expect(422);
  for(const wrong of [{quantite:2.7},{quantite:2147483648},{prix_unitaire_ht:""},{prix_unitaire_ht:0.00001},
    {prix_unitaire_ht:"1.00001"},{prix_unitaire_ht:"23,20 €"},{prix_unitaire_ht:-1},{fournisseur_id:null}]){
    await post().set(actor).send({...receipt,...wrong}).expect(400);
  }
  expect(service.reapprovisionner).not.toHaveBeenCalled();
  service.reapprovisionner.mockResolvedValue({success:true});
  await post().set(actor).set("Idempotency-Key",key).send(receipt).expect(200);
  expect(service.reapprovisionner).toHaveBeenCalledWith(expect.objectContaining({...receipt,prix_unitaire_ht:12.3456,user_id:17}));
});
