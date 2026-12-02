"use client";

/**
 * RSI 面板的短时 GET 去重层。
 *
 * 设置页里 RsiSettingsSection 以及它挂载的 Observation / SkillSkeleton /
 * Improvements / Harness 子面板各自独立取数，首次进入 RSI 时会同时发出十几个
 * GET，其中 /api/rsi/config、/api/rsi、/api/rsi/lineage 被重复请求多次。
 *
 * 用法：在 RSI 组件里 `import { rsiFetch as fetch } from "@/lib/rsi-client-data"`，
 * 组件内的 fetch(...) 调用保持原样。TTL 刻意小于 JOB_POLL_MS，避免影响 job 轮询。
 */
import { createDedupedFetch } from "./deduped-fetch";

export const rsiFetch = createDedupedFetch(1_500);

/** 测试用：清掉进程内缓存，避免不同用例之间串数据。 */
export function clearRsiFetchCache(): void {
	rsiFetch.clear();
}
