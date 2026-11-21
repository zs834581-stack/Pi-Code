import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { RUN_SKIP_REASONS } = await jiti.import("./types.ts");
const { forkLocalePlugins } = await jiti.import("../i18n/locale-plugins.ts");

test("every skip reason has a message in every locale", () => {
  for (const plugin of forkLocalePlugins) {
    for (const reason of RUN_SKIP_REASONS) {
      const key = `scheduled.run.skip.${reason}`;
      const text = plugin.messages[key];
      assert.equal(typeof text, "string", `${plugin.id} is missing ${key}`);
      assert.ok((text ?? "").trim().length > 0, `${plugin.id} has an empty ${key}`);
    }
  }
});
