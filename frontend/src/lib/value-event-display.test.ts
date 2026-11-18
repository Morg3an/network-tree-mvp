import { describe, expect, it } from "vitest";
import { displayValueEventActor } from "./value-event-display";

describe("displayValueEventActor", () => {
  it("prefers the actor profile's full name", () => {
    expect(
      displayValueEventActor("Ada Lovelace", "ada@example.com", {
        actor_name: "Legacy actor",
      }),
    ).toBe("Ada Lovelace");
  });

  it("falls back to the actor profile's email", () => {
    expect(displayValueEventActor(null, "ada@example.com", null)).toBe(
      "ada@example.com",
    );
  });
});
