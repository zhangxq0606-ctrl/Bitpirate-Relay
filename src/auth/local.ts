import { timingSafeEqual } from "node:crypto";

export function isAuthorized(authorization: string | undefined, expectedApiKey: string): boolean {
  if (!authorization?.startsWith("Bearer ")) {
    return false;
  }

  const supplied = Buffer.from(authorization.slice("Bearer ".length));
  const expected = Buffer.from(expectedApiKey);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}
