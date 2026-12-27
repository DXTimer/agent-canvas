import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);

/** Keep Bun's browser resolver separate from backend modules loaded by bun test. */
export async function buildBrowserFixture(entrypoint: string): Promise<string> {
  return (await buildBrowserFixtureAssets(entrypoint)).script;
}

export async function buildBrowserFixtureAssets(
  entrypoint: string,
): Promise<{ script: string; css: string }> {
  const directory = await mkdtemp(join(tmpdir(), "canvas-browser-fixture-"));
  const output = join(directory, "fixture.js");
  try {
    await execute(
      process.execPath,
      [
        "--eval",
        `
      const result = await Bun.build({
        entrypoints: [process.env.CANVAS_TEST_FIXTURE_ENTRY],
        target: "browser",
        minify: true,
        define: {
          "process.env.NODE_ENV": JSON.stringify("production"),
          "import.meta.env": JSON.stringify({ DEV: false, PROD: true, MODE: "test" }),
        },
      });
      if (!result.success) {
        for (const message of result.logs) console.error(message);
        process.exit(1);
      }
      await Bun.write(process.env.CANVAS_TEST_FIXTURE_OUTPUT, result.outputs.find(output => output.path.endsWith(".js")));
      const css = await Promise.all(result.outputs.filter(output => output.path.endsWith(".css")).map(output => output.text()));
      await Bun.write(process.env.CANVAS_TEST_FIXTURE_OUTPUT + ".css", css.join("\\n"));
    `,
      ],
      {
        env: {
          ...process.env,
          CANVAS_TEST_FIXTURE_ENTRY: entrypoint,
          CANVAS_TEST_FIXTURE_OUTPUT: output,
        },
        timeout: 30_000,
        maxBuffer: 1024 * 1024,
      },
    );
    return { script: await readFile(output, "utf8"), css: await readFile(output + ".css", "utf8") };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
