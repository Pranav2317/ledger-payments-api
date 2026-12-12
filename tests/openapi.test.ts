import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Guards against spec drift: every route registered in src/ must be documented.
describe('openapi.yaml', () => {
  it('documents every route the server registers', () => {
    const spec = readFileSync('openapi.yaml', 'utf8');
    const sources = ['src/app.ts', ...readdirSync('src/routes').map((f) => join('src/routes', f))];
    const routes = sources.flatMap((f) =>
      [...readFileSync(f, 'utf8').matchAll(/app\.(get|post)\('([^']+)'/g)].map((m) => [m[1]!, m[2]!.replace(/:(\w+)/g, '{$1}')] as const),
    );
    expect(routes.length).toBeGreaterThan(10);
    for (const [method, path] of routes) {
      const block = spec.split(/\n  (?=\/)/).find((b) => b.startsWith(`${path}:`));
      expect(block, `${path} missing from openapi.yaml`).toBeDefined();
      expect(block, `${method.toUpperCase()} ${path} missing from openapi.yaml`).toContain(`\n    ${method}:`);
    }
  });
});
