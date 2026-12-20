import { afterAll, afterEach, expect, spyOn, test } from "bun:test";
import axios from "axios";

const storage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: () => null, setItem() {}, removeItem() {} },
});
const { defaultConfig } = await import("../src/stores/use-config-store");
const { openMuseInspectWindow, storeGeneratedVideo, pollVideoGenerationTask } = await import("../src/services/api/video");
const config = { ...defaultConfig, model: "muse-video", channels: defaultConfig.channels.map((c) => ({ ...c, apiKey: "offline-test" })) };
const get = spyOn(axios, "get");
const post = spyOn(axios, "post");
const task = { id: "child", status: "processing", account: "child-account", thread_url: "https://muse.ai/thread/child" };
const params = { taskId: task.id, accountId: "main", threadUrl: "https://muse.ai/thread/main" };
const options = () => ({ signal: new AbortController().signal, onProgress() {}, onOpening() {} });

afterEach(() => { get.mockReset(); post.mockReset(); });
afterAll(() => {
    get.mockRestore();
    post.mockRestore();
    if (storage) Object.defineProperty(globalThis, "localStorage", storage);
    else Reflect.deleteProperty(globalThis, "localStorage");
});

test("waits for the selected task and opens only its own thread once", async () => {
    get.mockResolvedValueOnce({ data: { ...task, progress: 15, thread_url: "https://muse.ai/thread/new" } })
        .mockResolvedValueOnce({ data: task });
    post.mockResolvedValueOnce({ data: { ok: true } });
    const progress: number[] = [];
    await openMuseInspectWindow(config, params, { ...options(), onProgress: p => progress.push(p ?? 0) });
    expect(progress).toEqual([15]);
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][1]).toEqual({ task_id: task.id, account_id: task.account, thread_url: task.thread_url });
});

test("cancelling the wait never opens a window or stops generation", async () => {
    get.mockResolvedValueOnce({ data: { ...task, thread_url: "" } });
    const controller = new AbortController();
    const wait = { ...options(), signal: controller.signal, onProgress: () => controller.abort() };
    await expect(openMuseInspectWindow(config, params, wait)).rejects.toThrow();
    expect(post).not.toHaveBeenCalled();
});

test("terminal, missing and mismatched tasks never fall back to the main card", async () => {
    for (const data of [{ status: "failed" }, { status: "cancelled" }, { status: "completed" }, { ...task, id: "main" }]) {
        get.mockResolvedValueOnce({ data });
        await expect(openMuseInspectWindow(config, params, options())).rejects.toThrow();
    }
    expect(post).not.toHaveBeenCalled();
});

test("local Muse video stays playable if browser storage stalls or rejects", async () => {
    const storageApi = await import("../src/services/file-storage");
    const upload = spyOn(storageApi, "uploadMediaFile");
    const url = "http://127.0.0.1:18620/v1/media/test.mp4";
    const blob = new Blob(["test"], { type: "video/mp4" });
    try {
        upload.mockRejectedValueOnce(new Error("quota")).mockImplementationOnce(() => new Promise(() => {}));
        expect((await storeGeneratedVideo({ url, blob })).url).toBe(url);
        expect((await storeGeneratedVideo({ url, blob })).url).toBe(url);
        expect(upload).toHaveBeenCalledTimes(2);
    } finally {
        upload.mockRestore();
    }
}, 8000);

const existing = { id: "task_original", provider: "openai" as const, model: "muse-video" };

test("a completed local task plays before caching and never generates again", async () => {
    const url = "http://127.0.0.1:18620/v1/media/example.mp4";
    get.mockResolvedValueOnce({ data: { ...task, id: existing.id, status: "completed", url } });
    const state = await pollVideoGenerationTask(config, existing, { directPlayback: true, retrieve: true });
    expect(state.status).toBe("completed");
    expect(get).toHaveBeenCalledTimes(1);
    expect(post).not.toHaveBeenCalled();
    if (state.status !== "completed") return;
    get.mockImplementationOnce(() => new Promise(() => {}));
    expect((await storeGeneratedVideo(state.result, () => {})).url).toBe(url);
});

test("a failed recoverable video only calls the original retrieval endpoint on request", async () => {
    const failed = { data: { id: existing.id, status: "failed", recoverable: true } };
    get.mockResolvedValueOnce(failed).mockResolvedValueOnce(failed);
    expect((await pollVideoGenerationTask(config, existing)).status).toBe("failed");
    expect(post).not.toHaveBeenCalled();
    post.mockResolvedValueOnce({ data: { status: "queued" } });
    expect((await pollVideoGenerationTask(config, existing, { retrieve: true })).status).toBe("pending");
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][0]).toEndWith("/videos/task_original/retrieve");
});

test("missing video provider does not query a different channel", async () => {
    const state = await pollVideoGenerationTask(config, { ...existing, model: "gone::muse-video" });
    expect(state.status).toBe("failed");
    expect(get).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
});
