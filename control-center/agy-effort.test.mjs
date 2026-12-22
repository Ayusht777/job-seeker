import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import {
  pickModel,
  agentArgv,
  buildFilterShardArgv,
  resolveAgyEffort,
  _setConnectedModelsCacheForTest,
} from "./server.mjs";

const AGY_MODELS = [
  { id: "gemini-4-hydrogen-high", label: "Gemini 4 Hydrogen (High)" },
  { id: "gemini-4-hydrogen-xhigh", label: "Gemini 4 Hydrogen (XHigh)" },
  { id: "gemini-4-hydrogen-medium", label: "Gemini 4 Hydrogen (Medium)" },
  { id: "gemini-4-hydrogen-low", label: "Gemini 4 Hydrogen (Low)" },
];

const FAST_FILTER_ACTION = {
  id: "ops-fast-filter",
  repo: "ops",
  kind: "fastfilter",
  model: "sonnet",
  effort: "low",
};

const DEEP_ACTION = {
  id: "ops-eval-url-ai",
  repo: "ops",
  kind: "claude",
  model: "opus",
  effort: "high",
};

function flagValue(argv, flag) {
  const idx = argv.indexOf(flag);
  return idx >= 0 ? argv[idx + 1] : null;
}

describe("agy model and effort consistency", () => {
  let prevProvider;

  beforeEach(() => {
    prevProvider = process.env.AGENT_PROVIDER;
    process.env.AGENT_PROVIDER = "agy";
    _setConnectedModelsCacheForTest(AGY_MODELS);
  });

  afterEach(() => {
    if (prevProvider === undefined) delete process.env.AGENT_PROVIDER;
    else process.env.AGENT_PROVIDER = prevProvider;
    _setConnectedModelsCacheForTest(null);
  });

  for (const effort of ["low", "medium", "high"]) {
    test(`fast filter with smart model and effort=${effort}`, () => {
      const model = pickModel(FAST_FILTER_ACTION, "smart", effort);
      expect(model).toBe(`gemini-4-hydrogen-${effort}`);
      const argv = buildFilterShardArgv(model, resolveAgyEffort(model, effort));
      expect(flagValue(argv, "--model")).toBe(`gemini-4-hydrogen-${effort}`);
      expect(flagValue(argv, "--effort")).toBe(effort);
    });

    test(`deep action with smart model and effort=${effort}`, () => {
      const model = pickModel(DEEP_ACTION, "smart", effort);
      expect(model).toBe(`gemini-4-hydrogen-${effort}`);
      const argv = agentArgv(DEEP_ACTION, "auto", null, model, {}, effort);
      expect(flagValue(argv, "--model")).toBe(`gemini-4-hydrogen-${effort}`);
      expect(flagValue(argv, "--effort")).toBe(effort);
    });
  }

  test("omits conflicting --effort when explicit model has different suffix", () => {
    const argvDeep = agentArgv(DEEP_ACTION, "auto", null, "gemini-4-hydrogen-medium", {}, "low");
    expect(flagValue(argvDeep, "--model")).toBe("gemini-4-hydrogen-medium");
    expect(flagValue(argvDeep, "--effort")).toBeNull();

    const argvShard = buildFilterShardArgv("gemini-4-hydrogen-medium", "high");
    expect(flagValue(argvShard, "--model")).toBe("gemini-4-hydrogen-medium");
    expect(flagValue(argvShard, "--effort")).toBeNull();
  });
});
