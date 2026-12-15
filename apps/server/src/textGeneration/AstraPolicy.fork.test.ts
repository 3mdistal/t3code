import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { CodexSettings, ProviderInstanceId } from "@t3tools/contracts";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as ServerConfig from "../config.ts";
import { AstraPolicy, astraSelection } from "../provider/AstraPolicy.ts";
import { codexRateLimitsToLimits } from "../provider/codexUsageLimits.ts";
import { makeCodexTextGeneration } from "./CodexTextGeneration.ts";

const decodeSettings = Schema.decodeEffect(CodexSettings);

it.effect(
  "pins helper CLI requests and refuses a catalog change instead of using the account default",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "astra-helper-" });
      const binaryPath = writeFakeCli({
        directory: cwd,
        name: "codex",
        source: `
        import { writeFileSync } from "node:fs";
        const args = process.argv.slice(2);
        if (args.includes("mcp")) { console.log("[]"); process.exit(0); }
        if (args.includes("--version")) { console.log("codex-cli 0.177.3"); process.exit(0); }
        const flags = args.join(" ");
        for (const required of ['--model gpt-6.3-astra', 'model_reasoning_effort="high"', 'service_tier="default"', 'agents.enabled=false']) {
          if (!flags.includes(required)) throw Error(required);
        }
        for await (const chunk of process.stdin) {}
        writeFileSync(args[args.indexOf("--output-last-message") + 1], JSON.stringify({title: "Pinned title"}));
      `,
      });
      const selection = astraSelection(ProviderInstanceId.make("codex"));
      const slug = yield* Ref.make(selection.model);
      const quota = yield* Ref.make(
        codexRateLimitsToLimits({
          checkedAt: "1970-01-01T00:00:00.000Z",
          snapshot: {
            limitId: "codex",
            primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 18000 },
            secondary: { usedPercent: 34, windowDurationMins: 10080, resetsAt: 604800 },
          },
        }),
      );
      const service = yield* makeCodexTextGeneration(
        yield* decodeSettings({ binaryPath }),
        undefined,
        Effect.all([Ref.get(slug), Ref.get(quota)]).pipe(
          Effect.map(([model, usageLimits]) => ({
            usageLimits,
            version: "0.177.3",
            models: [
              { slug: model, name: model, isCustom: false, isDefault: true, capabilities: null },
            ],
          })),
        ),
      ).pipe(Effect.provideService(AstraPolicy, selection));
      const generate = service.generateThreadTitle({
        cwd,
        message: "title",
        modelSelection: selection,
      });
      assert.equal((yield* generate).title, "Pinned title");
      yield* Ref.update(quota, (usage) => ({
        ...usage,
        unavailable: { reason: "probeFailed" as const },
      }));
      assert.include((yield* Effect.flip(generate)).detail, "quota");
      yield* Ref.set(slug, "other-default");
      assert.include((yield* Effect.flip(generate)).detail, "pinned Astra model is unavailable");
    }).pipe(
      Effect.provide(
        ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "astra-helper-test-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
);
