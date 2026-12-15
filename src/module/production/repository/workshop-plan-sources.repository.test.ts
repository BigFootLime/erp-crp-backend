import { expect, it, vi } from "vitest";
import { readWorkshopPlanSources } from "./workshop-plan-sources.repository";
import type { DbQueryer } from "./of-versioning.repository";

it("binds every pinned reference and preserves its original link role without selecting the latest PT plan", async () => {
  const query = vi.fn().mockResolvedValue({ rows: [{ version_id: "pinned" }] });
  const result = await readWorkshopPlanSources({ query } as DbQueryer, "version-of-this-of", [
    { id: "doc", version_id: "pinned", role: "PLAN_CLIENT", source_role: "PLAN", sha256: "saved" },
  ]);
  expect(result).toEqual([{ version_id: "pinned" }]);
  expect(query.mock.calls[0][1][0]).toBe("version-of-this-of");
  expect(JSON.parse(query.mock.calls[0][1][1])[0]).toMatchObject({ id: "doc", version_id: "pinned", sha256: "saved", link_role: "PLAN", position: 0 });
  const sql = query.mock.calls[0][0];
  for (const guard of ["version.document_id=document.id", "blob.sha256=frozen.sha256", "scan.scan_status='clean'",
    "scan.quarantine_status='released'", "link.entity_id=$1", "link.link_role=frozen.link_role"]) expect(sql).toContain(guard);
  expect(sql).not.toMatch(/current_version_id|ORDER BY.*created_at/i);
});

it("does not query another definition when the frozen dossier contains no plan", async () => {
  const query = vi.fn();
  expect(await readWorkshopPlanSources({ query } as DbQueryer, "version", [])).toEqual([]);
  expect(query).not.toHaveBeenCalled();
});

it("recontrôle le lien exact de l’OF et le rôle de dépôt, sans autoriser une autre PT",async()=>{
  const query=vi.fn().mockResolvedValue({rows:[]});
  await readWorkshopPlanSources({query} as DbQueryer,"pt",[
    {id:"doc",version_id:"v",sha256:"sha",role:"PLAN_CLIENT",ofLinkRole:"DOSSIER_OF"},
    {id:"doc-pt",version_id:"v-pt",sha256:"sha-pt",role:"PLAN_FABRICATION"},
  ],75);
  const [sql,args]=query.mock.calls[0];
  expect(args[2]).toBe("75");
  expect(JSON.parse(args[1])).toMatchObject([
    {link_role:"DOSSIER_OF",role:"PLAN_CLIENT",from_of:true},{link_role:"PLAN_FABRICATION",from_of:false},
  ]);
  for(const guard of ["NOT frozen.from_of","frozen.from_of AND link.entity_type IN","link.entity_id=$3::text",
    "link.link_role IS NOT DISTINCT FROM frozen.link_role","scan.scan_status='clean'","blob.sha256=frozen.sha256"])
      expect(sql).toContain(guard);
});