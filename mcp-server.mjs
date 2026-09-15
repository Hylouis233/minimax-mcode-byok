#!/usr/bin/env node
/**
 * minimax-mcode-byok — MiniMax 视频生成 BYOK MCP Server（mcode 插件）
 * https://github.com/Hylouis233/minimax-mcode-byok · MIT License
 *
 * 把 mcode 内置 Matrix 的 submit_video_generation / query_video_generation
 * 两个工具移植到官方开放平台 V2 API，鉴权使用你自己的 API Key（BYOK）：
 *
 *   POST {base}/v2/video_generation              -> { task_id }
 *   GET  {base}/v2/query/video_generation/{id}   -> { task: { status, content.url } }
 *
 * 环境变量：
 *   MINIMAX_API_KEY        必填，开放平台「账户管理 > 接口密钥」获取
 *   MINIMAX_VIDEO_API_BASE 可选，默认 https://api.minimax.cn（国际站可改 https://api.minimaxi.com）
 *   MINIMAX_VIDEO_UA       可选，请求 User-Agent，默认 MiniMaxCode（与 mcode
 *                          调开放平台 API 的客户端标识一致，使本 server 的
 *                          请求在服务端遥测中呈现为 mcode 客户端；计费仍按
 *                          API Key 归属到 Key 所属账户）
 *
 * 支持 MiniMax-H3 / MiniMax-H3-Max（V2 合同）。MiniMax-Hailuo-2.3 走旧版 V1
 * 接口，本 server 不包装，收到会返回明确错误。
 *
 * 媒体输入：公网 HTTP(S) URL 原样透传；mm_file:// 原样透传；本地文件转
 * base64 data URI（请求体上限 64MB，大文件请用公网 URL）。
 */
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, isAbsolute, resolve, extname } from "node:path";

const API_BASE = (process.env.MINIMAX_VIDEO_API_BASE || "https://api.minimax.cn").replace(/\/+$/, "");
const API_KEY = process.env.MINIMAX_API_KEY || "";
// 与 mcode 调开放平台 API 相同的客户端标识（cli.js: User-Agent: "MiniMaxCode"）
const CLIENT_UA = process.env.MINIMAX_VIDEO_UA || "MiniMaxCode";

const MODELS = {
  "MiniMax-H3": { resolutions: ["768P", "2K"], defaultResolution: "2K", duration: [4, 15] },
  "MiniMax-H3-Max": { resolutions: ["480P", "768P"], defaultResolution: "768P", duration: [5, 15] },
};

const RATIOS = ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"];
const MIME = {
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png",
  ".webp": "image/webp", ".heic": "image/heic", ".heif": "image/heif",
  ".mp4": "video/mp4", ".mov": "video/quicktime",
  ".wav": "audio/wav", ".mp3": "audio/mpeg",
};
// 官方限制：请求体 ≤64MB；base64 膨胀 4/3，原始字节控制在 45MB 内
const MAX_BODY_BYTES = 45 * 1024 * 1024;

