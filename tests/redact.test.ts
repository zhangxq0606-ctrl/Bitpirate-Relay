import assert from "node:assert/strict";
import test from "node:test";
import { redact } from "../src/observability/redact.js";

test("redact masks nested sensitive fields without mutating safe values", () => {
  const input = {
    model: "workbuddy-cn/kimi-k3.2-flash",
    headers: {
      Authorization: "Bearer abc",
      "X-API-Key": "secret-val",
      cookie: "sid=1",
    },
    nested: [{ accessToken: "t1", refresh_token: "t2", ok: true }],
  };
  assert.deepEqual(redact(input), {
    model: "workbuddy-cn/kimi-k3.2-flash",
    headers: {
      Authorization: "[REDACTED]",
      "X-API-Key": "[REDACTED]",
      cookie: "[REDACTED]",
    },
    nested: [{ accessToken: "[REDACTED]", refresh_token: "[REDACTED]", ok: true }],
  });
});
