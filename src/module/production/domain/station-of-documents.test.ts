import { describe, expect, it } from "vitest";
import { stationMayReadOfFiles, stationOfFiles } from "./station-of-documents";

const operator = { id: 12, role: "Atelier" };
const version = "ddb95801-37a0-4dcf-8ae6-695c61addabb";
const row = { id: version, role: "FICHE_REGLAGE", version_number: 3, label: "Réglage", original_name: "repère-A.pdf",
  size_bytes: "2354", mime_type: "application/pdf", sha256: "a".repeat(64) };

describe("Documents de l’OF visés au poste", () => {
  it("admet le seul rôle Atelier et limite les informations aux octets signés", () => {
    expect(stationMayReadOfFiles(operator, operator)).toBe(true);
    expect(stationOfFiles([{ ...row, storage_path: "privé", prix_achat: 9.5, download_path: "/autre", user_id: 47 }, row]))
      .toEqual([{ id: version, role: "FICHE_REGLAGE", version_number: 3, label: "Réglage", file_name: "repère-A.pdf",
        size_bytes: 2354, mime_type: row.mime_type, sha256: row.sha256, download_path: `/ged/versions/${version}/content` }]);
  });

  it.each([null, { ...operator, id: 13 }, { ...operator, role: "Visiteur" }])("refuse l’identité ERP absente, autre ou non habilitée %#", actor => {
    expect(stationMayReadOfFiles(operator, actor)).toBe(false);
  });
  it("n’hérite pas du rôle du compte connecté et n’invente aucune annexe historique", () => {
    expect(stationMayReadOfFiles({ ...operator, role: "Visiteur" }, operator)).toBe(false);
    expect(stationOfFiles()).toEqual([]);
    expect(stationOfFiles(null)).toEqual([]);
  });
  it.each(["PLAN_CLIENT","PLAN_FABRICATION","GAMME_DOC","FICHE_REGLAGE","PLAN_CONTROLE","OF_DOSSIER"])
    ("conserve uniquement la version de %s reçue du visa", role => {
      expect(stationOfFiles([{ ...row, role }])[0]).toMatchObject({ role, id: version, version_number: 3 });
    });
  it.each([{id:"../A"}, {sha256:""}, {role:"PROGRAMME_CN"}, {role:"MASTERCAM"}, {role:"FACTURE"}, {role:"MODELE_3D"},
    {role:"RELEVE_CONTROLE"}, {role:"OF_PHOTO"}, {mime_type:"application/zip"}, {mime_type:"image/svg+xml"}, {mime_type:"text/html"},
    {version_number:0}, {size_bytes:0}, {size_bytes:52428801}, {size_bytes:"bad"}, {original_name:null}])
    ("ne propose aucune pièce hors périmètre %#", delta => expect(stationOfFiles([{...row, ...delta}])).toEqual([]));
});
