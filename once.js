// Разовая проверка для GitHub Actions: один проход и выход.
// Настройки берутся из переменных окружения (см. uzum.yml).
const BASE = "https://api-seller.uzum.uz/api/seller-openapi";
const TOKEN = process.env.UZUM_TOKEN;
const CONFIRM = process.env.CONFIRM === "1";
const MAX_CONFIRM = Number(process.env.MAX_CONFIRM || 1);
const QUIET = process.env.QUIET !== "0"; // по умолчанию в журнале нет номеров заказов и адресов
const shopIds = (process.env.UZUM_SHOP_IDS || "").split(",").map((s) => s.trim()).filter(Boolean);

if (!TOKEN) { console.log("Не задан UZUM_TOKEN"); process.exit(1); }
if (!shopIds.length) { console.log("Не задан UZUM_SHOP_IDS"); process.exit(1); }

// Пункты приёма по порядку важности: берём первый, где есть место.
const PRIORITY = [
  { name: "Chilonzor, 25 mavze, 20 uy", all: [/chilonzor/, /25\D{0,4}mavze/, /\b20\s*uy/] },
  { name: "Uchtepa, 25 kvartal, Lutfiy 35a", all: [/25\s*-?\s*kvartal/, /lutfiy/, /\b35\s*a/] },
  { name: "Uchtepa, 24 kvartal, Lutfiy 14 (Vatan)", all: [/24\s*-?\s*kvartal/, /lutfiy/, /\b14\s*uy/] },
  { name: "Uchtepa, Lutfiy 57a", all: [/lutfiy/, /\b57\s*a/] },
];
const norm = (s) =>
  String(s || "").toLowerCase().replace(/\u0430/g, "a").replace(/[’‘`ʻʼ]/g, "'");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(...a);
const hide = (v) => (QUIET ? "(скрыт)" : v);

async function fetchRetry(url, opts) {
  for (let i = 0; i < 4; i++) {
    const res = await fetch(url, opts);
    if (res.status !== 429) return res;
    await sleep(1000 * (i + 1));
  }
  return fetch(url, opts);
}

const headers = { Authorization: TOKEN, Accept: "application/json", "Accept-Language": "uz" };

async function get(path, query = {}) {
  const url = new URL(BASE + path);
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === "") continue;
    url.searchParams.set(k, Array.isArray(v) ? v.join(",") : String(v));
  }
  const res = await fetchRetry(url, { headers });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text, left: res.headers.get("x-ratelimit-remaining-per-day") };
}

async function post(path) {
  const res = await fetchRetry(BASE + path, { method: "POST", headers });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text };
}

function errText(r) {
  const e = r.json?.errors?.[0];
  return e ? `${e.code || ""} ${e.message || ""}`.trim() : r.text.slice(0, 200);
}

async function newOrders() {
  const all = [];
  for (let page = 0; page < 10; page++) {
    const r = await get("/v2/fbs/orders", { shopIds, status: "CREATED", scheme: "FBS", page, size: 50 });
    if (r.status !== 200) throw new Error(`orders: HTTP ${r.status} ${errText(r)}`);
    const orders = r.json?.payload?.orders ?? [];
    all.push(...orders);
    if (orders.length < 50) break;
  }
  return all;
}

async function pointsFor(ids) {
  const r = await get("/v1/fbs/invoice/dop/drop-off-points", { customerOrderIds: ids });
  if (r.status !== 200) return { error: `HTTP ${r.status} ${errText(r)}`, left: r.left };
  return { points: r.json?.payload?.dropOffPoints ?? [], left: r.left };
}

function pickPoint(points) {
  for (let i = 0; i < PRIORITY.length; i++) {
    const hit = points.find((p) => PRIORITY[i].all.every((re) => re.test(norm(p.address))));
    if (hit) return { rank: i + 1, name: PRIORITY[i].name, point: hit };
  }
  return null;
}

let confirmedCount = 0;
async function confirmOrders(list) {
  for (const o of list) {
    if (confirmedCount >= MAX_CONFIRM) {
      log(`Достигнут предел подтверждений за запуск (${MAX_CONFIRM}).`);
      return;
    }
    const r = await post(`/v1/fbs/order/${o.id}/confirm`);
    if (r.status === 200) {
      confirmedCount++;
      log(`ПОДТВЕРЖДЁН заказ ${hide(o.id)}${o.identifierRequired ? " (нужны идентификаторы товаров)" : ""}`);
    } else {
      log(`Заказ ${hide(o.id)} не подтверждён: HTTP ${r.status} ${errText(r)}`);
    }
  }
}

log(`Режим: ${CONFIRM ? "ПОДТВЕРЖДЕНИЕ (макс. " + MAX_CONFIRM + ")" : "только просмотр"}`);
const orders = await newOrders();
orders.sort((a, b) => new Date(a.acceptUntil) - new Date(b.acceptUntil));
if (!orders.length) {
  log("Новых заказов нет.");
  process.exit(0);
}
log(`Новых заказов: ${orders.length}`);
const ids = orders.map((o) => o.id);
const all = await pointsFor(ids);
let left = all.left;
const pick = all.error ? null : pickPoint(all.points);
if (all.error) log("Пункты приёма для всех заказов сразу: ошибка:", all.error);

if (pick) {
  log(`Можно принять все. Пункт №${pick.rank}: ${pick.name}`);
  if (CONFIRM) await confirmOrders(orders);
} else {
  log("Для всех сразу в нужных пунктах места нет. Проверяю по одному (до 5 самых срочных).");
  for (const o of orders.slice(0, 5)) {
    const one = await pointsFor([o.id]);
    left = one.left ?? left;
    if (one.error) { log(`Заказ ${hide(o.id)}: ошибка: ${one.error}`); continue; }
    const p1 = one.points.length ? pickPoint(one.points) : null;
    if (p1) {
      log(`Заказ ${hide(o.id)}: место есть. Пункт №${p1.rank}: ${p1.name}`);
      if (CONFIRM) await confirmOrders([o]);
    } else {
      log(`Заказ ${hide(o.id)}: в нужных пунктах места нет`);
    }
  }
}
if (left != null) log("Осталось запросов на сегодня:", left);
