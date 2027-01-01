import type { PoolClient } from "pg";
import { describe, expect, it, vi } from "vitest";
import { saveArticleMapping } from "./demand-mapping.repository";

vi.mock("../../planning/repository/industrial-policy.repository", () => ({ readIndustrialPolicy: vi.fn() }));

const candidate = {
  client_id: "901", external_code: "FICTIVE", external_unit: "u", article_id: "00000000-0000-4000-8000-000000000001",
  units_per_external: 2, only_if_new: true,
};

describe("Association depuis une ligne reçue", () => {
  it("interdit un article non rattaché au client", async () => {
    const query = vi.fn().mockResolvedValueOnce({ rowCount: 0 });
    await expect(saveArticleMapping({query} as unknown as PoolClient,candidate,1)).rejects.toMatchObject({code:"ARTICLE_MAPPING_SCOPE"});
    expect(query).toHaveBeenCalledTimes(1);
  });
  it("ne remplace pas un choix enregistré entre-temps dans les réglages", async () => {
    const query = vi.fn().mockResolvedValueOnce({rowCount:1}).mockResolvedValueOnce({rows:[]}).mockResolvedValueOnce({rows:[]});
    await expect(saveArticleMapping({query} as unknown as PoolClient,candidate,1)).rejects.toMatchObject({code:"ARTICLE_MAPPING_ALREADY_EXISTS"});
    expect(query.mock.calls[2][0]).toContain("DO NOTHING");
    expect(query.mock.calls[2][1]).toEqual(["901","FICTIVE","U",candidate.article_id,2,1]);
    expect(query).toHaveBeenCalledTimes(3);
  });
});
