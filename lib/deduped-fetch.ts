"use client";

/**
 * 面板/轮询共用的短时 GET 去重层。
 *
 * 同一窗口内的相同 GET 只走一次网络；缓存的是响应字节，每次调用返回独立
 * Response（body 只能消费一次）。任何写请求都会清空该实例的快照，保证
 * 保存后的 load() 拿到新数据。
 */
export interface DedupedFetch {
	(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
	clear(): void;
}

interface CachedPayload {
	body: ArrayBuffer;
	status: number;
	statusText: string;
	headers: Headers;
}

interface CachedGet {
	at: number;
	promise: Promise<CachedPayload>;
}

function headersKey(headers: HeadersInit | undefined): string {
	if (headers === undefined) return "";
	const normalized = new Headers(headers);
	return [...normalized.entries()]
		.sort(([left], [right]) => left.localeCompare(right))
		.map(([name, value]) => `${name}:${value}`)
		.join("\n");
}

function requestKey(input: RequestInfo | URL, init?: RequestInit): string {
	const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
	// A GET's response can depend on auth/credentials/headers/cache mode, so the
	// cache key must carry them: caching only by URL served one caller's answer
	// to another with different headers.
	const initHeaders = init?.headers ?? (input instanceof Request ? input.headers : undefined);
	return [
		url,
		`credentials=${init?.credentials ?? ""}`,
		`cache=${init?.cache ?? ""}`,
		`redirect=${init?.redirect ?? ""}`,
		`referrerPolicy=${init?.referrerPolicy ?? ""}`,
		headersKey(initHeaders),
	].join("\n");
}

export function createDedupedFetch(ttlMs: number): DedupedFetch {
	const cache = new Map<string, CachedGet>();

	const deduped = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const method = (init?.method ?? (init?.body !== undefined ? "POST" : "GET")).toUpperCase();
		if (method !== "GET") {
			cache.clear();
			return globalThis.fetch(input, init);
		}

		const key = requestKey(input, init);
		const now = Date.now();
		let cached = cache.get(key);
		if (!cached || now - cached.at >= ttlMs) {
			const promise = globalThis.fetch(input, init).then(async (response) => ({
				body: await response.arrayBuffer(),
				status: response.status,
				statusText: response.statusText,
				headers: response.headers,
			}));
			cached = { at: now, promise };
			cache.set(key, cached);
			// A failed request must not poison the window: the next caller retries.
			void promise.catch(() => {
				if (cache.get(key)?.promise === promise) cache.delete(key);
			});
		}

		const payload = await cached.promise;
		return new Response(payload.body, {
			status: payload.status,
			statusText: payload.statusText,
			headers: payload.headers,
		});
	}) as DedupedFetch;

	deduped.clear = () => cache.clear();
	return deduped;
}
