import { EventEmitter } from "node:events";
import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  defaultProfile: false,
  query: vi.fn(),
  orderNeeds: vi.fn(),
  readRfq: vi.fn(),
  sendRfq: vi.fn(),
  observeAccess: vi.fn(),
}));

vi.mock("pg", () => {
  const events = new EventEmitter();
  return { Pool: vi.fn(() => ({ on: events.on.bind(events), query: mocks.query })) };
});

vi.mock("../../access-control/repository/access-control.repository", async importOriginal => ({
  ...await importOriginal<typeof import("../../access-control/repository/access-control.repository")>(),
  repoAuthorizationEpoch: vi.fn(),
  repoResolveAccessProfile: vi.fn(),
}));

vi.mock("../../access-control/services/access-control.service", async importOriginal => {
  const actual = await importOriginal<typeof import("../../access-control/services/access-control.service")>();
  return {
    ...actual,
    // Today's resolver closes unassigned modules. Exercise the gate's ordinary
    // grant branch with a policy fixture while leaving explicit choices real.
    resolveAccessProfile: (userId: number) => mocks.defaultProfile
      ? Promise.resolve({
        is_superadmin: false,
        modules: [{ module_key: "commandes-fournisseurs", allowed: true, source: "DEFAULT" }],
      })
      : actual.resolveAccessProfile(userId),
  };
});

vi.mock("../repository/material-purchasing.repository", async importOriginal => ({
  ...await importOriginal<typeof import("../repository/material-purchasing.repository")>(),
  orderMaterialPurchaseNeeds: mocks.orderNeeds,
}));

vi.mock("../repository/material-rfq.repository", async importOriginal => ({
  ...await importOriginal<typeof import("../repository/material-rfq.repository")>(),
  readMaterialRfq: mocks.readRfq,
}));

vi.mock("../services/material-rfq.service", async importOriginal => ({
  ...await importOriginal<typeof import("../services/material-rfq.service")>(),
  sendMaterialRfq: mocks.sendRfq,
}));

import { errorHandler } from "../../../middlewares/errorHandler";
import {
  getAccountModuleAccessContext,
  runWithAccountModuleAccessScope,
} from "../../access-control/context/account-module-access.context";
import { moduleAccessGate } from "../../access-control/middlewares/module-access-gate";
import {
  repoAuthorizationEpoch,
  repoResolveAccessProfile,
} from "../../access-control/repository/access-control.repository";
import { invalidateAccessCache } from "../../access-control/services/access-control.service";
import supplierOrderRoutes from "./commande-fournisseur.routes";

const userId = 29;
const roleHeader = "x-test-role";
const buyerRole = "Responsable achats";
const readerRole = "Magasinier";
const supplierOrderPath = "/api/v1/commandes-fournisseurs";
const needs = `${supplierOrderPath}/material-purchasing/needs`;
const rfqs = `${supplierOrderPath}/material-purchasing/rfqs`;
const rfqId = "11111111-1111-4111-8111-111111111111";
const supplierId = "22222222-2222-4222-8222-222222222222";
const needId = "33333333-3333-4333-8333-333333333333";
const rfq = `${rfqs}/${rfqId}`;
const invitation = `${rfq}/suppliers/${supplierId}`;

const detail = {
  id: rfqId,
  suppliers: [{ id: supplierId, attachmentName: "Offre fictive.pdf", offers: [{ price: 42 }] }],
};

function nominativeAccess(access: "GRANTED" | "DENIED", isSuperadmin = false) {
  mocks.defaultProfile = false;
  vi.mocked(repoResolveAccessProfile).mockResolvedValue([{
    is_superadmin: isSuperadmin,
    module_key: "commandes-fournisseurs",
    label: "Commandes fournisseurs",
    enabled_by_default: true,
    is_protected: false,
    is_active: true,
    nav_page_keys: [],
    access,
  }]);
}

const app = express();
app.use(express.json());
app.use((_req, _res, next) => runWithAccountModuleAccessScope(next));
app.use((req, _res, next) => {
  const role = req.get(roleHeader) ?? readerRole;
  req.user = { id: userId, username: "fixture-achats", email: "fixture@example.invalid", role };
  next();
});
app.use(moduleAccessGate);
app.use((req, _res, next) => {
  mocks.observeAccess(req.accountModuleAccess, getAccountModuleAccessContext());
  next();
});
app.use(supplierOrderPath, supplierOrderRoutes);
app.use(errorHandler);
const api = request(app);

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("CERP_MODULE_ACCESS_GATE_DISABLED", "0");
  invalidateAccessCache();
  mocks.defaultProfile = true;
  vi.mocked(repoAuthorizationEpoch).mockResolvedValue(1n);
  mocks.query.mockResolvedValue({
    rows: [{
      id: needId,
      status: "OPEN",
      currentOfQuantity: 20,
      snapshot: { designation: "Barre de recette", quantity: 2, price: 42 },
    }],
  });
  mocks.readRfq.mockResolvedValue(detail);
  mocks.sendRfq.mockResolvedValue(detail);
  mocks.orderNeeds.mockResolvedValue({ commands: [{ id: rfqId, code: "BCF-FIXTURE" }] });
});

