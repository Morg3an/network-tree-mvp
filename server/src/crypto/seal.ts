import { constants, createHash, createPrivateKey, createPublicKey, privateDecrypt, publicEncrypt, type KeyObject } from "node:crypto";

/**
 * Invitation-token sealing (decision D4). The gateway encrypts the raw token
 * with the worker's RSA public key before it is queued; only the worker holds
 * the private key. RSA-OAEP with SHA-256, keys ≥ 3072 bits.
 *
 * Keys are configured as PEM or as base64 DER (SPKI public; PKCS#8 or PKCS#1 private):
 *   openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 -out invite-seal.pem
 *   openssl pkey -in invite-seal.pem -pubout -outform DER | base64 -w0          # INVITE_SEAL_PUBLIC_KEY (gateway)
 *   openssl pkcs8 -topk8 -nocrypt -in invite-seal.pem -outform DER | base64 -w0 # INVITE_SEAL_PRIVATE_KEY (worker only)
 */
export const MIN_SEAL_KEY_BITS = 3072;

const OAEP = { padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" } as const;

function checkRsa(key: KeyObject): KeyObject {
  const bits = key.asymmetricKeyDetails?.modulusLength ?? 0;
  if (key.asymmetricKeyType !== "rsa" || bits < MIN_SEAL_KEY_BITS) {
    throw new Error(`must be an RSA key of at least ${MIN_SEAL_KEY_BITS} bits`);
  }
  return key;
}

const isPem = (v: string) => v.trimStart().startsWith("-----BEGIN");
const der = (v: string) => Buffer.from(v.replace(/\s+/g, ""), "base64");

export function parseSealPublicKey(value: string): KeyObject {
  // createPublicKey() silently derives a public key from a PRIVATE PEM; refuse
  // it, or a mis-pasted private key would put the worker's secret on the gateway.
  if (isPem(value) && !/^-----BEGIN (RSA )?PUBLIC KEY-----/.test(value.trimStart())) {
    throw new Error("must be a public key (SPKI); the private half belongs to the worker only");
  }
  const key = isPem(value)
    ? createPublicKey(value)
    : createPublicKey({ key: der(value), format: "der", type: "spki" });
  return checkRsa(key);
}

export function parseSealPrivateKey(value: string): KeyObject {
  if (isPem(value)) return checkRsa(createPrivateKey(value));
  // OpenSSL 3.x `openssl pkey -outform DER` writes RSA keys as PKCS#1, not
  // PKCS#8 (verified on 3.5.9) — accept both DER encodings.
  const bytes = der(value);
  let key: KeyObject;
  try {
    key = createPrivateKey({ key: bytes, format: "der", type: "pkcs8" });
  } catch {
    key = createPrivateKey({ key: bytes, format: "der", type: "pkcs1" });
  }
  return checkRsa(key);
}

/** base64 ciphertext of `secret` for the holder of the private key. */
export function seal(publicKey: KeyObject, secret: string): string {
  return publicEncrypt({ key: publicKey, ...OAEP }, Buffer.from(secret, "utf8")).toString("base64");
}

export function unseal(privateKey: KeyObject, sealed: string): string {
  return privateDecrypt({ key: privateKey, ...OAEP }, Buffer.from(sealed, "base64")).toString("utf8");
}

/** Same digest create_invitation stores: sha256 hex of the (trimmed) token. */
export function tokenHash(token: string): string {
  return createHash("sha256").update(token.trim(), "utf8").digest("hex");
}
