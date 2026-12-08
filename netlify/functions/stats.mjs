/*
 * 通泰文化 · 站点统计后端（Netlify Functions + Netlify Blobs）
 * 接口契约与官网前端一致：
 *   POST /track            上报一条事件，无需鉴权
 *   POST /admin/ip?token= 登记管理员 IP（之后该 IP 数据不计入统计）
 *   GET  /stats?token=     返回 total / day(近30天) / month(近12个月) 聚合
 *   GET  /healthz         健康检查
 *
 * 环境变量：ADMIN_TOKEN 在 Netlify 站点 Environment variables 中配置。
 * 存储：Blobs 命名空间 tongtai-stats，键 events / admin_ips。
 */
import { getStore } from "@netlify/blobs";

const ADMIN_TOKEN = process.env.ADMIN_TOKEN || "152754";
const MAX_EVENTS = 50000;

/* ---------- 聚合（与本机 Node 版、Worker 版一致） ---------- */
function aggBucket() { return { pageviews: 0, category: {}, contact: {} }; }

function classify(ev, bucket) {
  if (ev.event === "pageview") bucket.pageviews += 1;
  else if (ev.event === "category_click") {
    const k = ev.target || "未分類"; bucket.category[k] = (bucket.category[k] || 0) + 1;
  } else if (ev.event === "contact_click") {
    const k = ev.target || "未標註"; bucket.contact[k] = (bucket.contact[k] || 0) + 1;
  }
}

function lastNDays(n) {
  const days = [];
  const now = new Date();
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - i));
    days.push(d.toISOString().slice(0, 10));
  }
  return days;
}
function lastNMonths(n) {
  const months = [];
  const now = new Date();
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    months.push(d.toISOString().slice(0, 7));
  }
  return months;
}

function aggregate(events) {
  const total = aggBucket();
  const dayKeys = lastNDays(30);
  const monthKeys = lastNMonths(12);
  const dayMap = {}; const monthMap = {};
  dayKeys.forEach(k => { dayMap[k] = aggBucket(); });
  monthKeys.forEach(k => { monthMap[k] = aggBucket(); });

  events.forEach(ev => {
    classify(ev, total);
    const ds = String(ev.ts || "").slice(0, 10);
    const ms = String(ev.ts || "").slice(0, 7);
    if (dayMap[ds]) classify(ev, dayMap[ds]);
    if (monthMap[ms]) classify(ev, monthMap[ms]);
  });

  const toSeries = map => ({
    pageviews: Object.values(map).map(b => b.pageviews),
    category: Object.values(map).map(b => Object.values(b.category).reduce((s, v) => s + v, 0)),
    contact: Object.values(map).map(b => Object.values(b.contact).reduce((s, v) => s + v, 0))
  });

  return {
    total,
    day: { labels: dayKeys.map(k => k.slice(5)), series: toSeries(dayMap) },
    month: { labels: monthKeys, series: toSeries(monthMap) }
  };
}

/* ---------- 工具 ---------- */
function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization"
  };
}
function json(code, obj) {
  return new Response(JSON.stringify(obj), {
    status: code,
    headers: { "Content-Type": "application/json; charset=utf-8", ...corsHeaders() }
  });
}
function clientIp(req) {
  const xff = req.headers.get("x-forwarded-for") || "";
  const first = xff.split(",")[0].trim();
  return first || req.headers.get("x-nf-client-connection-ip") || req.headers.get("client-ip") || "";
}
async function readJSON(store, key, fallback) {
  try {
    const raw = await store.get(key);
    if (!raw) return fallback;
    return JSON.parse(raw);
  } catch (e) {
    return fallback;
  }
}

/* ---------- 入口 ---------- */
export default async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders() });
  }

  const url = new URL(req.url);
  const token = url.searchParams.get("token") || (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  const store = getStore("tongtai-stats");

  try {
    if (url.pathname === "/healthz") return json(200, { ok: true });

    if (url.pathname === "/track" && req.method === "POST") {
      const ev = await req.json();
      ev.ip = clientIp(req);
      ev.savedAt = new Date().toISOString();
      const events = await readJSON(store, "events", []);
      events.push(ev);
      if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS);
      await store.set("events", JSON.stringify(events));
      return json(200, { ok: true });
    }

    if (url.pathname === "/admin/ip" && req.method === "POST") {
      if (token !== ADMIN_TOKEN) return json(403, { ok: false, error: "forbidden" });
      const ips = await readJSON(store, "admin_ips", []);
      const ip = clientIp(req);
      if (ip && !ips.includes(ip)) {
        ips.push(ip);
        await store.set("admin_ips", JSON.stringify(ips));
      }
      return json(200, { ok: true });
    }

    if (url.pathname === "/stats" && req.method === "GET") {
      if (token !== ADMIN_TOKEN) return json(403, { ok: false, error: "forbidden" });
      const events = await readJSON(store, "events", []);
      const adminIps = new Set(await readJSON(store, "admin_ips", []));
      const filtered = events.filter(e => !e.admin && !adminIps.has(e.ip));
      return json(200, aggregate(filtered));
    }

    return json(404, { ok: false, error: "not found" });
  } catch (e) {
    return json(400, { ok: false, error: "bad request" });
  }
};
