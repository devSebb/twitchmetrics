import { describe, expect, it } from "vitest";
import { serializeJsonLd } from "./json-ld";

describe("serializeJsonLd", () => {
  it("roundtrips an ordinary object", () => {
    const value = {
      "@context": "https://schema.org",
      "@type": "Person",
      name: "Streamer",
      followers: 1234,
      sameAs: ["https://twitch.tv/streamer"],
    };
    expect(JSON.parse(serializeJsonLd(value))).toEqual(value);
  });

  it("roundtrips non-ASCII data exactly", () => {
    const value = { games: ["Pokémon", "ゼルダ", "🎮 Speedrun 🏆"] };
    expect(JSON.parse(serializeJsonLd(value))).toEqual(value);
  });

  it("escapes markup-like data and still roundtrips", () => {
    const name =
      "</script><script>alert(1)</script> <!-- a > b & c \u2028 d \u2029 e";
    const output = serializeJsonLd({ name });

    expect(JSON.parse(output)).toEqual({ name });
    expect(output).not.toMatch(/[<>&]/);
    expect(output.includes("\u2028")).toBe(false);
    expect(output.includes("\u2029")).toBe(false);
  });

  it("returns null for undefined", () => {
    expect(serializeJsonLd(undefined)).toBe("null");
  });
});
