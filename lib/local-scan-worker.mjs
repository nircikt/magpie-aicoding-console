// 本地登录态扫描 worker：把同步 LevelDB 扫描承载到独立线程，主线程事件循环不被阻塞。
// workerData: { origins, configDir, roots, env, deadline, maxTotalBytes }。
// 核心逐文件检查 deadline 与总字节预算；到期/超限带部分结果与 stats 返回，主线程另有 terminate 兜底。
// 错误消息不回传本机路径或原始异常文本，只回失败标记。
import { parentPort, workerData } from "node:worker_threads"
import { scanLocalBrowserSessions } from "./local-browser-accounts.mjs"

try {
  const pages = scanLocalBrowserSessions({
    origins: workerData?.origins ?? [],
    configDir: workerData?.configDir ?? "",
    roots: workerData?.roots ?? null,
    env: workerData?.env ?? {},
    deadline: Number.isFinite(workerData?.deadline) ? workerData.deadline : 0,
    maxTotalBytes: Number.isFinite(workerData?.maxTotalBytes) ? workerData.maxTotalBytes : undefined,
  })
  parentPort.postMessage({ ok: true, pages: [...pages], stats: pages.stats ?? null })
} catch {
  parentPort.postMessage({ ok: false })
}