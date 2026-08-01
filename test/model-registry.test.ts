import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MODEL_REGISTRY,
  SELECTABLE_BASE_MODELS,
  DEFAULT_WEBUI_MODEL_IDS,
  FAST_MODE_MODEL_IDS,
  resolveModel,
  modelSupportsFastMode,
  modelServiceable,
  modelSupportedByHarness,
  serviceableModelIds,
  modelProviderAvailabilityFor,
  auxiliaryModelFor,
  defaultModelForHarness,
  defaultModelForProvider,
  onlyProvider,
} from "../src/model/pi-models.ts";
import { validateWebTurnModelOptions } from "../src/core/turn-options.ts";

test("every registry model resolves via pi-ai (nothing offered that turns can't serve)", () => {
  for (const m of MODEL_REGISTRY) {
    assert.ok(resolveModel(m.id), `registry model ${m.id} must resolve`);
  }
});

test("picker ⊆ gate: every selectable base model is web-ui-enabled", () => {
  const webui = new Set(DEFAULT_WEBUI_MODEL_IDS);
  for (const m of SELECTABLE_BASE_MODELS) {
    assert.ok(
      webui.has(m.id),
      `${m.id} is offered in the picker but not in the web-ui gate set — this is the drift that 403s`,
    );
  }
});

test("every web-ui-enabled model passes the web-turn model gate (no 403 for an offered model)", () => {
  for (const id of DEFAULT_WEBUI_MODEL_IDS) {
    assert.equal(
      validateWebTurnModelOptions({ model: id }, null),
      null,
      `${id} must not be refused by validateWebTurnModelOptions`,
    );
  }
});

test("regression: gpt-5.6-sol is web-ui-enabled (the reported 403)", () => {
  assert.ok(DEFAULT_WEBUI_MODEL_IDS.includes("gpt-5.6-sol"));
  assert.equal(validateWebTurnModelOptions({ model: "gpt-5.6-sol" }, null), null);
});

test("fireworks registry entries resolve to the fireworks provider with catalog costs", () => {
  for (const id of ["kimi-k2p6", "deepseek-v4-pro", "gpt-oss-20b"]) {
    assert.equal(resolveModel(id)?.provider, "fireworks", `${id} must resolve to the fireworks provider`);
  }
  const kimi = resolveModel("kimi-k2p6")!;
  assert.equal(kimi.id, "kimi-k2p6");
  assert.equal(kimi.name, "Kimi K2.6");
  assert.equal(kimi.contextWindow, 262_000);
  assert.equal(kimi.maxTokens, 131_072);
  assert.deepEqual(kimi.cost, { input: 0.95, output: 4, cacheRead: 0.16, cacheWrite: 0 });
});

test("fireworks base models derive a fireworks auxiliary", () => {
  assert.equal(auxiliaryModelFor("kimi-k2p6"), "gpt-oss-20b");
});

test("fireworks-only deployments default to a fireworks base model", () => {
  assert.equal(defaultModelForHarness("pi", undefined, onlyProvider("fireworks")), "kimi-k2p6");
  assert.equal(defaultModelForProvider("pi", "fireworks"), "kimi-k2p6");
  assert.equal(modelServiceable("kimi-k2p6", onlyProvider("fireworks")), true);
  assert.equal(modelServiceable("claude-opus-5", onlyProvider("fireworks")), false);
});

test("a fireworks-served id with an openai-looking prefix is not codex-compatible", () => {
  assert.equal(modelSupportedByHarness("gpt-oss-20b", "codex"), false);
  assert.equal(modelSupportedByHarness("gpt-oss-20b", "pi"), true);
  assert.equal(modelSupportedByHarness("gpt-5.6-sol", "codex"), true);
});

test("FAST_MODE_MODEL_IDS derives from the registry — the web-ui client reads this, keeps no copy", () => {
  assert.deepEqual(
    [...FAST_MODE_MODEL_IDS].sort(),
    MODEL_REGISTRY.filter((m) => m.fastMode)
      .map((m) => m.id)
      .sort(),
  );
  for (const id of FAST_MODE_MODEL_IDS) assert.equal(modelSupportsFastMode(id), true);
});

test("exposure is provider-key-aware: a model whose provider is unconfigured is not serviceable", () => {
  const noOpenai = { anthropic: true, openai: false, openrouter: false, fireworks: false };
  assert.equal(modelServiceable("gpt-5.6-sol", noOpenai), false);
  assert.equal(modelServiceable("claude-opus-4-8", noOpenai), true);
  assert.deepEqual(serviceableModelIds(["claude-opus-4-8", "gpt-5.6-sol"], noOpenai), ["claude-opus-4-8"]);
});

test("provider-key gating applies only to key-authed harnesses (no over-hiding on CLI-auth harnesses)", () => {
  const noKeys = { anthropic: false, openai: false, openrouter: false, fireworks: false };
  assert.deepEqual(modelProviderAvailabilityFor("pi", noKeys), noKeys);
  assert.deepEqual(modelProviderAvailabilityFor("opencode", noKeys), noKeys);
  assert.deepEqual(
    modelProviderAvailabilityFor("pi", noKeys, { anthropic: false, openai: true, openrouter: true, fireworks: true }),
    {
      anthropic: false,
      openai: true,
      openrouter: true,
      fireworks: true,
    },
  );
  assert.deepEqual(
    modelProviderAvailabilityFor(
      "opencode",
      { anthropic: true, openai: true, openrouter: true, fireworks: true },
      { anthropic: false, openai: false, openrouter: false, fireworks: false },
    ),
    { anthropic: true, openai: true, openrouter: false, fireworks: false },
  );
  assert.deepEqual(modelProviderAvailabilityFor("codex", noKeys), noKeys);
  assert.deepEqual(
    modelProviderAvailabilityFor("codex", { anthropic: false, openai: true, openrouter: false, fireworks: false }),
    {
      anthropic: false,
      openai: true,
      openrouter: false,
      fireworks: false,
    },
  );
  assert.deepEqual(modelProviderAvailabilityFor("claude", noKeys), {
    anthropic: true,
    openai: true,
    openrouter: true,
    fireworks: true,
  });
  assert.deepEqual(modelProviderAvailabilityFor("mock", noKeys), {
    anthropic: true,
    openai: true,
    openrouter: true,
    fireworks: true,
  });
});

test("web-turn gate refuses a keyless model cleanly, accepts it once the provider is configured", () => {
  const noOpenai = { anthropic: true, openai: false, openrouter: false, fireworks: false };
  const refused = validateWebTurnModelOptions({ model: "gpt-5.6-sol" }, null, noOpenai);
  assert.match(refused ?? "", /provider isn't configured/);
  assert.equal(
    validateWebTurnModelOptions({ model: "gpt-5.6-sol" }, null, {
      anthropic: true,
      openai: true,
      openrouter: false,
      fireworks: false,
    }),
    null,
  );
});

test("fast-mode support is registry-driven", () => {
  assert.equal(modelSupportsFastMode("claude-opus-4-8"), true);
  assert.equal(modelSupportsFastMode("gpt-5.6-sol"), false);
  assert.equal(modelSupportsFastMode(undefined), false);
  assert.equal(modelSupportsFastMode("nonexistent-model"), false);
});
