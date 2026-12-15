import { expect, it } from "vitest";
import { stationOfDocumentsSql, approvedStationLinkSql } from "./station-dossier-documents.sql";
import { frozenStationPlansSql } from "./station-plan.sql";

it("suit le dernier visa du seul OF et de l’indice figé, y compris pendant une réouverture", () => {
  const sql = stationOfDocumentsSql();
  expect(sql).toContain("FROM public.of_dossier_validations dv WHERE dv.of_id=b.of_id");
  expect(sql).toContain("dv.evidence->>'ofDocumentRevision'=b.piece_technique_version_id::text");
  expect(sql).toContain("ORDER BY (dv.invalidated_at IS NULL) DESC, dv.decided_at DESC, dv.id DESC LIMIT 1");
  expect(sql).toContain("),'[]'::jsonb)"); // Historical empty lists are handled without seeking another approval.
  expect(sql).toContain("dv.status IN ('APPLICABLE', 'OBSOLETE')");
  expect(sql).not.toMatch(/storage_key|storage_path|current_version_id|price|cost|BROUILLON|PROGRAMME_CN|MASTERCAM/);
});
it("contrôle le lien, le rôle et la version au niveau du plan et des annexes", () => {
  const guard = approvedStationLinkSql("b");
  for (const sql of [stationOfDocumentsSql(), frozenStationPlansSql("b")]) {
    expect(sql).toContain(guard);
    expect(sql).toContain("dv.id::text = frozen.document->>'version_id'");
    expect(sql).toContain("d.id::text = frozen.document->>'id'");
    expect(sql).toContain("blob.sha256 = frozen.document->>'sha256'");
    expect(sql).toContain("scan.scan_status = 'clean' AND scan.quarantine_status = 'released'");
    expect(sql).toContain("scan.document_id = d.id AND scan.sha256 = blob.sha256");
    expect(sql).toContain("single_parent.document_id = d.id) = 1");
    expect(sql).toContain("link.entity_id = b.of_id::text");
    expect(sql).toContain("link.link_role IS NOT DISTINCT FROM (frozen.document->>'link_role')");
    expect(sql).toContain("d.archived_at IS NULL");
  }
  expect(frozenStationPlansSql("c")).toContain(approvedStationLinkSql("c"));
  expect(frozenStationPlansSql("b")).toContain("WHERE NOT EXISTS (SELECT 1 FROM reviewed_plans)");
});
