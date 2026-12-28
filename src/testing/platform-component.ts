import path from "node:path";
import { fileURLToPath } from "node:url";

const componentDir = path.dirname(fileURLToPath(import.meta.resolve("@jive-sh/workflow-platform/component/schema.ts")));

/** The workflow platform's own Convex component, by module path as convex-test takes it: a test runs what an organization installs. */
export const componentModules = Object.fromEntries(
  [...new Bun.Glob("**/*.ts").scanSync(componentDir)]
    .filter((file) => !file.endsWith(".test.ts"))
    .map((file) => [`./${file}`, () => import(path.join(componentDir, file))]),
);
