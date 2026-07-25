import { createReadStream } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, resolve } from "node:path";

const root = resolve(".");
const port = Number(process.env.PORT || 8765);
const maxBodyBytes = 45 * 1024 * 1024;
const maxFetchImageBytes = 30 * 1024 * 1024;
const historyDir = resolve(join(root, ".image2-data"));
const historyFile = resolve(join(historyDir, "history.json"));
const historyImageDir = resolve(join(historyDir, "images"));

const contentTypes = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp"
};

function sendJson(res, status, body) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": "*"
  });
  res.end(JSON.stringify(body));
}

function sendImage(res, status, contentType, body) {
  res.writeHead(status, {
    "content-type": contentType || "application/octet-stream",
    "access-control-allow-origin": "*",
    "cache-control": "no-store"
  });
  res.end(body);
}

function normalizeBaseUrl(raw) {
  return String(raw || "").trim().replace(/\/+$/, "");
}

function buildEndpoint(baseUrl, path) {
  const clean = normalizeBaseUrl(baseUrl);
  if (!clean) return "";
  if (/\/v1\/images\/(generations|edits)$/i.test(clean)) {
    return clean.replace(/\/v1\/images\/(generations|edits)$/i, "/v1" + path);
  }
  if (/\/images\/(generations|edits)$/i.test(clean)) {
    return clean.replace(/\/images\/(generations|edits)$/i, path);
  }
  if (/\/v1$/i.test(clean)) return clean + path;
  return clean + "/v1" + path;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let failed = false;
    req.on("data", (chunk) => {
      if (failed) return;
      size += chunk.length;
      if (size > maxBodyBytes) {
        failed = true;
        const error = new Error("请求体太大，请减少参考图数量或尺寸。");
        error.status = 413;
        chunks.length = 0;
        reject(error);
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!failed) resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", (error) => {
      if (!failed) reject(error);
    });
  });
}

async function readJson(req) {
  const text = await readBody(req);
  if (!text) return {};
  return JSON.parse(text);
}

async function readHistory() {
  try {
    return JSON.parse(await readFile(historyFile, "utf8"));
  } catch {
    return [];
  }
}

async function writeHistory(records) {
  await mkdir(historyDir, { recursive: true });
  await writeFile(historyFile, JSON.stringify(Array.isArray(records) ? records : [], null, 2), "utf8");
}

function appendFields(form, payload) {
  for (const [key, value] of Object.entries(payload || {})) {
    if (value !== undefined && value !== null && value !== "") {
      form.append(key, String(value));
    }
  }
}

function appendFile(form, field, file) {
  if (!file?.data) return;
  const bytes = Buffer.from(String(file.data), "base64");
  const blob = new Blob([bytes], { type: file.type || "application/octet-stream" });
  form.append(field, blob, file.name || "image.png");
}

async function parseUpstreamResponse(response) {
  const text = await response.text();
  let body;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = { raw: summarizeHtml(text, response.status) };
  }

  const requestId = response.headers.get("x-request-id") || response.headers.get("x-requestid");
  if (requestId && body && typeof body === "object") {
    body._request_id = requestId;
  }
  return body;
}

function summarizeHtml(text, status) {
  const clean = String(text || "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (status === 524 || /524: A timeout occurred|A timeout occurred/i.test(clean)) {
    return "Cloudflare 524：中转站源站超时，Host 在 Cloudflare 等待时间内没有返回。";
  }
  return clean.slice(0, 800) || `HTTP ${status}`;
}

function mimeFromPath(pathname) {
  const ext = extname(pathname || "").toLowerCase();
  return contentTypes[ext] || "";
}

