import { expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

// Run the real native ONNX binding in Node: Bun 1.3.9 crashes during its N-API
// shutdown after successful inference. No files are downloaded by this check.
const modelPath = process.env.AGENT_CANVAS_KOKORO_MODEL_DIR;
test.skipIf(!modelPath)(
  "real Kokoro synthesizes again after idle model disposal",
  async () => {
    const source = new Bun.Transpiler({ loader: "ts" }).transformSync(
      await Bun.file(`${import.meta.dir}/idle-resource.ts`).text(),
    );
    const resourceModule = `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
    const script = `
    import assert from "node:assert/strict";
    import { KokoroTTS } from "kokoro-js";
    import { env } from "@huggingface/transformers";
    import { IdleResource } from ${JSON.stringify(resourceModule)};
    env.allowRemoteModels = false;
    env.useFSCache = false;
    let loads = 0;
    let disposals = 0;
    const errors = [];
    const samples = [];
    const models = new IdleResource(async () => {
      loads += 1;
      return KokoroTTS.from_pretrained(process.env.AGENT_CANVAS_KOKORO_MODEL_DIR, { device: "cpu", dtype: "fp32" });
    }, async (tts) => {
      await tts.model.dispose();
      disposals += 1;
    }, 20, (error) => errors.push(error));
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      samples.push(await models.use(async (tts) => {
        const audio = await tts.generate("Terminal ready.", { voice: "af_heart" });
        assert.equal(audio.sampling_rate, 24000);
        assert.ok(audio.audio.length > 2400);
        return audio.audio.length;
      }));
      const deadline = Date.now() + 5000;
      while (disposals < attempt && !errors.length && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 25));
      assert.deepEqual(errors, []);
      assert.equal(disposals, attempt);
    }
    assert.equal(loads, 2);
    console.log(JSON.stringify({ loads, disposals, samples }));
  `;
    const result = await promisify(execFile)("node", ["--input-type=module", "--eval", script], {
      timeout: 110_000,
    });
    const evidence = JSON.parse(result.stdout.trim());
    expect(evidence.loads).toBe(2);
    expect(evidence.disposals).toBe(2);
    expect(evidence.samples).toHaveLength(2);
  },
  120000,
);
