type ValueEventMetadata = Record<string, unknown> | null | undefined;

/** Selects an actor label from the authorized profile join, with legacy fallback. */
export function displayValueEventActor(
  actorName: string | null | undefined,
  actorEmail: string | null | undefined,
  metadata: ValueEventMetadata,
): string {
  const legacyActorName = metadata?.["actor_name"];
  const candidates = [actorName, actorEmail, legacyActorName];

  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }

  return "—";
}