async function proxyFetchImage(req, res) {
  try {
    const input = await readJson(req);
    const src = String(input.src || "").trim();
    if (!/^https?:\/\//i.test(src)) {
      sendJson(res, 400, { error: { message: "只能读取 http:// 或 https:// 图片地址。" } });
      return;
    }

    const target = new URL(src);
    const upstream = await fetch(target, {
      headers: {
        "user-agent": "Image2LocalProxy/1.0"
      }
    });
    if (!upstream.ok) {
      sendJson(res, upstream.status, { error: { message: `读取远程图片失败：HTTP ${upstream.status}` } });
      return;
    }

    const length = Number(upstream.headers.get("content-length") || 0);
    if (length > maxFetchImageBytes) {
      sendJson(res, 413, { error: { message: "远程图片太大，不能添加为参考图。" } });
      return;
    }

    const contentType = upstream.headers.get("content-type") || mimeFromPath(target.pathname) || "application/octet-stream";
    const buffer = Buffer.from(await upstream.arrayBuffer());
    if (buffer.byteLength > maxFetchImageBytes) {
      sendJson(res, 413, { error: { message: "远程图片太大，不能添加为参考图。" } });
      return;
    }
    if (!/^image\//i.test(contentType)) {
      sendJson(res, 415, { error: { message: "远程地址返回的不是图片内容。" } });
      return;
    }

    sendImage(res, 200, contentType, buffer);
  } catch (error) {
    sendJson(res, 500, { error: { message: error.message || "本地代理读取图片失败。" } });
  }
}

function extractContextPrompt(json) {
  const choicesText = json?.choices?.[0]?.message?.content || json?.choices?.[0]?.text;
  if (choicesText) return String(choicesText).trim();
  if (json?.output_text) return String(json.output_text).trim();
  if (Array.isArray(json?.output)) {
    const texts = [];
    json.output.forEach((item) => {
      if (typeof item?.content === "string") texts.push(item.content);
      if (Array.isArray(item?.content)) {
        item.content.forEach((part) => {
          if (part?.text) texts.push(part.text);
        });
      }
    });
    if (texts.length) return texts.join("\n").trim();
  }
  return "";
}

function contextMessages(prompt) {
  return [
    {
      role: "system",
      content: [
        "你是图像编辑提示词整理助手。",
        "用户会提供原始生成上下文和本次修改要求。",
        "你的任务是输出一段可以直接提交给图像编辑接口的中文提示词。",
        "必须保留图1作为当前结果图的上下文，强调只修改用户明确提出的内容，不要重写成全新画面。",
        "只输出最终提示词，不要解释。"
      ].join("\n")
    },
    {
      role: "user",
      content: String(prompt || "")
    }
  ];
}

async function callTextModel(endpoint, apiKey, payload) {
  const upstream = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "content-type": "application/json"
    },
    body: JSON.stringify(payload)
  });
  return { upstream, json: await parseUpstreamResponse(upstream) };
}

async function proxyContextPrompt(req, res) {
  try {
    const input = await readJson(req);
    const baseUrl = normalizeBaseUrl(input.baseUrl);
    const apiKey = String(input.apiKey || "").trim();
    const model = String(input.model || "gpt-5.5").trim() || "gpt-5.5";
    const prompt = String(input.prompt || "").trim();
    if (!/^https?:\/\//i.test(baseUrl)) {
      sendJson(res, 400, { error: { message: "Base URL 需要以 http:// 或 https:// 开头。" } });
      return;
    }
    if (!apiKey.startsWith("sk-")) {
      sendJson(res, 400, { error: { message: "请填写 sk 开头的 API Key。" } });
      return;
    }
    if (!prompt) {
      sendJson(res, 400, { error: { message: "缺少需要整理的提示词。" } });
      return;
    }

    const messages = contextMessages(prompt);
    let result = await callTextModel(buildEndpoint(baseUrl, "/chat/completions"), apiKey, {
      model,
      messages
    });

    if (!result.upstream.ok && [400, 404, 405].includes(result.upstream.status)) {
      result = await callTextModel(buildEndpoint(baseUrl, "/responses"), apiKey, {
        model,
        input: messages
      });
    }

    const refined = extractContextPrompt(result.json);
    if (!result.upstream.ok) {
      sendJson(res, result.upstream.status, result.json);
      return;
    }
    sendJson(res, 200, { prompt: refined, raw: result.json });
  } catch (error) {
    sendJson(res, 500, { error: { message: error.message || "上下文模型请求失败。" } });
  }
}