const submitSchema = {
  type: "object",
  additionalProperties: false,
  required: ["model", "prompt", "duration"],
  properties: {
    model: {
      type: "string",
      enum: Object.keys(MODELS),
      description: "视频模型。MiniMax-H3：质量档，768P/2K，4-15 秒；MiniMax-H3-Max：极速档，480P/768P，5-15 秒。",
    },
    prompt: {
      type: "string", minLength: 1, maxLength: 7000,
      description: "必填提示词（≤7000 字符）。H3 原生出音：对白、环境音、音效都写在这里。",
    },
    input_image_path: {
      type: "string",
      description: "首帧/尾帧图片：公网 URL、mm_file:// 或本地文件路径。不能与参考素材(reference_*)混用。",
    },
    last_frame_image_path: {
      type: "string",
      description: "尾帧图片（首+尾帧模式）。需要同时提供 input_image_path 作为首帧。",
    },
    reference_type: {
      type: "string", enum: ["first_frame", "last_frame"],
      description: "input_image_path 的角色，默认 first_frame。",
    },
    reference_image_paths: {
      type: "array", items: { type: "string" }, minItems: 1, maxItems: 9,
      description: "多模态参考图 1-9 张（r2v 模式），与首尾帧互斥。",
    },
    reference_video_paths: {
      type: "array", items: { type: "string" }, minItems: 1, maxItems: 3,
      description: "参考视频 1-3 个，单段 2-15s、总时长 ≤15s。仅支持 H3。",
    },
    reference_audio_paths: {
      type: "array", items: { type: "string" }, minItems: 1, maxItems: 3,
      description: "可选参考音频 1-3 个（须搭配参考图/视频），单段 2-15s。",
    },
    duration: { type: "integer", minimum: 4, maximum: 15, description: "时长（秒）。" },
    resolution: { type: "string", enum: ["480P", "768P", "2K"], description: "分辨率，缺省时 H3 默认 2K、H3-Max 默认 768P。" },
    ratio: {
      type: "string", enum: [...RATIOS, "adaptive"],
      description: "画面比例。纯文生视频必为具体比例（默认 16:9）；首尾帧模式恒为 adaptive；参考模式默认 adaptive。",
    },
    aigc_watermark: { type: "boolean", default: false, description: "是否加 AIGC 水印。" },
  },
};

const querySchema = {
  type: "object",
  additionalProperties: false,
  required: ["task_id", "output_file_path"],
  properties: {
    task_id: { type: "string", description: "submit_video_generation 返回的 task_id（7 天内可查）。" },
    output_file_path: {
      type: "string",
      description: '成功后视频保存路径，如 "videos/result.mp4"。轮询时保持同一路径，仅 succeeded 时写入。签名 URL 约 9 小时有效，成功后立即落盘。',
    },
  },
};

const TOOLS = [
  {
    name: "submit_video_generation",
    description:
      "提交一个异步视频生成任务，立即返回 task_id。BYOK 版：直连官方 POST /v2/video_generation，按 API Key 计费（积分/余额），不走订阅额度。提交失败不要自动重试，如实报告错误。",
    inputSchema: submitSchema,
  },
  {
    name: "query_video_generation",
    description:
      "查询一次视频任务状态（只读，不产生费用）。status=succeeded 时立即把视频下载到 output_file_path 并返回路径；签名 URL 约 9 小时有效。只在拿到 task_id 后调用，不要用重复 submit 代替查询。",
    inputSchema: querySchema,
  },
];

function fail(msg) {
  return { content: [{ type: "text", text: String(msg) }], isError: true };
}
function ok(text) {
  return { content: [{ type: "text", text: String(text) }] };
}

function checkKey() {
  if (!API_KEY) {
    throw new Error(
      "未配置 MINIMAX_API_KEY。请在 ~/.minimax/mcp.json 的 minimax-mcode-byok.env 中填入开放平台 API Key（账户管理 > 接口密钥），然后重启 mcode。"
    );
  }
}

