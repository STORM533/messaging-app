import { z } from "zod";

const authEnv = z.object({
  GOOGLE_CLIENT_ID: z.string().trim().min(1),
  GOOGLE_CLIENT_SECRET: z.string().min(1),
  GOOGLE_CALLBACK_URL: z.url().refine((value) => {
    if (!URL.canParse(value)) return false;
    const callback = new URL(value);
    return (
      value === `${callback.origin}/auth/callback` &&
      (callback.protocol === "https:" ||
        (callback.protocol === "http:" && callback.hostname === "localhost"))
    );
  }),
  APP_JWT_KEY: z
    .string()
    .regex(/^[A-Za-z0-9_-]{43}$/)
    .refine(
      (key) => Buffer.from(key, "base64url").toString("base64url") === key,
    ),
});

export function loadAuthEnv(source: NodeJS.ProcessEnv) {
  const values = {
    GOOGLE_CLIENT_ID: source.GOOGLE_CLIENT_ID || undefined,
    GOOGLE_CLIENT_SECRET: source.GOOGLE_CLIENT_SECRET || undefined,
    GOOGLE_CALLBACK_URL: source.GOOGLE_CALLBACK_URL || undefined,
    APP_JWT_KEY: source.APP_JWT_KEY || undefined,
  };
  if (Object.values(values).every((value) => value === undefined))
    return undefined;

  const result = authEnv.safeParse(values);
  if (!result.success) {
    const fields = result.error.issues.map((issue) => issue.path.join("."));
    throw new Error(`Invalid auth environment: ${fields.join(", ")}`);
  }

  const {
    GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET,
    GOOGLE_CALLBACK_URL,
    APP_JWT_KEY,
  } = result.data;
  return {
    clientId: GOOGLE_CLIENT_ID,
    clientSecret: GOOGLE_CLIENT_SECRET,
    callback: new URL(GOOGLE_CALLBACK_URL),
    signingKey: Buffer.from(APP_JWT_KEY, "base64url"),
  };
}