afterEach(() => vi.unstubAllEnvs());

describe("Droits des achats matière par le gate de module", () => {
  it("laisse un lecteur consulter les besoins sans divulguer le prix ni le snapshot", async () => {
    const response = await api.get(needs).expect(200);
    expect(response.body.needs[0]).toMatchObject({ id: needId, designation: "Barre de recette", quantity: 2 });
    expect(response.body.needs[0]).not.toHaveProperty("price");
    expect(response.body.needs[0]).not.toHaveProperty("snapshot");
    const grant = { moduleKey: "commandes-fournisseurs", userId, granted: true, elevated: false };
    expect(mocks.observeAccess).toHaveBeenCalledWith(grant, grant);
  });

  it.each([
    ["get", rfqs],
    ["get", rfq],
    ["get", `${rfq}/pdf`],
    ["get", `${invitation}/attachment`],
    ["get", `${invitation}/attachments/${needId}`],
    ["post", rfqs],
    ["post", `${rfq}/suppliers`],
    ["post", `${rfq}/send`],
    ["put", `${invitation}/response`],
    ["post", `${invitation}/attachment`],
    ["post", `${rfq}/award`],
    ["post", `${rfq}/cancel`],
  ] as const)("refuse au lecteur %s %s après le grant ordinaire", async (method, path) => {
    const response = await api[method](path).expect(403);
    expect(response.body).toMatchObject({ code: "FORBIDDEN" });
    expect(response.body).not.toHaveProperty("suppliers");
    expect(mocks.observeAccess).toHaveBeenCalledOnce();
    expect(mocks.query).not.toHaveBeenCalled();
    expect(mocks.readRfq).not.toHaveBeenCalled();
    expect(mocks.sendRfq).not.toHaveBeenCalled();
  });

  it("permet à la logistique de convertir un besoin avec le droit de création et garde les prix RFQ privés", async () => {
    const body = { needIds: [needId], supplierId };
    await api.post(`${needs}/order`).send(body).expect(403);
    const ordered = await api.post(`${needs}/order`).set(roleHeader, "Logistique").send(body).expect(200);
    expect(ordered.body).toEqual({ commands: [{ id: rfqId, code: "BCF-FIXTURE" }] });
    expect(mocks.orderNeeds).toHaveBeenCalledExactlyOnceWith([needId], supplierId, expect.objectContaining({ user_id: userId }));
    await api.get(rfq).set(roleHeader, "Logistique").expect(403);
    await api.post(`${rfq}/award`).set(roleHeader, "Logistique").expect(403);
    await api.post(`${invitation}/attachment`).set(roleHeader, "Logistique").expect(403);
  });

  it("distingue la consultation des prix de l’envoi et du contrôle des brouillons", async () => {
    expect((await api.get(rfq).set(roleHeader, "Comptable").expect(200)).body).toEqual(detail);
    await api.post(`${rfq}/send`).set(roleHeader, "Comptable").expect(403);
    await api.post(`${rfq}/send`).set(roleHeader, "Responsable programmation").expect(403);
    await api.post(`${rfq}/award`).set(roleHeader, "Comptable").expect(403);
    await api.delete(`${needs}/${needId}`).expect(403);
    expect(mocks.sendRfq).not.toHaveBeenCalled();
    expect((await api.post(`${rfq}/send`).set(roleHeader, buyerRole).expect(200)).body).toEqual(detail);
    expect(mocks.sendRfq).toHaveBeenCalledExactlyOnceWith(rfqId, expect.objectContaining({ user_id: userId }));
  });

  it("respecte la décision nominative accordée même avec un rôle sans prix", async () => {
    nominativeAccess("GRANTED");
    expect((await api.get(rfq).expect(200)).body).toEqual(detail);
    await api.post(`${rfq}/send`).expect(200);
    const grant = { moduleKey: "commandes-fournisseurs", userId, granted: true, elevated: true };
    expect(mocks.observeAccess).toHaveBeenCalledWith(grant, grant);
    expect(mocks.sendRfq).toHaveBeenCalledOnce();
  });

  it("respecte le refus nominatif même pour un acheteur", async () => {
    nominativeAccess("DENIED");
    await api.get(needs).set(roleHeader, buyerRole).expect(403, { error: "Accès interdit" });
    await api.post(`${rfq}/send`).set(roleHeader, buyerRole).expect(403, { error: "Accès interdit" });
    expect(mocks.observeAccess).not.toHaveBeenCalled();
    expect(mocks.query).not.toHaveBeenCalled();
    expect(mocks.sendRfq).not.toHaveBeenCalled();
  });

  it("laisse le superadmin accéder aux prix", async () => {
    nominativeAccess("DENIED", true);
    expect((await api.get(rfq).set(roleHeader, "Opérateur").expect(200)).body).toEqual(detail);
  });
});
