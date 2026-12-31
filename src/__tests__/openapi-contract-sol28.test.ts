import SwaggerParser from "@apidevtools/swagger-parser";
import { describe, expect, it } from "vitest";

import { GENERATED_ROUTE_INVENTORY } from "../swagger/generated-route-inventory";
import { assertOpenApiRouteSecurity } from "../swagger/openapi-contract";
import { swaggerSpec } from "../swagger/swagger";
import { TERMINAL_ASSEMBLY_OPERATIONS } from "../swagger/terminal-assembly-contract";

type JsonRecord = Record<string, unknown>;

function record(value: unknown): JsonRecord {
  expect(value).toBeTypeOf("object");
  expect(value).not.toBeNull();
  expect(Array.isArray(value)).toBe(false);
  return value as JsonRecord;
}

function resolveRef(document: JsonRecord, ref: string): unknown {
  expect(ref.startsWith("#/"), ref).toBe(true);
  return ref.slice(2).split("/").reduce<unknown>((value, segment) => record(value)[segment], document);
}

function collectRefs(value: unknown, refs: string[] = []): string[] {
  if (Array.isArray(value)) {
    value.forEach((entry) => collectRefs(entry, refs));
  } else if (value && typeof value === "object") {
    for (const [key, entry] of Object.entries(value as JsonRecord)) {
      if (key === "$ref" && typeof entry === "string") refs.push(entry);
      else collectRefs(entry, refs);
    }
  }
  return refs;
}

