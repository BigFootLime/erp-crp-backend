import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

const generator = path.resolve(process.cwd(), "scripts/openapi/generate-route-inventory.mjs");
const fixtures: string[] = [];

function fixture(entryBody: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cerp-openapi-route-inventory-"));
  fixtures.push(root);
  fs.mkdirSync(path.join(root, "src/routes"), { recursive: true });
  fs.writeFileSync(path.join(root, "src/routes/v1.routes.ts"), entryBody, "utf8");
  fs.copyFileSync(
    path.resolve(process.cwd(), "src/routes/route-mount-order.ts"),
    path.join(root, "src/routes/route-mount-order.ts"),
  );
  fs.writeFileSync(
    path.join(root, "src/routes/other-helper.ts"),
    'export function mountOrderedRouteGroup(_router: unknown, _mounts: readonly unknown[]) {}\n',
    "utf8",
  );
  fs.writeFileSync(
    path.join(root, "src/routes/specialized.routes.ts"),
    'import { Router } from "express";\nconst router = Router();\nrouter.get("/specialized", (_req, res) => res.json({ specialized: true }));\nexport default router;\n',
    "utf8",
  );
  fs.writeFileSync(
    path.join(root, "src/routes/legacy.routes.ts"),
    'import { Router } from "express";\nconst router = Router();\nrouter.get("/legacy", (_req, res) => res.json({ legacy: true }));\nexport default router;\n',
    "utf8",
  );
  return root;
}

function mountCall(parent: string, mounts: string): string {
  return [
    'import { Router } from "express";',
    'import specializedRoutes from "./specialized.routes";',
    'import legacyRoutes from "./legacy.routes";',
    'import { mountOrderedRouteGroup } from "./route-mount-order";',
    "const router = Router();",
    `mountOrderedRouteGroup(${parent}, ${mounts});`,
    "export default router;",
  ].join("\n");
}

function aliasMountCall(parent: string, mounts: string): string {
  return mountCall(parent, mounts).replace(
    'import { mountOrderedRouteGroup } from "./route-mount-order";',
    'import { mountOrderedRouteGroup as mountRoutes } from "./route-mount-order";',
  ).replace("mountOrderedRouteGroup(", "mountRoutes(");
}

function namespaceMountCall(parent: string, mounts: string): string {
  return mountCall(parent, mounts).replace(
    'import { mountOrderedRouteGroup } from "./route-mount-order";',
    'import * as mountOrder from "./route-mount-order";',
  ).replace("mountOrderedRouteGroup(", "mountOrder.mountOrderedRouteGroup(");
}

function grouped(mounts: string): string {
  return mountCall("router", [
    "[",
    mounts,
    "]",
  ].join("\n"));
}

function run(root: string, args: readonly string[] = []) {
  return spawnSync(process.execPath, [generator, ...args], {
    cwd: root,
    encoding: "utf8",
  });
}

afterEach(() => {
  const temporaryParent = fs.realpathSync(os.tmpdir());
  while (fixtures.length > 0) {
    const candidate = fixtures.pop()!;
    const resolved = fs.realpathSync(candidate);
    if (
      path.relative(temporaryParent, path.dirname(resolved)) !== "" ||
      !path.basename(resolved).startsWith("cerp-openapi-route-inventory-")
    ) {
      throw new Error(`refusing to remove fixture outside its temporary root: ${resolved}`);
    }
    fs.rmSync(resolved, { recursive: true, force: true });
  }
});

