import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('rewrites module specifiers in emitted JavaScript and declarations', () => {
  const cases = {
    'entry.js': [
      ["// Re-export from './comment'", "// Re-export from './comment'"],
      ["/* import('./comment') */", "/* import('./comment') */"],
      ['const text = "from \'./text\'";', 'const text = "from \'./text\'";'],
      [
        'const template = `import("./text")`;',
        'const template = `import("./text")`;',
      ],
      [
        "import /* side effect */ './init';",
        "import /* side effect */ './init.js';",
      ],
      [
        'import { value } from "./value";',
        'import { value } from "./value.js";',
      ],
      [
        "export { value } from './value';",
        "export { value } from './value.js';",
      ],
      ["export * from '../other';", "export * from '../other.js';"],
      ["const lazy = import('./lazy');", "const lazy = import('./lazy.js');"],
      ['const relative = import(path);', 'const relative = import(path);'],
      ["import 'package/subpath';", "import 'package/subpath';"],
      ["import './present.js';", "import './present.js';"],
    ],
    'entry.d.ts': [
      ["import './ambient';", "import './ambient.js';"],
      [
        "import type { Value } from './value';",
        "import type { Value } from './value.js';",
      ],
      [
        "export type { Value } from './value';",
        "export type { Value } from './value.js';",
      ],
      [
        "export type Lazy = import('./lazy').Lazy;",
        "export type Lazy = import('./lazy.js').Lazy;",
      ],
    ],
  };
  const dir = mkdtempSync(join(tmpdir(), 'syncular-esm-'));
  try {
    for (const [file, lines] of Object.entries(cases)) {
      writeFileSync(
        join(dir, file),
        lines.map(([source]) => source).join('\n'),
      );
    }
    for (let pass = 0; pass < 2; pass++) {
      const result = Bun.spawnSync([
        'node',
        join(import.meta.dir, 'fix-esm-extensions.mjs'),
        dir,
      ]);
      expect(result.stderr.toString()).toBe('');
      expect(result.exitCode).toBe(0);
      for (const [file, lines] of Object.entries(cases)) {
        expect(readFileSync(join(dir, file), 'utf8')).toBe(
          lines.map(([, expected]) => expected).join('\n'),
        );
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