describe("SOL-28 generated OpenAPI contract", () => {
  it.each([
    ["/production/execution/monitor","get","synchronizedAt"],
    ["/production/station/tablet-context","post","lookup_only"],
    ["/production/station/devices/{id}","patch","tablet_assignment"],
    ["/stock/lots/{id}/bar-hold","post","barId"],
    ["/stock/lots/{id}/bar-isolation","get","bars"],
    ["/notifications/reports","post","reportId"],
    ["/asbuilt/lots/{lotId}/generate","post","publication_pending"],
    ["/outils/destinations","get","history"],
    ["/outils/movement-journal","get","from_allocation"],
    ["/outils/sortie","post","machine_id"],
    ["/outils/retour","post","affaire_id"],
    ["/outils/scan/entree","post","idempotency_key"],
    ["/outils/scan/sortie","post","Idempotency-Key"],
  ])("exposes the detailed operator contract for %s", (path,verb,field)=>{
    const operation=record(record(record(swaggerSpec).paths)[path])[verb];
    expect(JSON.stringify(operation)).toContain('"'+field+'"');
  });
  it("is a valid OpenAPI 3 document", async () => {
    await expect(SwaggerParser.validate(JSON.parse(JSON.stringify(swaggerSpec)))).resolves.toBeDefined();
  });

  it("documents every discovered Express operation exactly once", () => {
    const paths = record(swaggerSpec.paths);
    const documented = GENERATED_ROUTE_INVENTORY.filter((route) => record(paths[route.path])[route.method] !== undefined);
    expect(documented).toHaveLength(GENERATED_ROUTE_INVENTORY.length);
    expect(record(swaggerSpec["x-cerp-route-coverage"])).toMatchObject({
      discovered: GENERATED_ROUTE_INVENTORY.length,
      documented: GENERATED_ROUTE_INVENTORY.length,
      percent: 100,
    });
    expect(new Set(GENERATED_ROUTE_INVENTORY.map((route) => `${route.method} ${route.path}`)).size)
      .toBe(GENERATED_ROUTE_INVENTORY.length);
  });

  it("fails closed for undocumented public routes and secures every other operation", () => {
    expect(() => assertOpenApiRouteSecurity()).not.toThrow();
    const paths = record(swaggerSpec.paths);
    for (const route of GENERATED_ROUTE_INVENTORY) {
      const operation = record(record(paths[route.path])[route.method]);
      const security = operation.security;
      expect(Array.isArray(security), `${route.method} ${route.path}`).toBe(true);
      if (route.authenticated) {
        expect(security, `${route.method} ${route.path}`).toEqual([{ bearerAuth: [] }]);
        expect(operation["x-cerp-rbac"]).toBeTruthy();
      } else if (route.middleware.includes("authenticateClientPortal")) {
        expect(security, `${route.method} ${route.path}`).toEqual([{ clientPortalBearerAuth: [] }]);
        expect(operation["x-cerp-rbac"]).toEqual([
          "clientPortalTenantBoundary",
          ...(route.middleware.includes("requireClientTransactions") ? ["requireClientTransactions"] : []),
        ]);
      } else if (route.middleware.includes("authenticateSupplierPortal")) {
        expect(security).toEqual([{ supplierPortalBearerAuth: [] }]);
        expect(operation["x-cerp-rbac"]).toEqual(expect.arrayContaining(["supplierPortalTenantBoundary", "supplierPortalPilotOnly"]));
      } else if (route.middleware.includes("authenticateSupplierSandbox")) {
        expect(security).toEqual([{ supplierSandboxBearerAuth: [] }]);
        expect(operation["x-cerp-rbac"]).toEqual(expect.arrayContaining(["supplierSandboxTenantBoundary", "supplierSandboxLocalOnly"]));
      } else if (route.middleware.includes("requireTerminalDevice")) {
        const sessionRequired = route.middleware.includes("requireTerminalSession");
        expect(security, `${route.method} ${route.path}`).toEqual([
          sessionRequired ? { terminalDevice: [], terminalSession: [] } : { terminalDevice: [] },
        ]);
        const assemblyScopes = TERMINAL_ASSEMBLY_OPERATIONS.includes(`${route.method} ${route.path}`)
          ? ["releasedAssemblyOperationOnTerminalMachine", ...(route.method === "post" ? ["stockAccountRights", "transactionSessionScope"] : [])]
          : [];
        expect(operation["x-cerp-rbac"]).toEqual(
          sessionRequired
            ? ["terminalDeviceScope", "terminalSessionScope", "terminalKindScope", ...assemblyScopes]
            : ["terminalDeviceScope"]
        );
        expect(operation["x-cerp-public-reason"]).toBeUndefined();
      } else {
        expect(operation["x-cerp-public-reason"], `${route.method} ${route.path}`).toBeTypeOf("string");
      }
    }
  });

  it("keeps operation ids unique and every component reference resolvable", () => {
    const paths = record(swaggerSpec.paths);
    const operationIds = GENERATED_ROUTE_INVENTORY.map((route) =>
      String(record(record(paths[route.path])[route.method]).operationId)
    );
    expect(new Set(operationIds).size).toBe(operationIds.length);
    for (const ref of collectRefs(swaggerSpec)) expect(resolveRef(swaggerSpec, ref), ref).toBeDefined();
  });

  it("declares the intercompany peer signature independently of user Bearer authentication", () => {
    const operation = record(record(record(swaggerSpec.paths)["/intercompany/messages"]).post);
    expect(operation.security).toEqual([{ intercompanySignature: [] }]);
    expect(operation.responses).toHaveProperty("401");
    expect(operation.responses).toHaveProperty("403");
    expect(operation.parameters).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "X-CERP-Intercompany-Destination", required: true }),
      expect.objectContaining({ name: "X-CERP-Intercompany-Environment", required: true }),
      expect.objectContaining({ name: "X-CERP-Intercompany-Time", required: true }),
    ]));
  });

  it("announces the project filters, rights, edit token and stale update response", () => {
    const paths = record(swaggerSpec.paths);
    const list = record(record(paths["/project-office/work-packages"]).get);
    expect(list.parameters).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "project_id", required: true }),
      expect.objectContaining({ name: "focus", schema: expect.objectContaining({ enum: ["open","late"] }) }),
      expect.objectContaining({ name: "pageSize", schema: expect.objectContaining({ maximum: 200 }) }),
    ]));
    expect(record(record(paths["/project-office/projects/{id}/evidence"]).get).parameters)
      .toEqual(expect.arrayContaining([expect.objectContaining({ name: "work_package_id", required: false })]));
    for (const route of ["work-packages", "work-packages/{id}", "projects/{id}/gantt", "projects/{id}/kanban"]) {
      expect(record(record(paths["/project-office/" + route]).get).description).toContain("can_write");
    }
    const patch = record(record(paths["/project-office/work-packages/{id}"]).patch);
    expect(JSON.stringify(patch.requestBody)).toContain("expected_updated_at");
    expect(JSON.stringify(record(patch.responses)["409"])).toContain("PO_WP_CHANGED");
  });

  it("documents the opt-in safeguards for quoted, replenishment and order prices", () => {
    const paths = record(swaggerSpec.paths);
    for (const [route, field] of [
      ["/commandes-fournisseurs/material-purchasing/rfqs/{id}/award", "expectedOffers"],
      ["/replenishment-proposals/{id}/validate", "expected_calculation"],
      ["/commandes", "expected_reference_price"],
    ]) {
      const op = record(record(paths[route]).post);
      expect(JSON.stringify(op.requestBody)).toContain(field);
      expect(record(op.responses)).toHaveProperty("409");
    }
  });

  it("publishes deployment provenance without exposing secrets", () => {
    const serialized = JSON.stringify(swaggerSpec);
    expect(record(swaggerSpec.info)["x-cerp-source-sha256"]).toMatch(/^[0-9a-f]{64}$/);
    expect(swaggerSpec["x-cerp-contract-digest"]).toMatch(/^[0-9a-f]{64}$/);
    expect(serialized).not.toMatch(/JWT_SECRET|DATABASE_URL|CERP_WEBHOOK_SECRET_ENCRYPTION_KEY|whsec_[A-Za-z0-9_-]{32,}/);
  });
});
