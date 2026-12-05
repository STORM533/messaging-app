export const authCookieOptions = {
  path: "/",
  httpOnly: true,
  secure: true,
  sameSite: "lax",
} as const;

export function readCookie(header: string | undefined, name: string) {
  const values = header
    ?.split(";")
    .map((cookie) => cookie.trim())
    .filter((cookie) => cookie.startsWith(`${name}=`));
  if (values?.length !== 1) return undefined;
  return values[0]?.slice(name.length + 1);
}
