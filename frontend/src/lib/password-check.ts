// New-password pre-check for /signup and /join. The gateway owns the rules
// (12 characters, 72 bytes, common and breached passwords:
// server/src/security/password.ts); mock mode checks length only.
import { z } from "zod";
import { gatewayEnabled, gatewayRequest } from "@/lib/api";

export const PASSWORD_MIN_CHARS = 12;

const verdictSchema = z.object({
  ok: z.boolean(),
  message: z.string().optional(),
  breach_check: z.string().optional(),
});

export type PasswordVerdict = z.infer<typeof verdictSchema>;

export async function checkNewPassword(
  password: string,
): Promise<PasswordVerdict> {
  if (password.length < PASSWORD_MIN_CHARS) {
    return {
      ok: false,
      message: `Use at least ${PASSWORD_MIN_CHARS} characters.`,
    };
  }
  if (new TextEncoder().encode(password).length > 72) {
    return { ok: false, message: "Use at most 72 bytes (fewer characters)." };
  }
  if (!gatewayEnabled()) return { ok: true };
  const data = await gatewayRequest<unknown>("/password-check", {
    method: "POST",
    auth: "none",
    body: { password },
  });
  return verdictSchema.parse(data);
}
