import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ links: vi.fn(), exists: vi.fn(), profile: vi.fn() }));
vi.mock("../repository/ged.repository", () => ({
  repoInternalListDocumentParentLinks: mocks.links,
  repoInternalParentLinkExists: mocks.exists,
}));
vi.mock("../../access-control/services/access-control.service", () => ({ resolveAccessProfile: mocks.profile }));

import { assertGedParentLinkWritable, assertGedVersionParentReadable, readableGedParentTypes } from "./ged-parent-authorization.service";
import type { resolveAccessProfile } from "../../access-control/services/access-control.service";

const documentId = "11111111-1111-4111-8111-111111111111";

afterEach(() => vi.resetAllMocks());

describe("GED parent-record download authorization", () => {
  it("uses the current module grants when selecting parents for the Finance folder", () => {
    const profile = { is_superadmin: false, modules: [
      { module_key: "clients", allowed: true },
      { module_key: "facturation", allowed: false },
    ] } as NonNullable<Awaited<ReturnType<typeof resolveAccessProfile>>>;
    expect(readableGedParentTypes(profile, ["FACTURE", "AVOIR"])).toEqual([]);
    expect(readableGedParentTypes({ ...profile, is_superadmin: true }, ["FACTURE", "AVOIR"]))
      .toEqual(["FACTURE", "AVOIR"]);
  });

  it.each(["FACTURE", "AVOIR"])("resolves the legal %s archive UUID without relaxing the Finance grant", async entityType => {
    mocks.links.mockResolvedValue([{ entity_type: entityType, entity_id: documentId }]);
    mocks.exists.mockResolvedValue(true);
    mocks.profile.mockResolvedValue({ is_superadmin: false, modules: [{ module_key: "clients", allowed: true }] });
    await expect(assertGedVersionParentReadable(7, documentId)).rejects.toMatchObject({ status: 404 });
    mocks.profile.mockResolvedValue({ is_superadmin: false, modules: [{ module_key: "facturation", allowed: true }] });
    await expect(assertGedVersionParentReadable(7, documentId)).resolves.toMatchObject({ entityType, entityId: documentId });
    expect(mocks.exists).toHaveBeenLastCalledWith(entityType, documentId);
  });

  it("restricts contract attachments to accounts with access to clients", async () => {
    mocks.links.mockResolvedValue([{ entity_type: "CONTRAT_CLIENT", entity_id: documentId }]);
    mocks.exists.mockResolvedValue(true);
    mocks.profile.mockResolvedValue({ is_superadmin: false, modules: [{ module_key: "facturation", allowed: true }] });
    await expect(assertGedVersionParentReadable(7, documentId)).rejects.toMatchObject({ status: 404 });
    mocks.profile.mockResolvedValue({ is_superadmin: false, modules: [{ module_key: "clients", allowed: true }] });
    await expect(assertGedVersionParentReadable(7, documentId)).resolves.toMatchObject({ entityType: "CONTRAT_CLIENT", entityId: documentId });
  });

  it("allows a real cutover preparation parent only to SuperAdmin, including for reads", async () => {
    mocks.exists.mockResolvedValue(true);
    mocks.links.mockResolvedValue([{ entity_type: "CUTOVER_ROW", entity_id: documentId }]);
    mocks.profile.mockResolvedValue({ is_superadmin: false, modules: [{ module_key: "data-cutover", allowed: true }] });
    await expect(assertGedParentLinkWritable(7, { entity_type: "CUTOVER_ROW", entity_id: documentId })).rejects.toMatchObject({ status: 404, code: "GED_VERSION_NOT_FOUND" });
    await expect(assertGedVersionParentReadable(7, documentId)).rejects.toMatchObject({ status: 404, code: "GED_VERSION_NOT_FOUND" });
    mocks.profile.mockResolvedValue({ is_superadmin: true, modules: [] });
    await expect(assertGedParentLinkWritable(1, { entity_type: "CUTOVER_ROW", entity_id: documentId })).resolves.toMatchObject({ entityType: "CUTOVER_ROW", entityId: documentId });
    await expect(assertGedVersionParentReadable(1, documentId)).resolves.toMatchObject({ entityType: "CUTOVER_ROW", entityId: documentId });
  });
  it("requires one supported, live parent and its current module grant", async () => {
    mocks.links.mockResolvedValue([{ entity_type: "commande-client", entity_id: "42" }]);
    mocks.exists.mockResolvedValue(true);
    mocks.profile.mockResolvedValue({ is_superadmin: false, modules: [{ module_key: "commandes-clients", allowed: true }] });

    await expect(assertGedVersionParentReadable(7, documentId)).resolves.toEqual({
      moduleKey: "commandes-clients", entityType: "COMMANDE_CLIENT", entityId: "42",
    });
    expect(mocks.exists).toHaveBeenCalledWith("COMMANDE_CLIENT", "42");
  });

  it.each([
    ["AFFAIRE", "affaires", "AFFAIRE"],
  ])("accepts the live integer identity used by %s", async (entityType, moduleKey, canonicalType) => {
    mocks.links.mockResolvedValue([{ entity_type: entityType, entity_id: "42" }]);
    mocks.exists.mockResolvedValue(true);
    mocks.profile.mockResolvedValue({ is_superadmin: false, modules: [{ module_key: moduleKey, allowed: true }] });

    await expect(assertGedVersionParentReadable(7, documentId)).resolves.toEqual({
      moduleKey,
      entityType: canonicalType,
      entityId: "42",
    });
    expect(mocks.exists).toHaveBeenCalledWith(canonicalType, "42");
  });

  it("accepts a live gamme UUID for later byte delivery", async () => {
    const gammeId = "22222222-2222-4222-8222-222222222222";
    mocks.links.mockResolvedValue([{ entity_type: "GAMME", entity_id: gammeId }]);
    mocks.exists.mockResolvedValue(true);
    mocks.profile.mockResolvedValue({
      is_superadmin: false,
      modules: [{ module_key: "pieces-techniques", allowed: true }],
    });

    await expect(assertGedVersionParentReadable(7, documentId)).resolves.toEqual({
      moduleKey: "pieces-techniques",
      entityType: "GAMME",
      entityId: gammeId,
    });
  });
  it("keeps proforma bytes behind a live Finance parent, even when CRM can see the client",async()=>{
    const id="12686000-0000-4000-8000-000000000001";
    mocks.links.mockResolvedValue([{entity_type:"PROFORMA",entity_id:id}]);mocks.exists.mockResolvedValue(true);
    mocks.profile.mockResolvedValueOnce({is_superadmin:false,modules:[{module_key:"clients",allowed:true}]});
    await expect(assertGedVersionParentReadable(7,documentId)).rejects.toMatchObject({status:404,code:"GED_VERSION_NOT_FOUND"});
    mocks.profile.mockResolvedValueOnce({is_superadmin:false,modules:[{module_key:"facturation",allowed:true}]});
    await expect(assertGedVersionParentReadable(7,documentId)).resolves.toEqual({moduleKey:"facturation",entityType:"PROFORMA",entityId:id});
    expect(mocks.exists).toHaveBeenCalledWith("PROFORMA",id);
  });

  it("authorizes and canonicalizes a writable entity attachment before upload", async () => {
    const gammeId = "22222222-2222-4222-8222-222222222222";
    mocks.exists.mockResolvedValue(true);
    mocks.profile.mockResolvedValue({
      is_superadmin: false,
      modules: [{ module_key: "pieces-techniques", allowed: true }],
    });

    await expect(assertGedParentLinkWritable(7, {
      entity_type: "gamme",
      entity_id: gammeId,
    })).resolves.toEqual({
      moduleKey: "pieces-techniques",
      entityType: "GAMME",
      entityId: gammeId,
    });
    expect(mocks.exists).toHaveBeenCalledWith("GAMME", gammeId);
  });

  it("rejects ghost and cross-module upload links without disclosing the parent", async () => {
    mocks.exists.mockResolvedValueOnce(false);
    await expect(assertGedParentLinkWritable(7, {
      entity_type: "CLIENT",
      entity_id: "CLI-404",
    })).rejects.toMatchObject({ status: 404, code: "GED_VERSION_NOT_FOUND" });

    mocks.exists.mockResolvedValueOnce(true);
    mocks.profile.mockResolvedValueOnce({
      is_superadmin: false,
      modules: [{ module_key: "production", allowed: true }],
    });
    await expect(assertGedParentLinkWritable(7, {
      entity_type: "CLIENT",
      entity_id: "CLI-1",
    })).rejects.toMatchObject({ status: 404, code: "GED_VERSION_NOT_FOUND" });
  });

  it.each(["ARTICLE", "STOCK_ARTICLE", "STOCK-ARTICLE"])("accepts the live UUID identity used by %s", async (entityType) => {
    const articleId = "22222222-2222-4222-8222-222222222222";
    mocks.links.mockResolvedValue([{ entity_type: entityType, entity_id: articleId }]);
    mocks.exists.mockResolvedValue(true);
    mocks.profile.mockResolvedValue({ is_superadmin: false, modules: [{ module_key: "stock", allowed: true }] });

    await expect(assertGedVersionParentReadable(7, documentId)).resolves.toEqual({
      moduleKey: "stock",
      entityType: "STOCK_ARTICLE",
      entityId: articleId,
    });
    expect(mocks.exists).toHaveBeenCalledWith("STOCK_ARTICLE", articleId);
  });

  it.each([
    ["unlinked", []],
    ["ambiguous", [{ entity_type: "CLIENT", entity_id: "c-1" }, { entity_type: "OUTIL", entity_id: "2" }]],
    ["unsupported", [{ entity_type: "HISTORICAL_UNKNOWN", entity_id: "c-1" }]],
  ])("returns the same opaque 404 for %s parent links", async (_case, links) => {
    mocks.links.mockResolvedValue(links);
    await expect(assertGedVersionParentReadable(7, documentId)).rejects.toMatchObject({ status: 404, code: "GED_VERSION_NOT_FOUND" });
    expect(mocks.profile).not.toHaveBeenCalled();
  });

  it("does not disclose a foreign/deleted parent or a cross-module IDOR", async () => {
    mocks.links.mockResolvedValue([{ entity_type: "ORDRE_FABRICATION", entity_id: "42" }]);
    mocks.exists.mockResolvedValueOnce(false);
    await expect(assertGedVersionParentReadable(7, documentId)).rejects.toMatchObject({ status: 404 });

    mocks.exists.mockResolvedValueOnce(true);
    mocks.profile.mockResolvedValueOnce({ is_superadmin: false, modules: [{ module_key: "clients", allowed: true }] });
    await expect(assertGedVersionParentReadable(7, documentId)).rejects.toMatchObject({ status: 404, code: "GED_VERSION_NOT_FOUND" });
  });

  it("fails closed when the access-control profile cannot be resolved", async () => {
    mocks.links.mockResolvedValue([{ entity_type: "CLIENT", entity_id: "c-1" }]);
    mocks.exists.mockResolvedValue(true);
    mocks.profile.mockResolvedValue(null);
    await expect(assertGedVersionParentReadable(7, documentId)).rejects.toMatchObject({ status: 404 });
  });

  it.each([
    ["integer", "COMMANDE_CLIENT", "not-a-number"],
    ["integer", "AFFAIRE", "not-a-number"],
    ["uuid", "STOCK_ARTICLE", "not-a-uuid"],
    ["uuid", "FOURNISSEUR", "not-a-uuid"],
    ["uuid", "PROFORMA", "not-a-uuid"],
  ])("turns a malformed persisted %s parent id into the same opaque denial", async (_kind, entity_type, entity_id) => {
    mocks.links.mockResolvedValue([{ entity_type, entity_id }]);

    await expect(assertGedVersionParentReadable(7, documentId)).rejects.toMatchObject({
      status: 404,
      code: "GED_VERSION_NOT_FOUND",
    });
    expect(mocks.exists).not.toHaveBeenCalled();
    expect(mocks.profile).not.toHaveBeenCalled();
  });
});