async function proxyImage(req, res, path) {
  try {
    const input = await readJson(req);
    const endpoint = buildEndpoint(input.baseUrl, path);
    if (!/^https?:\/\//i.test(endpoint)) {
      sendJson(res, 400, { error: { message: "Base URL 需要以 http:// 或 https:// 开头。" } });
      return;
    }
    if (!String(input.apiKey || "").startsWith("sk-")) {
      sendJson(res, 400, { error: { message: "请填写 sk 开头的 API Key。" } });
      return;
    }

    const headers = { Authorization: `Bearer ${input.apiKey}` };
    let body;
    if (path === "/images/edits") {
      const form = new FormData();
      appendFields(form, input.payload);
      for (const file of input.images || []) {
        appendFile(form, "image[]", file);
      }
      appendFile(form, "mask", input.mask);
      body = form;
    } else {
      headers["content-type"] = "application/json";
      body = JSON.stringify(input.payload || {});
    }

    const upstream = await fetch(endpoint, { method: "POST", headers, body });
    const json = await parseUpstreamResponse(upstream);
    sendJson(res, upstream.status, json);
  } catch (error) {
    sendJson(res, 500, { error: { message: error.message || "本地代理请求失败。" } });
  }
}

async function proxyTask(req, res, taskIdFromPath) {
  try {
    const input = await readJson(req);
    const taskId = taskIdFromPath || input.taskId;
    const endpoint = buildEndpoint(input.baseUrl, `/tasks/${encodeURIComponent(taskId)}`);
    if (!taskId) {
      sendJson(res, 400, { error: { message: "缺少 task_id。" } });
      return;
    }
    const upstream = await fetch(endpoint, {
      method: "GET",
      headers: { Authorization: `Bearer ${input.apiKey}` }
    });
    const json = await parseUpstreamResponse(upstream);
    sendJson(res, upstream.status, json);
  } catch (error) {
    sendJson(res, 500, { error: { message: error.message || "本地代理轮询失败。" } });
  }
}

async function serveStatic(req, res, pathname) {
  const safePath = pathname === "/" ? "/index.html" : decodeURIComponent(pathname);
  const file = resolve(join(root, safePath));
  if (!file.startsWith(root)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }

  try {
    const info = await stat(file);
    if (!info.isFile()) throw new Error("Not a file");
    res.writeHead(200, { "content-type": contentTypes[extname(file).toLowerCase()] || "application/octet-stream" });
    createReadStream(file).pipe(res);
  } catch {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("Not found");
  }
}

async function serveHistoryImage(req, res, pathname) {
  const name = decodeURIComponent(pathname.slice("/api/history-images/".length));
  const file = resolve(join(historyImageDir, name));
  if (!file.startsWith(historyImageDir)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }

  try {
    const info = await stat(file);
    if (!info.isFile()) throw new Error("Not a file");
    res.writeHead(200, {
      "content-type": contentTypes[extname(file).toLowerCase()] || "application/octet-stream",
      "cache-control": "public, max-age=31536000, immutable"
    });
    createReadStream(file).pipe(res);
  } catch {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("Not found");
  }
}

createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);

  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET,POST,OPTIONS",
      "access-control-allow-headers": "content-type,x-task-id"
    });
    res.end();
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/images/generations") {
    await proxyImage(req, res, "/images/generations");
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/images/edits") {
    await proxyImage(req, res, "/images/edits");
    return;
  }
  if (req.method === "POST" && url.pathname.startsWith("/api/tasks/")) {
    await proxyTask(req, res, decodeURIComponent(url.pathname.slice("/api/tasks/".length)));
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/fetch-image") {
    await proxyFetchImage(req, res);
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/context-prompt") {
    await proxyContextPrompt(req, res);
    return;
  }
  if (url.pathname === "/api/history") {
    if (req.method === "GET") {
      sendJson(res, 200, await readHistory());
      return;
    }
    if (req.method === "POST") {
      const input = await readJson(req);
      await writeHistory(input.records || []);
      sendJson(res, 200, { ok: true });
      return;
    }
    if (req.method === "DELETE") {
      await writeHistory([]);
      sendJson(res, 200, { ok: true });
      return;
    }
  }

  if (req.method !== "GET" && req.method !== "HEAD") {
    sendJson(res, 405, { error: { message: "Method not allowed" } });
    return;
  }
  if (url.pathname.startsWith("/api/history-images/")) {
    await serveHistoryImage(req, res, url.pathname);
    return;
  }
  await serveStatic(req, res, url.pathname);
}).listen(port, "127.0.0.1", () => {
  console.log(`Image2 local proxy: http://127.0.0.1:${port}/`);
});
