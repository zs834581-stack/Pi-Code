import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = async (name) => (await readFile(new URL(name, import.meta.url), "utf8")).replace(/\r\n/g, "\n");
const chats = await read("./ChatsSettingsSection.tsx");
const relay = await read("./RelaySection.tsx");
const sidebar = await read("./SessionSidebar.tsx");

test("通用设置的模型列表改为打开下拉时才取，去掉挂载串行瀑布", () => {
  assert.match(chats, /onPointerDown=\{\(\) => void loadModels\(\)\}/);
  assert.match(chats, /onFocus=\{\(\) => void loadModels\(\)\}/);
  assert.match(chats, /const loadModels = useCallback\(async \(\) => \{/);
  const mountEffect = chats.slice(chats.indexOf("  useEffect(() => {"), chats.indexOf("  }, []);"));
  assert.doesNotMatch(mountEffect, /api\/chat-workspace/);
  assert.doesNotMatch(mountEffect, /api\/models/);
});

test("Relay 轮询与侧栏请求都走短时去重", () => {
  assert.match(relay, /createDedupedFetch\(1_500\)/);
  assert.match(relay, /const fetch = createDedupedFetch/);
  assert.match(sidebar, /createDedupedFetch\(1_500\)/);
  assert.match(sidebar, /const fetch = createDedupedFetch/);
});

test("侧栏详情水合不再强制重扫整份会话目录", () => {
  assert.match(
    sidebar,
    /detailsHydrationTimerRef\.current = setTimeout\(\(\) => \{[\s\S]*?void loadSessions\(false, false\)/,
  );
  assert.doesNotMatch(
    sidebar.slice(sidebar.indexOf("if (isFirst)"), sidebar.indexOf("    } else {")),
    /loadSessions\(false, true\)/,
  );
});
