import { afterEach, describe, expect, it, vi } from "vitest";

async function loadWith(value: string | undefined) {
  vi.resetModules();
  if (value === undefined) {
    vi.stubEnv("NEXT_PUBLIC_TALENT_MANAGERS_ENABLED", "");
  } else {
    vi.stubEnv("NEXT_PUBLIC_TALENT_MANAGERS_ENABLED", value);
  }
  return import("./features");
}

afterEach(() => vi.unstubAllEnvs());

describe("talent manager switch", () => {
  it('is off unless the setting is exactly "true"', async () => {
    for (const value of [undefined, "", "false", "TRUE", "1", "yes", " true"]) {
      const features = await loadWith(value);
      expect(features.TALENT_MANAGERS_ENABLED, String(value)).toBe(false);
    }
    expect((await loadWith("true")).TALENT_MANAGERS_ENABLED).toBe(true);
  });

  it("only offers the creator role while it is off", async () => {
    const off = await loadWith(undefined);
    expect(off.isSelectableRole("creator")).toBe(true);
    expect(off.isSelectableRole("talent_manager")).toBe(false);

    const on = await loadWith("true");
    expect(on.isSelectableRole("creator")).toBe(true);
    expect(on.isSelectableRole("talent_manager")).toBe(true);
  });
});
