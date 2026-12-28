import assert from "node:assert/strict";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { obj } from "@earendil-works/pi-schema";
import { createRegistry, defineExtension, defineTool, Harness, MemoryStorage, ToolResultEntry } from "@earendil-works/pi-durable";
import { createCoordinatorExtension } from "../coordinator.mjs";

test("coordinator delegates once to an isolated mapper conversation", async () => {
  const context = BACKGROUND_CONTEXT;
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const model = { provider: "faux", modelId: faux.getModel().id };
  const job = {
    jobId: "fixture-one",
    target: "https://fixture.example/",
    scope: "current account",
    caseIds: ["home.route"],
  };
  let mapperWrites = 0;
  const mapper = defineExtension({
    name: "fixture-mapper",
    tools: [defineTool({
      name: "record_map_presence",
      description: "Fixture mapper database write",
      parameters: obj({}),
      execute: async () => {
        mapperWrites += 1;
        return { output: [{ type: "text", text: '{"claimStanding":"candidate","checkMap":0}' }] };
      },
    })],
  });
  const coordinator = createCoordinatorExtension({
    mapperExtensions: [mapper],
    mapperModel: model,
  });
  const registry = createRegistry();
  registry.install(mapper);
  registry.install(coordinator);
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("delegate_mapping", job)], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxToolCall("record_map_presence", {})], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxText("Mapper wrote a candidate claim; workflow remains open.")]),
    fauxAssistantMessage([fauxText("Coordinator received the mapper report.")]),
  ]);
  const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
  try {
    const root = await harness.root(context, {
      agent: { model, extensions: [coordinator], instructions: "Delegate the fixture job." },
    });
    const request = { type: "input", content: "Map the fixture.", requestId: "fixture-one" };
    const settled = await (await root.submit(request, context)).wait(context);
    assert.equal(settled.status, "done");
    assert.equal(mapperWrites, 1);
    const entries = await root.entries({}, 100, undefined, context);
    const result = entries.items.find((entry) => ToolResultEntry.is(entry)
      && entry.model?.[0]?.toolName === "delegate_mapping");
    assert.ok(result, "root should receive a mapper tool result");
    const payload = JSON.parse(result.model[0].content.find((part) => part.type === "text").text);
    assert.equal(payload.jobId, job.jobId);
    assert.equal(payload.status, "done");
    assert.match(payload.report, /candidate claim/);
    assert.ok(payload.mapperConversationId);
    assert.notEqual(payload.mapperConversationId, root.id);
    await (await root.submit(request, context)).wait(context);
    assert.equal(mapperWrites, 1, "same request ID must not spawn a second mapper");
  } finally {
    await harness.close(context);
  }
});