describe("OpenAPI ordered-route parser", () => {
  it("keeps the complete checked-in route contract", () => {
    const output = execFileSync(process.execPath, [generator, "--check"], {
      cwd: process.cwd(),
      encoding: "utf8",
    });

    const coverage = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), "docs/http/openapi-route-coverage.json"), "utf8"));
    expect(coverage.discovered_operations).toBeGreaterThanOrEqual(1806);
    expect(coverage.documented_operations).toBe(coverage.discovered_operations);
    expect(coverage.coverage_percent).toBe(100);
    expect(output).toContain(`${coverage.documented_operations} operations`);
  });

  it("accepts literal ordered mounts", () => {
    const root = fixture(grouped([
      '{ prefix: "/shared", router: specializedRoutes },',
      '{ prefix: "/shared", router: legacyRoutes },',
    ].join("\n")));

    const result = run(root);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("4 operations");
  });

  it.each([
    ["named import alias", aliasMountCall("router", '[{ prefix: "/shared", router: specializedRoutes }]')],
    ["namespace import", namespaceMountCall("router", '[{ prefix: "/shared", router: specializedRoutes }]')],
  ])("accepts supported %s helper bindings", (_name, entry) => {
    const root = fixture(entry);
    const result = run(root);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("3 operations");
  });

  it.each([
    ["non-literal mount array", mountCall("router", "mounts"), "mountOrderedRouteGroup requires a literal mount array"],
    ["unresolved parent alias", mountCall("missingRouter", "[]"), "mountOrderedRouteGroup requires a declared Router identifier"],
    ["parent expression", mountCall("Router()", "[]"), "mountOrderedRouteGroup requires a declared Router identifier"],
    ["array spread", grouped("...mounts,"), "has a non-literal ordered mount"],
    ["dynamic prefix", grouped('{ prefix: routePrefix, router: specializedRoutes },'), "ordered mount requires literal prefix and router identifier"],
    ["getter", grouped('{ get prefix() { return "/shared"; }, router: specializedRoutes },'), "has an unsupported ordered mount property"],
    ["computed prefix", grouped('{ ["prefix"]: "/shared", router: specializedRoutes },'), "has an unsupported ordered mount property"],
    ["unresolved router", grouped('{ prefix: "/shared", router: missingRouter },'), "has an unresolved ordered mounted router"],
    ["nested named helper alias", `import { Router } from "express";\nimport specializedRoutes from "./specialized.routes";\nimport { mountOrderedRouteGroup as mountRoutes } from "./route-mount-order";\nconst router = Router();\nif (true) mountRoutes(router, [{ prefix: "/shared", router: specializedRoutes }]);\nexport default router;`, "mountOrderedRouteGroup must be a top-level expression statement"],
    ["captured named helper alias", `${aliasMountCall("router", '[{ prefix: "/shared", router: specializedRoutes }]')}\nconst forward = mountRoutes;\nforward(router, []);`, "mountOrderedRouteGroup import binding may only be invoked directly"],
    ["captured namespace helper alias", `${namespaceMountCall("router", '[{ prefix: "/shared", router: specializedRoutes }]')}\nconst forward = mountOrder.mountOrderedRouteGroup;\nforward(router, []);`, "mountOrderedRouteGroup namespace binding may only be invoked directly"],
    ["destructured namespace helper", `import { Router } from "express";\nimport * as mountOrder from "./route-mount-order";\nconst router = Router();\nconst { mountOrderedRouteGroup: forward } = mountOrder;\nforward(router, []);\nexport default router;`, "mountOrderedRouteGroup namespace binding may only be invoked directly"],
    ["computed namespace helper", `import { Router } from "express";\nimport * as mountOrder from "./route-mount-order";\nconst router = Router();\nmountOrder["mountOrderedRouteGroup"](router, []);\nexport default router;`, "mountOrderedRouteGroup namespace binding may only be invoked directly"],
    ["noncanonical helper module", `import { Router } from "express";\nimport specializedRoutes from "./specialized.routes";\nimport { mountOrderedRouteGroup as mountRoutes } from "./other-helper";\nconst router = Router();\nmountRoutes(router, [{ prefix: "/shared", router: specializedRoutes }]);\nexport default router;`, "mountOrderedRouteGroup must resolve to src/routes/route-mount-order.ts"],
    ["unresolved helper property", `import { Router } from "express";\nconst router = Router();\nconst dynamicHelper = {};\ndynamicHelper.mountOrderedRouteGroup(router, []);\nexport default router;`, "mountOrderedRouteGroup must resolve to the supported route-mount-order helper"],
    ["mutated named helper alias", `${aliasMountCall("router", '[{ prefix: "/shared", router: specializedRoutes }]')}\nmountRoutes = (() => undefined) as never;`, "mountOrderedRouteGroup import binding cannot be reassigned"],
    ["mutated namespace helper alias", `${namespaceMountCall("router", '[{ prefix: "/shared", router: specializedRoutes }]')}\nmountOrder.mountOrderedRouteGroup = (() => undefined) as never;`, "mountOrderedRouteGroup namespace binding cannot be reassigned"],
    ["non-literal namespace mount", namespaceMountCall("router", "mounts"), "mountOrderedRouteGroup requires a literal mount array"],
  ])("rejects %s instead of silently dropping routes", (_name, entry, error) => {
    const root = fixture(entry);
    const result = run(root);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(error);
  });

  it("hashes the consumed ordered-mount helper source", () => {
    const root = fixture(grouped('{ prefix: "/shared", router: specializedRoutes },'));
    const initial = run(root);
    expect(initial.status).toBe(0);
    const initialInventory = fs.readFileSync(path.join(root, "src/swagger/generated-route-inventory.ts"), "utf8");

    fs.appendFileSync(path.join(root, "src/routes/route-mount-order.ts"), "// helper implementation changed\n", "utf8");
    const changed = run(root, ["--check"]);

    expect(changed.status).toBe(1);
    expect(changed.stderr).toContain("generated-route-inventory.ts is stale");
    expect(initialInventory).toContain("GENERATED_ROUTE_SOURCE_SHA256");
  });
});