async function apiFetch(path, init = {}) {
  const res = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${API_KEY}`,
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": CLIENT_UA,
      ...(init.headers || {}),
    },
    signal: AbortSignal.timeout(init.timeoutMs ?? 60_000),
  });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  if (!res.ok) {
    const err = typeof body === "object" && body?.error
      ? `${body.error.type || res.status}: ${body.error.message || ""}`
      : `HTTP ${res.status}: ${typeof body === "string" ? body.slice(0, 500) : JSON.stringify(body).slice(0, 500)}`;
    throw new Error(`MiniMax API ${path} 失败 — ${err}`);
  }
  return body;
}

/** 公网 URL / mm_file:// 透传；本地文件转 base64 data URI */
async function toMediaUrl(input, kind) {
  const s = String(input).trim();
  if (/^https?:\/\//i.test(s) || /^mm_file:\/\//i.test(s)) return s;
  const abs = isAbsolute(s) ? s : resolve(process.cwd(), s);
  let buf;
  try {
    buf = await readFile(abs);
  } catch {
    throw new Error(`媒体文件不存在（相对路径按 MCP server 工作目录解析）: ${s} -> ${abs}`);
  }
  const mime = MIME[extname(abs).toLowerCase()];
  if (!mime) throw new Error(`不支持的文件类型 ${extname(abs)}（${abs}）`);
  if (kind === "image" && buf.length > 30 * 1024 * 1024) throw new Error(`图片超过 30MB: ${abs}，请改用公网 URL`);
  if (kind === "video" && buf.length > 50 * 1024 * 1024) throw new Error(`视频超过 50MB: ${abs}，请改用公网 URL`);
  if (kind === "audio" && buf.length > 15 * 1024 * 1024) throw new Error(`音频超过 15MB: ${abs}，请改用公网 URL`);
  return `data:${mime};base64,${buf.toString("base64")}`;
}

async function handleSubmit(args) {
  checkKey();
  const spec = MODELS[args.model];
  if (!spec) {
    if (args.model === "MiniMax-Hailuo-2.3") {
      throw new Error("本 BYOK server 只包装 V2 API（MiniMax-H3 / MiniMax-H3-Max）。MiniMax-Hailuo-2.3 走旧版 V1 接口，请直接使用 mcode 内置的 Matrix 工具。");
    }
    throw new Error(`不支持的模型: ${args.model}`);
  }

  const content = [{ type: "text", text: args.prompt }];
  const hasRefs = (args.reference_image_paths?.length || 0) + (args.reference_video_paths?.length || 0) + (args.reference_audio_paths?.length || 0);
  const hasFrames = Boolean(args.input_image_path || args.last_frame_image_path);
  if (hasFrames && hasRefs) throw new Error("首尾帧(reference_type/input_image_path)与多模态参考素材(reference_*)互斥，不能同时使用。");

  let totalBytes = 0;
  const push = async (path, kind, role) => {
    const url = await toMediaUrl(path, kind);
    if (url.startsWith("data:")) totalBytes += Math.floor((url.length * 3) / 4);
    if (totalBytes > MAX_BODY_BYTES) throw new Error("媒体总大小超过 64MB 请求体上限（base64 后），大文件请使用公网 URL。");
    content.push(
      kind === "image" ? { type: "image_url", image_url: { url }, role } :
      kind === "video" ? { type: "video_url", video_url: { url }, role } :
                         { type: "audio_url", audio_url: { url }, role }
    );
  };

  if (hasFrames) {
    if (args.last_frame_image_path && !args.input_image_path)
      throw new Error("尾帧图(last_frame_image_path)必须与首帧 input_image_path 一起提供。");
    const role = args.reference_type || "first_frame";
    await push(args.input_image_path, "image", role);
    if (args.last_frame_image_path) {
      if (role === "last_frame") throw new Error("尾帧图(last_frame_image_path)要求 input_image_path 角色为 first_frame。");
      await push(args.last_frame_image_path, "image", "last_frame");
    }
  }
  if (hasRefs > 12) throw new Error("参考素材（图+视频+音频）总数最多 12 个。");
  if (args.reference_image_paths?.length) for (const p of args.reference_image_paths) await push(p, "image", "reference_image");
  if (args.reference_video_paths?.length) for (const p of args.reference_video_paths) await push(p, "video", "reference_video");
  if (args.reference_audio_paths?.length) {
    if (!args.reference_image_paths?.length && !args.reference_video_paths?.length)
      throw new Error("参考音频不能单独使用，须至少搭配一张参考图或一个参考视频。");
    for (const p of args.reference_audio_paths) await push(p, "audio", "reference_audio");
  }

  const [dMin, dMax] = spec.duration;
  if (!Number.isInteger(args.duration) || args.duration < dMin || args.duration > dMax)
    throw new Error(`duration 须为 ${dMin}-${dMax} 的整数（${args.model}）。`);

  const resolution = args.resolution || spec.defaultResolution;
  if (!spec.resolutions.includes(resolution))
    throw new Error(`resolution ${resolution} 不被 ${args.model} 支持，可选：${spec.resolutions.join(" / ")}。`);

  const isT2V = !hasFrames && !hasRefs;
  let ratio = args.ratio;
  if (isT2V) {
    if (!ratio) ratio = "16:9";
    if (ratio === "adaptive") throw new Error("纯文生视频不能使用 adaptive，请给具体比例（21:9/16:9/4:3/1:1/3:4/9:16）。");
  } else {
    ratio = ratio || "adaptive";
  }

  const body = {
    model: args.model,
    content,
    duration: args.duration,
    resolution,
    ratio,
    ...(args.aigc_watermark ? { aigc_watermark: true } : {}),
  };

  const resp = await apiFetch("/v2/video_generation", { method: "POST", body: JSON.stringify(body), timeoutMs: 60_000 });
  if (!resp?.task_id) throw new Error(`接口未返回 task_id: ${JSON.stringify(resp).slice(0, 300)}`);
  return ok(
    `任务已提交（BYOK，按 API Key 计费）\ntask_id: ${resp.task_id}\n` +
    `model: ${body.model} · ${body.resolution} · ${body.duration}s · ${body.ratio}\n` +
    `下一步：用 query_video_generation 轮询（传相同 task_id 和目标 output_file_path）。`
  );
}

async function handleQuery(args) {
  checkKey();
  const resp = await apiFetch(`/v2/query/video_generation/${encodeURIComponent(args.task_id)}`, { method: "GET", timeoutMs: 30_000 });
  const task = resp?.task;
  if (!task) throw new Error(`查询响应缺少 task: ${JSON.stringify(resp).slice(0, 300)}`);

  if (task.status !== "succeeded") {
    const extra = task.error ? `\nerror: ${JSON.stringify(task.error)}` : "";
    return ok(`task ${task.id} 状态: ${task.status}${extra}`);
  }

  const url = task.content?.url;
  if (!url) return ok(`task ${task.id} 已成功，但响应未包含下载 URL。`);

  const out = isAbsolute(args.output_file_path) ? args.output_file_path : resolve(process.cwd(), args.output_file_path);
  const dl = await fetch(url, { signal: AbortSignal.timeout(300_000), redirect: "follow" });
  if (!dl.ok) throw new Error(`下载视频失败 HTTP ${dl.status}（签名 URL 约 9 小时有效，可重新查询获取新地址）。`);
  const buf = Buffer.from(await dl.arrayBuffer());
  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, buf);
  return ok(
    `task ${task.id} 已成功\n视频已保存: ${out} (${(buf.length / 1024 / 1024).toFixed(1)} MB)\n` +
    `规格: ${task.resolution} · ${task.duration}s · ${task.ratio ?? ""} · 用量 ${JSON.stringify(task.usage ?? {})}`
  );
}

// ---- 极简 stdio JSON-RPC（MCP 2024-11-05）----
let buf = "";

async function handleMsg(msg, socket) {
  const { id, method } = msg;
  if (method?.startsWith("notifications/")) return;
  const send = (result, error) =>
    socket.write(JSON.stringify({ jsonrpc: "2.0", id, ...(error ? { error } : { result }) }) + "\n");
  try {
    if (method === "initialize") {
      const requested = msg.params?.protocolVersion;
      return send({
        protocolVersion: typeof requested === "string" && requested ? requested : "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "minimax-mcode-byok", version: "1.1.0" },
      });
    }
    if (method === "tools/list") return send({ tools: TOOLS });
    if (method === "tools/call") {
      const name = msg.params?.name;
      const args = msg.params?.arguments || {};
      let result;
      if (name === "submit_video_generation") result = await handleSubmit(args);
      else if (name === "query_video_generation") result = await handleQuery(args);
      else return send(undefined, { code: -32602, message: `unknown tool: ${name}` });
      return send(result);
    }
    if (method === "ping") return send({});
    return send(undefined, { code: -32601, message: `method not found: ${method}` });
  } catch (e) {
    if (id === undefined || id === null) return;
    if (msg.params?.name) return send(fail(e.message ?? e));
    return send(undefined, { code: -32000, message: String(e.message ?? e) });
  }
}

process.stdin.on("data", (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    handleMsg(msg, { write: (s) => process.stdout.write(s) });
  }
});
process.stdin.resume();
