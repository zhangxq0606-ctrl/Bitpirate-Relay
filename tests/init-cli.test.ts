import assert from "node:assert/strict";
import test from "node:test";
import { parseInitOptions } from "../src/cli/init-cli.js";

test("parseInitOptions parses region, named account, client target, autostart, and yes flags", () => {
  assert.deepEqual(
    parseInitOptions(["--site", "intl", "--account=work", "--client", "all", "--autostart", "-y"]),
    { site: "intl", accountName: "work", client: "all", autostart: true, yes: true, help: false },
  );
  assert.deepEqual(parseInitOptions(["--no-autostart", "--help"]), {
    autostart: false,
    yes: false,
    help: true,
  });
  assert.throws(() => parseInitOptions(["--client", "invalid"]), /Invalid --client/);
  assert.throws(() => parseInitOptions(["--unknown"]), /Unexpected option/);
});
