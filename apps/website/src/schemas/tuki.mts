// The schema of tuki.json and tuki.jsonc. scripts/schemas.mjs writes it to
// public/schemas/tuki.json, which the Tuki CLI also embeds to validate configuration
// files, so run `pnpm schemas:generate` after changing it.
import { z } from 'zod';

// Keep in sync with TARGETS in crates/tuki-cli/src/release.rs.
export const targets = [
    'aarch64-apple-darwin',
    'x86_64-apple-darwin',
    'aarch64-unknown-linux-gnu',
    'x86_64-unknown-linux-gnu',
    'x86_64-pc-windows-msvc',
] as const;

const path = z.string().min(1);

const flag = (description: string) => z.boolean().optional().describe(description);

const runtime = z
    .strictObject({
        sloppyImports: flag(
            'Resolve missing relative imports to .ts, .js, .mts or .mjs files and index files, like --sloppy-imports.',
        ),
        tsconfigPath: path
            .optional()
            .describe(
                'The project file to read JSX options from, relative to this file, like --tsconfig-path.',
            ),
        enableSourceMaps: flag(
            'true applies linked source maps in node_modules and generated code too, like --enable-source-maps. false ignores sourceMappingURL comments, like --no-enable-source-maps.',
        ),
        jitless: flag(
            'Execute with the interpreter instead of the optimizing JIT, like --jitless.',
        ),
        exposeGc: flag('Expose the synchronous global gc() function, like --expose-gc.'),
        noWarnings: flag('Suppress default warning output, like --no-warnings.'),
        traceWarnings: flag('Print warning stack traces, like --trace-warnings.'),
        noDeprecation: flag('Suppress deprecation warnings, like --no-deprecation.'),
        throwDeprecation: flag(
            'Turn deprecation warnings into exceptions, like --throw-deprecation.',
        ),
        traceDeprecation: flag('Print deprecation warning stack traces, like --trace-deprecation.'),
        pendingDeprecation: flag('Emit pending deprecation warnings, like --pending-deprecation.'),
    })
    .describe('Settings for running scripts. Command-line flags take precedence.');

const compile = z
    .strictObject({
        entrypoint: path.optional().describe('The module the executable runs.'),
        output: path.optional().describe('The path of the executable to write.'),
        target: z
            .enum(targets)
            .optional()
            .describe('The platform to build for. Defaults to the current platform.'),
        include: z
            .array(path)
            .optional()
            .describe(
                'Files, directories and glob patterns to embed in addition to the modules the entrypoint loads.',
            ),
        exclude: z
            .array(path)
            .optional()
            .describe(
                'Files, directories and glob patterns to leave out of include and of copied packages.',
            ),
        assets: z
            .union([z.array(path), z.record(z.string(), path)])
            .optional()
            .describe(
                'Files for node:sea. An array of paths, directories or glob patterns uses their paths as keys. An object maps keys to paths.',
            ),
    })
    .describe(
        'Settings for tuki compile. Paths are relative to this file. Command-line options take precedence.',
    );

const scope = z.union([z.boolean(), z.array(path)]);
const rule = z.union([
    z.boolean(),
    z.array(path),
    z.strictObject({ allow: scope.optional(), deny: scope.optional() }),
]);
const permissions = z.strictObject({
    prompt: z.boolean().optional(),
    allowAll: z.boolean().optional(),
    denyAll: z.boolean().optional(),
    read: rule.optional(),
    write: rule.optional(),
    net: rule.optional(),
    env: rule.optional(),
    run: rule.optional(),
    sys: rule.optional(),
    ffi: rule.optional(),
    addons: rule.optional(),
    worker: rule.optional(),
    import: rule.optional(),
    inspector: rule.optional(),
});

export const config = z
    .strictObject({
        $schema: z.string().optional().describe('The JSON schema of this file.'),
        runtime: runtime.optional(),
        permissions: permissions.optional(),
        compile: compile.optional(),
    })
    .meta({
        $id: 'https://tuki.js.org/schemas/tuki.json',
        title: 'Tuki configuration',
        description:
            'Runtime and compilation settings for Tuki, read from tuki.json or tuki.jsonc.',
    });

export type Config = z.infer<typeof config>;
