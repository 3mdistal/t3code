import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { ProviderInstanceId, ProviderDriverKind } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as ServerSettings from "../src/serverSettings.ts";
import * as CommandReceiptStore from "../src/orchestration-v2/CommandReceiptStore.ts";
import * as ThreadManagementService from "../src/orchestration-v2/ThreadManagementService.ts";
import { CodexProviderCapabilities } from "../src/orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as DelegatedTaskQuestionReactor from "../src/orchestration-v2/DelegatedTaskQuestionReactor.ts";
import * as EffectOutbox from "../src/orchestration-v2/EffectOutbox.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../src/orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./ProviderReplayHarness.ts";

const instanceId = ProviderInstanceId.make("codex");
export const modelSelection = { instanceId, model: "test-model" };
const database = SqlitePersistence.layerMemory;
const runtime = ProviderReplayHarness.layerWithRegistry(
  { name: "fork-delegated-attention" },
  ProviderAdapterRegistry.layerFromAdapters([
    {
      instanceId,
      driver: ProviderDriverKind.make("codex"),
      getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
      openSession: () => Effect.die("No provider process is used by this fixture"),
    },
  ]),
  { databaseLayer: database, runEffectWorker: false },
);
export const attentionTestLayer = DelegatedTaskQuestionReactor.layer.pipe(
  Layer.provideMerge(
    ThreadManagementService.layer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          runtime,
          ProjectionStore.layer.pipe(
            Layer.provide(NodeCrypto.layerDigest),
            Layer.provide(database),
          ),
          EffectOutbox.layer.pipe(Layer.provide(database)),
          CommandReceiptStore.layer.pipe(Layer.provide(database)),
          ServerSettings.layerTest(),
        ),
      ),
    ),
  ),
);
