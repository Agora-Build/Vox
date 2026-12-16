import { readdirSync, readFileSync } from "fs";
import path from "path";

/**
 * Comments blanked out (same length, so line numbers stay right): a
 * "requireAdmin" or "/api/admin" in a comment must not count.
 */
export function blankComments(raw: string): string {
  return raw.replace(/\/\*[^]*?\*\/|\/\/[^\n]*/g, (c) => c.replace(/[^\n]/g, " "));
}

const ROUTE_DECLARATION = /app\.(get|post|put|patch|delete)\(/;

/**
 * Every Core module that declares Express routes and mentions admin routing
 * (`requireAdmin` or an `/api/admin` path) — discovered, not listed, so a new
 * module registering admin routes outside server/routes.ts (as
 * server/post-eval-workers.ts does) is scanned by the route guards
 * automatically. Plugins register through server/plugins/hosts/http.ts under
 * /api/plugins/<id> and are governed separately.
 */
export function adminRouteFiles(root = "server"): string[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
        const src = blankComments(readFileSync(file, "utf8"));
        if (ROUTE_DECLARATION.test(src) && /requireAdmin|\/api\/admin/.test(src)) found.push(file.split(path.sep).join("/"));
      }
    }
  };
  walk(root);
  return found.sort();
}
