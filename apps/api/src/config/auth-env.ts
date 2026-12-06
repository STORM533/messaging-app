import { z } from "zod";

function appOrigin(value: string) {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return (
    value === url.origin &&
    (url.protocol === "https:" ||
      (url.protocol === "http:" && url.hostname === "localhost"))
  );
}

const signingKey = z
  .string()
  .regex(/^[A-Za-z0-9_-]{43}$/)
  .refine((key) => Buffer.from(key, "base64url").toString("base64url") === key);

const googleEnv = z.object({
  GOOGLE_CLIENT_ID: z.string().trim().min(1),
  GOOGLE_CLIENT_SECRET: z.string().min(1),
  GOOGLE_CALLBACK_URL: z.url().refine((value) => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return appOrigin(url.origin) && value === url.origin + "/auth/callback";
  }),
});

export function loadAuthEnv(source: NodeJS.ProcessEnv) {
  const googleValues = {
    GOOGLE_CLIENT_ID: source.GOOGLE_CLIENT_ID || undefined,
    GOOGLE_CLIENT_SECRET: source.GOOGLE_CLIENT_SECRET || undefined,
    GOOGLE_CALLBACK_URL: source.GOOGLE_CALLBACK_URL || undefined,
  };
  const hasGoogle = Object.values(googleValues).some(Boolean);
  if (!hasGoogle && !source.APP_JWT_KEY && !source.APP_ORIGIN) return undefined;

  const google = hasGoogle ? googleEnv.safeParse(googleValues) : undefined;
  if (google && !google.success) {
    const fields = google.error.issues.map((issue) => issue.path.join("."));
    throw new Error(`Invalid auth environment: ${fields.join(", ")}`);
  }

  const callback = google && new URL(google.data.GOOGLE_CALLBACK_URL);
  const origin = source.APP_ORIGIN || callback?.origin;
  if (
    !origin ||
    !appOrigin(origin) ||
    (callback && callback.origin !== origin)
  ) {
    throw new Error("Invalid auth environment: APP_ORIGIN");
  }
  const key = signingKey.safeParse(source.APP_JWT_KEY);
  if (!key.success) throw new Error("Invalid auth environment: APP_JWT_KEY");

  return {
    origin,
    signingKey: Buffer.from(key.data, "base64url"),
    google: google &&
      callback && {
        clientId: google.data.GOOGLE_CLIENT_ID,
        clientSecret: google.data.GOOGLE_CLIENT_SECRET,
        callback,
      },
  };
}
